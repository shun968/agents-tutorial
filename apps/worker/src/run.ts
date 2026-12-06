// SQS から受け取った指示を1つ実行する
import type { AgentOutcome, AgentRequest } from './agent';
import { isUuid, type Db } from './db';

export interface RunDeps {
  db: Db;
  invoke(request: AgentRequest): Promise<AgentOutcome>;
  // 実行中にスレッドが消されたとき、エージェントが書いた記憶を消す
  deleteMemory(threadId: string): Promise<void>;
  now?: () => Date;
}

// DSQL の text は 1 MiB まで。日本語は1文字 3 バイトなので、余裕を持たせる
const MAX_RESULT_CHARS = 200_000;
const MAX_ERROR_CHARS = 2_000;

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…(以下略)` : text);

export type RunOutcome = 'dropped' | 'interrupted' | 'succeeded' | 'failed' | 'thread_deleted';

// エージェントを呼ぶ前の失敗(DSQL に届かない、など)だけを投げる。SQS がやり直す。
// エージェントを呼んだあとは、失敗も時間切れも記録して、普通に終わる(二重に課金されないように)
export async function processRun(deps: RunDeps, message: { runId?: unknown; threadId?: unknown }): Promise<RunOutcome> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const { runId, threadId } = message;
  if (!isUuid(runId) || !isUuid(threadId)) return 'dropped';

  // スレッドか実行が消されていたら、何もしない
  const found = await db.query(
    `SELECT r.id, r.instruction, r.status
       FROM app.runs r JOIN app.threads t ON t.id = r.thread_id
      WHERE r.id = $1 AND r.thread_id = $2`,
    [runId, threadId],
  );
  const run = found.rows[0];
  if (!run) return 'dropped';

  // running のまま届いたのは、前のワーカーが途中で止まって、SQS が渡し直したもの。
  // エージェントをもう一度は呼ばず、失敗として閉じる
  if (run.status === 'running') {
    await db.query(
      `UPDATE app.runs SET status = 'failed', error = $2, finished_at = $3 WHERE id = $1 AND status = 'running'`,
      [runId, '実行が途中で止まりました。', now()],
    );
    return 'interrupted';
  }
  if (run.status !== 'queued') return 'dropped';

  const started = await db.query(
    `UPDATE app.runs SET status = 'running', started_at = $2 WHERE id = $1 AND status = 'queued'`,
    [runId, now()],
  );
  if (started.rowCount === 0) return 'dropped';

  // アップロードが済んだファイルだけを渡す
  const files = await db.query(
    `SELECT id, name, content_type, size_bytes, s3_key FROM app.files
      WHERE thread_id = $1 AND status = 'ready' ORDER BY created_at, id`,
    [threadId],
  );

  const outcome = await deps.invoke({
    thread_id: threadId,
    run_id: runId,
    instruction: run.instruction,
    files: files.rows.map((f) => ({
      file_id: f.id,
      name: f.name,
      content_type: f.content_type,
      size_bytes: Number(f.size_bytes),
      s3_key: f.s3_key,
    })),
  });

  // ここで DSQL に書けずに投げた場合は、SQS が渡し直し、上の running の分岐で失敗として閉じる
  const ok = 'result' in outcome;
  const saved = await db.query(
    `UPDATE app.runs SET status = $2, result = $3, error = $4, finished_at = $5
      WHERE id = $1 AND status = 'running'`,
    [
      runId,
      ok ? 'succeeded' : 'failed',
      ok ? cut(outcome.result, MAX_RESULT_CHARS) : null,
      ok ? null : cut(outcome.error, MAX_ERROR_CHARS),
      now(),
    ],
  );
  if (saved.rowCount === 0) {
    // 実行中にスレッドが消された。エージェントが、消したあとに記憶を書いているかもしれない
    await deps.deleteMemory(threadId).catch((err) => console.error(err));
    return 'thread_deleted';
  }
  return ok ? 'succeeded' : 'failed';
}
