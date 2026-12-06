// スレッドの削除(S3 のファイル、AgentCore Memory のイベント、DSQL の行)。
// API の削除と、ワーカーの日次の掃除で使う。
// apps/api と apps/worker は、このファイルを同じ内容で持つ(共有パッケージにしない)。
import { DeleteEventCommand, ListEventsCommand } from '@aws-sdk/client-bedrock-agentcore';
import { DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import type { Db } from './db';

// 記憶は、スレッドごとのセッションに持つ。actorId は固定
export const MEMORY_ACTOR_ID = 'thread';

export const threadPrefix = (threadId: string) => `threads/${threadId}/`;

// テストで差し替えられるように、send だけを持つ形で受け取る
export interface Sender {
  send(command: any, options?: any): Promise<any>;
}

export async function deleteS3Prefix(s3: Sender, bucket: string, prefix: string): Promise<void> {
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    const keys = (page.Contents ?? []).map((o: { Key?: string }) => ({ Key: o.Key }));
    if (keys.length > 0) {
      const res = await s3.send(
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }),
      );
      if (res.Errors?.length) {
        throw new Error(`S3 のオブジェクトを消せなかった: ${res.Errors[0].Key} ${res.Errors[0].Code}`);
      }
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

export async function deleteMemorySession(
  agentcore: Sender,
  memoryId: string,
  threadId: string,
): Promise<void> {
  const session = { memoryId, actorId: MEMORY_ACTOR_ID, sessionId: threadId };
  // 先に ID を集めてから消す(消しながらページを送らない)
  const eventIds: string[] = [];
  let token: string | undefined;
  try {
    do {
      const page = await agentcore.send(
        new ListEventsCommand({ ...session, includePayloads: false, maxResults: 100, nextToken: token }),
      );
      for (const e of page.events ?? []) if (e.eventId) eventIds.push(e.eventId);
      token = page.nextToken;
    } while (token);
  } catch (err) {
    // 一度も実行していないスレッドには、セッションがない
    if ((err as { name?: string }).name !== 'ResourceNotFoundException') throw err;
  }
  for (const eventId of eventIds) {
    await agentcore.send(new DeleteEventCommand({ ...session, eventId }));
  }
}

const MEMBER_CHUNK = 1000;

export async function deleteThreadRows(db: Db, threadId: string): Promise<void> {
  // DSQL は、1つのトランザクションで 3,000 行までしか変更できない。
  // メンバーは人数に上限がないので、先に分けて消す
  for (;;) {
    const res = await db.query(
      `DELETE FROM app.thread_members
        WHERE thread_id = $1
          AND user_sub IN (SELECT user_sub FROM app.thread_members WHERE thread_id = $1 LIMIT ${MEMBER_CHUNK})`,
      [threadId],
    );
    if ((res.rowCount ?? 0) < MEMBER_CHUNK) break;
  }
  // ファイルと実行は、上限(5 と 10)があるので少ない。スレッドの行と一緒に消す。
  // usage_runs は消さない(スレッドを消しても、利用量の上限を戻さない)
  await db.tx(async (q) => {
    await q.query('DELETE FROM app.thread_members WHERE thread_id = $1', [threadId]);
    await q.query('DELETE FROM app.files WHERE thread_id = $1', [threadId]);
    await q.query('DELETE FROM app.runs WHERE thread_id = $1', [threadId]);
    await q.query('DELETE FROM app.threads WHERE id = $1', [threadId]);
  });
}

export interface ThreadDeletionDeps {
  db: Db;
  s3: Sender;
  agentcore: Sender;
  bucket: string;
  memoryId: string;
}

// スレッドの行を最後に消す。途中で失敗しても、スレッドが残るので、もう一度消せる
export async function deleteThread(deps: ThreadDeletionDeps, threadId: string): Promise<void> {
  await deleteS3Prefix(deps.s3, deps.bucket, threadPrefix(threadId));
  await deleteMemorySession(deps.agentcore, deps.memoryId, threadId);
  await deleteThreadRows(deps.db, threadId);
}
