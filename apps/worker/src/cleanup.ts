// 日次の掃除。保持期間を過ぎたスレッドと、古い利用量の記録を消す
import type { Db } from './db';

export interface CleanupDeps {
  db: Db;
  deleteThread(threadId: string): Promise<void>;
  retentionDays: number;
  now?: () => Date;
  // Lambda の残り時間(ミリ秒)。少なくなったら、続きを翌日に回す
  remainingMs?: () => number;
}

// 月の上限を数えるのに要るのは、今月の分だけ。余裕を見て 62 日残す
const USAGE_RETENTION_DAYS = 62;
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 100;
// DSQL は、1つのトランザクションで 3,000 行までしか変更できない
const USAGE_CHUNK = 1000;
const MIN_REMAINING_MS = 30_000;

export function retentionCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

export async function cleanup(deps: CleanupDeps): Promise<{ threads: number; failed: number; usageRows: number }> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const hasTime = () => (deps.remainingMs?.() ?? Infinity) > MIN_REMAINING_MS;

  // 最後の指示(なければ作成)から、保持期間を過ぎたスレッド
  const cutoff = retentionCutoff(now(), deps.retentionDays);
  let threads = 0;
  let failed = 0;
  while (hasTime()) {
    const res = await db.query(
      `SELECT id FROM app.threads WHERE coalesce(last_run_at, created_at) < $1 LIMIT ${BATCH}`,
      [cutoff],
    );
    let deleted = 0;
    for (const row of res.rows) {
      if (!hasTime()) break;
      try {
        // スレッドごとに、S3、記憶、行を消す(1スレッドの行は、1つのトランザクションに収まる)
        await deps.deleteThread(row.id);
        deleted++;
      } catch (err) {
        // 1つの失敗で全体を止めない。翌日にもう一度試す
        console.error('スレッドを消せなかった', row.id, err);
        failed++;
      }
    }
    threads += deleted;
    // 1つも消せなかったら、同じ行を取り続けるのでやめる
    if (res.rows.length < BATCH || deleted === 0) break;
  }

  let usageRows = 0;
  const usageCutoff = retentionCutoff(now(), USAGE_RETENTION_DAYS);
  while (hasTime()) {
    const res = await db.query(
      `DELETE FROM app.usage_runs
        WHERE run_id IN (SELECT run_id FROM app.usage_runs WHERE created_at < $1 LIMIT ${USAGE_CHUNK})`,
      [usageCutoff],
    );
    const deleted = res.rowCount ?? 0;
    usageRows += deleted;
    if (deleted < USAGE_CHUNK) break;
  }

  return { threads, failed, usageRows };
}
