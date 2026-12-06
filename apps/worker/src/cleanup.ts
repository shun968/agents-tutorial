// 日次の掃除。保持期間を過ぎたスレッド、止まったままの実行、持ち主のいないファイル、古い記録を片付ける
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { isUuid, type Db } from './db';
import { failStaleRuns } from './stale-runs';
import { deleteS3Prefix, type Sender } from './thread-deletion';

export interface CleanupDeps {
  db: Db;
  // idleBefore より前から動きのないスレッドだけを消す(行、S3、記憶の順)。消したら true(thread-deletion.ts)
  deleteThread(threadId: string, idleBefore: Date): Promise<boolean>;
  s3: Sender;
  bucket: string;
  retentionDays: number;
  now?: () => Date;
  // Lambda の残り時間(ミリ秒)。少なくなったら、続きを翌日に回す
  remainingMs?: () => number;
}

// 月の上限を数えるのに要るのは、今月の分だけ。余裕を見て 62 日残す
const USAGE_RETENTION_DAYS = 62;
const DAY_MS = 24 * 60 * 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const BATCH = 100;
// DSQL は、1つのトランザクションで 3,000 行までしか変更できない
const CHUNK = 1000;
const MIN_REMAINING_MS = 30_000;
const FIRST_UUID = '00000000-0000-0000-0000-000000000000';

export function retentionCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

// これより前の月のロックの行(app.locks の month:YYYY-MM)は、もう使わない
export function monthLockCutoff(now: Date): string {
  const old = new Date(now.getTime() - USAGE_RETENTION_DAYS * DAY_MS + JST_OFFSET_MS);
  return `month:${old.toISOString().slice(0, 7)}`;
}

// スレッドの行がない threads/{id}/ を消す。スレッドの行を消したあとで、S3 の削除に失敗した場合に残る。
// uploads/ の下は、バケットのライフサイクル(1 日)で消える
export async function sweepOrphanPrefixes(
  deps: Pick<CleanupDeps, 'db' | 's3' | 'bucket'>,
  hasTime: () => boolean = () => true,
): Promise<number> {
  let swept = 0;
  let token: string | undefined;
  do {
    const page = await deps.s3.send(
      new ListObjectsV2Command({
        Bucket: deps.bucket,
        Prefix: 'threads/',
        Delimiter: '/',
        ContinuationToken: token,
      }),
    );
    for (const p of page.CommonPrefixes ?? []) {
      if (!hasTime()) return swept;
      const prefix: string = p.Prefix ?? '';
      const threadId = prefix.slice('threads/'.length, -1);
      // 知らない形の名前には触らない
      if (!isUuid(threadId) || prefix !== `threads/${threadId}/`) continue;
      // スレッドの行は、ファイルの受け付けより前に作られる。行がなければ、消されたスレッド
      const thread = await deps.db.query('SELECT 1 FROM app.threads WHERE id = $1', [threadId]);
      if (thread.rows.length > 0) continue;
      await deleteS3Prefix(deps.s3, deps.bucket, prefix);
      swept++;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return swept;
}

export interface CleanupResult {
  threads: number;
  failed: number;
  staleRuns: number;
  orphanPrefixes: number;
  usageRows: number;
  lockRows: number;
}

export async function cleanup(deps: CleanupDeps): Promise<CleanupResult> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const hasTime = () => (deps.remainingMs?.() ?? Infinity) > MIN_REMAINING_MS;
  const result: CleanupResult = { threads: 0, failed: 0, staleRuns: 0, orphanPrefixes: 0, usageRows: 0, lockRows: 0 };

  // 止まったままの実行を、失敗として閉じる(API も、スレッドを開いたときに同じことをする)
  if (hasTime()) result.staleRuns = await failStaleRuns(db, now());

  // 最後の指示(なければ作成)から、保持期間を過ぎたスレッド。
  // ID の順に進む。この回で失敗したスレッドを、もう一度は選ばない
  const cutoff = retentionCutoff(now(), deps.retentionDays);
  let after = FIRST_UUID;
  while (hasTime()) {
    const res = await db.query(
      `SELECT id FROM app.threads
        WHERE coalesce(last_run_at, created_at) < $1 AND id > $2
        ORDER BY id LIMIT ${BATCH}`,
      [cutoff, after],
    );
    for (const row of res.rows) {
      if (!hasTime()) break;
      after = row.id;
      try {
        // スレッドごとに、行、S3、記憶を消す。選んだあとに新しい指示が来ていたら、何も消されない
        if (await deps.deleteThread(row.id, cutoff)) result.threads++;
      } catch (err) {
        // 1つの失敗で全体を止めない。翌日にもう一度試す
        console.error('スレッドを消せなかった', row.id, err);
        result.failed++;
      }
    }
    if (res.rows.length < BATCH) break;
  }

  if (hasTime()) {
    try {
      result.orphanPrefixes = await sweepOrphanPrefixes(deps, hasTime);
    } catch (err) {
      console.error('持ち主のいないファイルを消せなかった', err);
    }
  }

  const usageCutoff = retentionCutoff(now(), USAGE_RETENTION_DAYS);
  while (hasTime()) {
    const res = await db.query(
      `DELETE FROM app.usage_runs
        WHERE run_id IN (SELECT run_id FROM app.usage_runs WHERE created_at < $1 LIMIT ${CHUNK})`,
      [usageCutoff],
    );
    const deleted = res.rowCount ?? 0;
    result.usageRows += deleted;
    if (deleted < CHUNK) break;
  }

  // 古い月のロックの行(月に1行なので、少ない)
  if (hasTime()) {
    const res = await db.query(`DELETE FROM app.locks WHERE key LIKE 'month:%' AND key < $1`, [
      monthLockCutoff(now()),
    ]);
    result.lockRows = res.rowCount ?? 0;
  }

  return result;
}
