// スレッドの削除(S3 のファイル、AgentCore Memory のイベント、DSQL の行)。
// API の削除と、ワーカーの日次の掃除で使う。
// apps/api と apps/worker は、このファイルを同じ内容で持つ(共有パッケージにしない)。
import { DeleteEventCommand, ListEventsCommand } from '@aws-sdk/client-bedrock-agentcore';
import { DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import type { Db, Queryable } from './db';

// 記憶は、スレッドごとのセッションに持つ。actorId は固定
export const MEMORY_ACTOR_ID = 'thread';

// エージェントとツールが読む場所。署名付き URL では書けない
export const threadPrefix = (threadId: string) => `threads/${threadId}/`;

// 画面からのアップロードを受ける場所。完了のときに、API が上の場所へコピーする
export const uploadPrefix = (threadId: string) => `uploads/${threadId}/`;
export const uploadKey = (threadId: string, fileId: string) => uploadPrefix(threadId) + fileId;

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

const deleteMemberChunk = (q: Queryable, threadId: string) =>
  q.query(
    `DELETE FROM app.thread_members
      WHERE thread_id = $1
        AND user_sub IN (SELECT user_sub FROM app.thread_members WHERE thread_id = $1 LIMIT ${MEMBER_CHUNK})`,
    [threadId],
  );

// スレッドの行を消す。idleBefore を渡すと、最後の動きがそれより前のスレッドだけを消す。
// 消したら true。条件に合わなかったら、何も消さずに false
export async function deleteThreadRows(db: Db, threadId: string, idleBefore?: Date): Promise<boolean> {
  // DSQL は、1つのトランザクションで 3,000 行までしか変更できない。
  // ファイルと実行は、上限(5 と 10)があるので少ない。メンバーは人数に上限がないので、分けて消す。
  // usage_runs は消さない(スレッドを消しても、利用量の上限を戻さない)
  const deleted = await db.tx(async (q) => {
    // スレッドの行への書き込みなので、並行する指示やファイルの追加(行を更新する)とは競合する
    const thread = idleBefore
      ? await q.query(
          'DELETE FROM app.threads WHERE id = $1 AND coalesce(last_run_at, created_at) < $2',
          [threadId, idleBefore],
        )
      : await q.query('DELETE FROM app.threads WHERE id = $1', [threadId]);
    if (idleBefore && thread.rowCount === 0) return false;
    await q.query('DELETE FROM app.files WHERE thread_id = $1', [threadId]);
    await q.query('DELETE FROM app.runs WHERE thread_id = $1', [threadId]);
    await deleteMemberChunk(q, threadId);
    return true;
  });
  if (!deleted) return false;
  // 残りのメンバー(スレッドの行がないので、もう誰からも見えない)
  for (;;) {
    const res = await deleteMemberChunk(db, threadId);
    if ((res.rowCount ?? 0) < MEMBER_CHUNK) break;
  }
  return true;
}

export interface ThreadDeletionDeps {
  db: Db;
  s3: Sender;
  agentcore: Sender;
  bucket: string;
  memoryId: string;
}

// 先に行を消し、そのあとで S3 のファイルと記憶を消す。
// 行を先に消すので、「スレッドは残っているのに、ファイルがない」という状態にならない。
// idleBefore は、日次の掃除が渡す。選んだあとに新しい指示が来たスレッドは、何も消さずに false を返す。
// 行を消したあとの失敗は、記録して先に進む。残った S3 のファイルは日次の掃除が消し、
// 記憶は Memory の期限(30 日)で消える
export async function deleteThread(
  deps: ThreadDeletionDeps,
  threadId: string,
  idleBefore?: Date,
): Promise<boolean> {
  if (!(await deleteThreadRows(deps.db, threadId, idleBefore))) return false;
  const steps = [
    () => deleteS3Prefix(deps.s3, deps.bucket, threadPrefix(threadId)),
    () => deleteS3Prefix(deps.s3, deps.bucket, uploadPrefix(threadId)),
    () => deleteMemorySession(deps.agentcore, deps.memoryId, threadId),
  ];
  for (const step of steps) {
    await step().catch((err) => console.error('スレッドのデータを消せなかった', threadId, err));
  }
  return true;
}
