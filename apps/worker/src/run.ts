// SQS から受け取った指示を1つ実行する
import type { AgentOutcome, AgentRequest } from './agent';
import { isUuid, type Db } from './db';

export interface RunDeps {
  db: Db;
  invoke(request: AgentRequest): Promise<AgentOutcome>;
  // 実行のセッションを止める(成功しても、時間切れでも呼ぶ)
  stopSession(runId: string): Promise<void>;
  // S3 のオブジェクトの大きさと ETag。なければ null
  headFile(s3Key: string): Promise<{ size: number; etag: string } | null>;
  // 実行中にスレッドが消されたとき、エージェントが書いた記憶を消す
  deleteMemory(threadId: string): Promise<void>;
  now?: () => Date;
}

// DSQL の text は 1 MiB まで。日本語は1文字 3 バイトなので、余裕を持たせる
const MAX_RESULT_CHARS = 200_000;
const MAX_ERROR_CHARS = 2_000;

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…(以下略)` : text);

export type RunOutcome =
  | 'dropped'
  | 'interrupted'
  | 'file_changed'
  | 'succeeded'
  | 'failed'
  | 'superseded'
  | 'thread_deleted';

// エージェントを呼ぶ前の失敗(DSQL や S3 に届かない、など)だけを投げる。SQS がやり直す。
// そのために、実行を running にするのは、エージェントを呼ぶ直前の最後の文にする。
// エージェントを呼んだあとは、失敗も時間切れも記録して、普通に終わる(二重に課金されないように)
export async function processRun(deps: RunDeps, message: { runId?: unknown; threadId?: unknown }): Promise<RunOutcome> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const { runId, threadId } = message;
  if (!isUuid(runId) || !isUuid(threadId)) return 'dropped';

  // エージェントを一度も呼ばずに終わる実行は、利用量を 0 として記録する。
  // 記録のない行は、月の費用の見積もりで、見込みの額(最悪の場合の額)で数えられ続けるため。
  // すでに記録のある行は、書き換えない。書けなくても、先に進む
  const recordNoUsage = () =>
    db
      .query(
        `UPDATE app.usage_runs SET input_tokens = 0, output_tokens = 0
          WHERE run_id = $1 AND input_tokens IS NULL AND output_tokens IS NULL`,
        [runId],
      )
      .then(() => {})
      .catch((err) => console.error('利用量を記録できなかった', runId, err));

  // スレッドか実行が消されていたら、何もしない
  const found = await db.query(
    `SELECT r.id, r.instruction, r.status, r.started_at
       FROM app.runs r JOIN app.threads t ON t.id = r.thread_id
      WHERE r.id = $1 AND r.thread_id = $2`,
    [runId, threadId],
  );
  const run = found.rows[0];
  if (!run) {
    // 待っている間に、スレッドごと消された
    await recordNoUsage();
    return 'dropped';
  }

  // running のまま届いたのは、前のワーカーが途中で止まって、SQS が渡し直したもの。
  // エージェントをもう一度は呼ばず、失敗として閉じる
  if (run.status === 'running') {
    await db.query(
      `UPDATE app.runs SET status = 'failed', error = $2, finished_at = $3 WHERE id = $1 AND status = 'running'`,
      [runId, '実行が途中で止まりました。', now()],
    );
    await deps.stopSession(runId).catch((err) => console.error('セッションを止められなかった', err));
    // 前のワーカーは、running にした直後にエージェントを呼んでいる。使われたトークン数は分からないので、
    // 0 にはしない(見込みの額のままにする)
    return 'interrupted';
  }
  if (run.status !== 'queued') {
    // 一度も running にならずに閉じられた実行(待ちすぎで失敗にされた、など)は、エージェントを呼んでいない。
    // 一度でも running になった実行は、呼んだ可能性があるので、0 にはしない
    if (!run.started_at) await recordNoUsage();
    return 'dropped';
  }

  // アップロードが済んだファイルだけを渡す
  const files = await db.query(
    `SELECT id, name, content_type, size_bytes, s3_key, etag FROM app.files
      WHERE thread_id = $1 AND status = 'ready' ORDER BY created_at, id`,
    [threadId],
  );

  // アップロードの完了のときに控えた大きさと ETag が、いまのファイルと合っているかを確かめる。
  // ファイルは、完了のときに API が threads/ へコピーしたもので、署名付き URL では書き換えられない。
  // ここは、食い違いに気づくための確認
  for (const f of files.rows) {
    const head = await deps.headFile(f.s3_key);
    if (!head || !f.etag || head.etag !== f.etag || head.size !== Number(f.size_bytes)) {
      await db.query(
        `UPDATE app.runs SET status = 'failed', error = $2, finished_at = $3 WHERE id = $1 AND status = 'queued'`,
        [
          runId,
          `添付ファイル「${f.name}」が、アップロードのときの内容と合わないか、なくなっています。新しいスレッドで、ファイルを添付し直してください。`,
          now(),
        ],
      );
      await recordNoUsage();
      return 'file_changed';
    }
  }

  // エージェントを呼ぶ前の、最後の文
  const started = await db.query(
    `UPDATE app.runs SET status = 'running', started_at = $2 WHERE id = $1 AND status = 'queued'`,
    [runId, now()],
  );
  if (started.rowCount === 0) {
    // 直前まで queued だったので、エージェントは呼ばれていない
    await recordNoUsage();
    return 'dropped';
  }

  let outcome: AgentOutcome;
  try {
    outcome = await deps.invoke({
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
  } finally {
    // 終わっても、時間切れでも、セッションを止める。失敗は記録して無視する
    await deps.stopSession(runId).catch((err) => console.error('セッションを止められなかった', err));
  }

  // エージェントが報告したトークン数を、利用量の行に書く(成功でも失敗でも)。月の費用の見積もりに使う。
  // 書けなくても、実行は失敗にしない(db.query が競合をやり直したあとの失敗)。
  // 書けなかった行は、見積もりでは1回あたりの見込みの額で数えられる
  if (outcome.usage) {
    await db
      .query('UPDATE app.usage_runs SET input_tokens = $2, output_tokens = $3 WHERE run_id = $1', [
        runId,
        outcome.usage.inputTokens,
        outcome.usage.outputTokens,
      ])
      .catch((err) => console.error('トークン数を記録できなかった', runId, err));
  }

  // ここで DSQL に書けずに投げた場合は、SQS が渡し直し、上の running の分岐で失敗として閉じる
  const result = 'result' in outcome ? outcome.result : null;
  const error = 'error' in outcome ? outcome.error : null;
  const ok = result !== null;
  const saved = await db.query(
    `UPDATE app.runs SET status = $2, result = $3, error = $4, finished_at = $5
      WHERE id = $1 AND status = 'running'`,
    [
      runId,
      ok ? 'succeeded' : 'failed',
      result !== null ? cut(result, MAX_RESULT_CHARS) : null,
      result !== null ? null : cut(error ?? 'エージェントの応答を読めませんでした。', MAX_ERROR_CHARS),
      now(),
    ],
  );
  if (saved.rowCount === 0) {
    const thread = await db.query('SELECT 1 FROM app.threads WHERE id = $1', [threadId]);
    // 止まったままの実行として、先に失敗にされていた
    if (thread.rows.length > 0) return 'superseded';
    // 実行中にスレッドが消された。エージェントが、消したあとに記憶を書いているかもしれない
    await deps.deleteMemory(threadId).catch((err) => console.error(err));
    return 'thread_deleted';
  }
  return ok ? 'succeeded' : 'failed';
}
