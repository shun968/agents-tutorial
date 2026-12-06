// Lambda の入口。SQS のイベント(指示の実行)と、日次の呼び出し({"task":"cleanup"})を見分ける
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { invokeAgent, stopSession } from './agent';
import { cleanup } from './cleanup';
import { loadConfig } from './config';
import { connectDsql, createDb } from './db';
import { processRun } from './run';
import { deleteMemorySession, deleteThread } from './thread-deletion';

const config = loadConfig(process.env);
const db = createDb(() => connectDsql(config.dsqlEndpoint, config.dsqlRole, config.region));
const s3 = new S3Client({});
const agentcore = new BedrockAgentCoreClient({});
const timeoutMs = config.runTimeoutSeconds * 1000;
// エージェントの呼び出しは、SDK にやり直させない(二重に実行されて、二重に課金されないように)。
// 応答を待つ時間は、こちらの時間切れより少し長くする
const runtime = new BedrockAgentCoreClient({
  maxAttempts: 1,
  requestHandler: { requestTimeout: timeoutMs + 10_000 },
});

async function headFile(key: string): Promise<{ size: number; etag: string } | null> {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: config.filesBucket, Key: key }));
    return { size: head.ContentLength ?? 0, etag: head.ETag ?? '' };
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
}

interface WorkerEvent {
  task?: string;
  Records?: { body: string }[];
}

export const handler = async (event: WorkerEvent, context?: { getRemainingTimeInMillis?: () => number }) => {
  if (event?.task === 'cleanup') {
    const result = await cleanup({
      db,
      deleteThread: (threadId, idleBefore) =>
        deleteThread(
          { db, s3, agentcore, bucket: config.filesBucket, memoryId: config.memoryId },
          threadId,
          idleBefore,
        ),
      s3,
      bucket: config.filesBucket,
      retentionDays: config.threadRetentionDays,
      remainingMs: () => context?.getRemainingTimeInMillis?.() ?? Infinity,
    });
    console.log('cleanup', JSON.stringify(result));
    return result;
  }

  if (Array.isArray(event?.Records)) {
    // バッチの大きさは 1
    for (const record of event.Records) {
      let message: { runId?: unknown; threadId?: unknown };
      try {
        message = JSON.parse(record.body);
      } catch {
        console.error('メッセージを読めない。捨てる');
        continue;
      }
      const outcome = await processRun(
        {
          db,
          invoke: (request) => invokeAgent(runtime, config.agentRuntimeArn, request, timeoutMs, config.maxReportedTokens),
          stopSession: (runId) => stopSession(agentcore, config.agentRuntimeArn, runId),
          headFile,
          deleteMemory: (threadId) => deleteMemorySession(agentcore, config.memoryId, threadId),
        },
        message ?? {},
      );
      console.log('run', JSON.stringify({ runId: message?.runId, threadId: message?.threadId, outcome }));
    }
    return;
  }

  throw new Error('知らない形のイベント');
};
