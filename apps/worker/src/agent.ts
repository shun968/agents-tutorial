// AgentCore Runtime のエージェントを呼ぶ
import { InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import type { Sender } from './thread-deletion';

// エージェントに渡す内容(apps/agent との取り決め)
export interface AgentRequest {
  thread_id: string;
  run_id: string;
  instruction: string;
  files: {
    file_id: string;
    name: string;
    content_type: string;
    size_bytes: number;
    s3_key: string;
  }[];
}

export type AgentOutcome = { result: string } | { error: string };

// エージェントの応答({"result": ...} か {"error": ...})を読む
export function parseAgentResponse(body: string): AgentOutcome {
  let text = body.trim();
  // 逐次の形式(text/event-stream)で返った場合は、最後の data の行を読む
  if (text.startsWith('data:')) {
    const lines = text.split('\n').filter((l) => l.startsWith('data:'));
    text = (lines.at(-1) ?? '').slice('data:'.length).trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'エージェントの応答を読めませんでした。' };
  }
  // 応答が、JSON を文字列にしたものだった場合
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return { error: 'エージェントの応答を読めませんでした。' };
    }
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const p = parsed as { result?: unknown; error?: unknown };
    if (typeof p.error === 'string' && p.error !== '') return { error: p.error };
    if (typeof p.result === 'string') return { result: p.result };
  }
  return { error: 'エージェントの応答を読めませんでした。' };
}

// エージェントを呼び、応答を最後まで読む。失敗と時間切れは、投げずに error として返す
// (実行の失敗として記録し、SQS にやり直させない)
export async function invokeAgent(
  client: Sender,
  agentRuntimeArn: string,
  request: AgentRequest,
  timeoutMs: number,
): Promise<AgentOutcome> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<AgentOutcome>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve({ error: `時間切れになりました(${Math.round(timeoutMs / 1000)} 秒)。` });
    }, timeoutMs);
  });
  const call = (async (): Promise<AgentOutcome> => {
    const res = await client.send(
      new InvokeAgentRuntimeCommand({
        agentRuntimeArn,
        // 同じスレッドの実行は、同じセッションに送る(UUID は 36 文字。33 文字以上が必要)
        runtimeSessionId: request.thread_id,
        contentType: 'application/json',
        accept: 'application/json',
        payload: new TextEncoder().encode(JSON.stringify(request)),
      }),
      { abortSignal: abort.signal },
    );
    const body: string = (await res.response?.transformToString()) ?? '';
    return parseAgentResponse(body);
  })().catch((err: unknown): AgentOutcome => {
    console.error(err);
    const name = (err as { name?: string }).name ?? 'Error';
    return { error: `エージェントを呼び出せませんでした(${name})。` };
  });
  try {
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
