import { describe, expect, it, vi } from 'vitest';
import { parseAgentResponse, invokeAgent } from '../src/agent';
import type { Db } from '../src/db';
import { processRun, type RunDeps } from '../src/run';

const RUN = '22222222-2222-4222-8222-222222222222';
const THREAD = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-06T03:00:00Z');

type Handler = (sql: string, params: unknown[]) => any[] | undefined;

function setup(handler: Handler, outcome: any = { result: 'ok' }) {
  const log: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    log.push({ sql: sql.trim(), params });
    const rows = handler(sql.trim(), params) ?? [];
    return { rows, rowCount: rows.length };
  };
  const db: Db = { query, tx: (fn) => fn({ query }) };
  const deps: RunDeps = {
    db,
    invoke: vi.fn(async () => outcome),
    deleteMemory: vi.fn(async () => {}),
    now: () => NOW,
  };
  return { deps, log };
}

const queued: Handler = (sql) => {
  if (sql.startsWith('SELECT r.id')) return [{ id: RUN, instruction: '確認して', status: 'queued' }];
  if (sql.startsWith('UPDATE')) return [{}];
  if (sql.startsWith('SELECT id, name')) {
    return [{ id: 'f1', name: 'a.pdf', content_type: 'application/pdf', size_bytes: '123', s3_key: `threads/${THREAD}/f1` }];
  }
  return undefined;
};

describe('processRun', () => {
  it('実行して、結果を保存する。ready のファイルだけを渡す', async () => {
    const { deps, log } = setup(queued);
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('succeeded');
    expect(deps.invoke).toHaveBeenCalledWith({
      thread_id: THREAD,
      run_id: RUN,
      instruction: '確認して',
      files: [{ file_id: 'f1', name: 'a.pdf', content_type: 'application/pdf', size_bytes: 123, s3_key: `threads/${THREAD}/f1` }],
    });
    expect(log.find((l) => l.sql.startsWith('SELECT id, name'))?.sql).toContain("status = 'ready'");
    expect(log.at(-1)?.params).toEqual([RUN, 'succeeded', 'ok', null, NOW]);
  });

  it('エージェントの失敗は記録して、投げない', async () => {
    const { deps, log } = setup(queued, { error: '失敗' });
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('failed');
    expect(log.at(-1)?.params).toEqual([RUN, 'failed', null, '失敗', NOW]);
  });

  it('スレッドか実行が消されていたら、何もしない', async () => {
    const { deps, log } = setup(() => []);
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('dropped');
    expect(deps.invoke).not.toHaveBeenCalled();
    expect(log).toHaveLength(1);
  });

  it('終わった実行は、もう一度実行しない', async () => {
    const { deps } = setup((sql) => (sql.startsWith('SELECT r.id') ? [{ id: RUN, status: 'succeeded' }] : undefined));
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('dropped');
    expect(deps.invoke).not.toHaveBeenCalled();
  });

  it('running のまま渡し直されたら、エージェントを呼ばずに失敗として閉じる', async () => {
    const { deps, log } = setup((sql) => (sql.startsWith('SELECT r.id') ? [{ id: RUN, status: 'running' }] : [{}]));
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('interrupted');
    expect(deps.invoke).not.toHaveBeenCalled();
    expect(log.at(-1)?.sql).toContain("status = 'failed'");
  });

  it('実行中にスレッドが消されたら、記憶を消す', async () => {
    let updates = 0;
    const { deps } = setup((sql, params) => {
      if (sql.startsWith('UPDATE')) return ++updates === 1 ? [{}] : [];
      return queued(sql, params);
    });
    expect(await processRun(deps, { runId: RUN, threadId: THREAD })).toBe('thread_deleted');
    expect(deps.deleteMemory).toHaveBeenCalledWith(THREAD);
  });

  it('エージェントを呼ぶ前の DSQL の失敗は投げる(SQS がやり直す)', async () => {
    const { deps } = setup(() => {
      throw new Error('unreachable');
    });
    await expect(processRun(deps, { runId: RUN, threadId: THREAD })).rejects.toThrow('unreachable');
    expect(deps.invoke).not.toHaveBeenCalled();
  });

  it('ID が UUID でないメッセージは捨てる', async () => {
    const { deps, log } = setup(queued);
    expect(await processRun(deps, { runId: 'x', threadId: THREAD })).toBe('dropped');
    expect(log).toHaveLength(0);
  });
});

describe('parseAgentResponse', () => {
  it('result と error を読む', () => {
    expect(parseAgentResponse('{"result":"はい"}')).toEqual({ result: 'はい' });
    expect(parseAgentResponse('{"error":"だめ"}')).toEqual({ error: 'だめ' });
  });
  it('文字列になった JSON と、逐次の形式も読む', () => {
    expect(parseAgentResponse(JSON.stringify('{"result":"a"}'))).toEqual({ result: 'a' });
    expect(parseAgentResponse('data: {"result":"a"}\n\n')).toEqual({ result: 'a' });
  });
  it('読めない応答は error', () => {
    expect(parseAgentResponse('')).toHaveProperty('error');
    expect(parseAgentResponse('<html>')).toHaveProperty('error');
    expect(parseAgentResponse('{"other":1}')).toHaveProperty('error');
  });
});

describe('invokeAgent', () => {
  const request = { thread_id: THREAD, run_id: RUN, instruction: 'x', files: [] };

  it('スレッドの ID をセッションにして呼び、応答を読む', async () => {
    const client = {
      send: vi.fn(async (_cmd: any, _opts?: any) => ({ response: { transformToString: async () => '{"result":"ok"}' } })),
    };
    expect(await invokeAgent(client, 'arn:runtime', request, 1000)).toEqual({ result: 'ok' });
    const input = client.send.mock.calls[0]![0].input;
    expect(input.agentRuntimeArn).toBe('arn:runtime');
    expect(input.runtimeSessionId).toBe(THREAD);
    expect(JSON.parse(new TextDecoder().decode(input.payload))).toEqual(request);
  });

  it('時間切れは error として返し、呼び出しを中断する', async () => {
    let signal: AbortSignal | undefined;
    const client = {
      send: (_cmd: any, opts?: any) => {
        signal = opts.abortSignal;
        return new Promise<any>(() => {});
      },
    };
    const outcome = await invokeAgent(client, 'arn:runtime', request, 20);
    expect(outcome).toHaveProperty('error');
    expect(signal?.aborted).toBe(true);
  });

  it('呼び出しの失敗は error として返す', async () => {
    const client = {
      send: async () => {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      },
    };
    const outcome = await invokeAgent(client, 'arn:runtime', request, 1000);
    expect(outcome).toEqual({ error: 'エージェントを呼び出せませんでした(AccessDeniedException)。' });
  });
});
