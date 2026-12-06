// 止まったままの実行を、失敗として閉じる。
// API(スレッドを開いたとき)と、ワーカー(日次の掃除)で使う。
// apps/api と apps/worker は、このファイルを同じ内容で持つ(共有パッケージにしない)。
import type { Queryable } from './db';

// 実行の上限時間(5 分)に余裕を足した時間。これを過ぎても running なら、ワーカーが途中で止まっている
export const RUNNING_STALE_MS = 10 * 60_000;
// これを過ぎても queued なら、キューから渡されなかった。
// 正しく待っている実行を閉じないように、長めにする(ワーカーが続けて止まると、同じスレッドの
// 次の指示は、SQS の可視性タイムアウト 33 分の 2 回分は渡されない)
export const QUEUED_STALE_MS = 6 * 60 * 60_000;

export const STALE_RUNNING_ERROR =
  '実行が途中で止まったため、失敗として扱いました。もう一度指示を送ってください。';
export const STALE_QUEUED_ERROR =
  '実行が始まらなかったため、失敗として扱いました。もう一度指示を送ってください。';

export interface RunTimes {
  status: string;
  created_at: Date;
  started_at: Date | null;
}

// 止まったままの実行なら、記録するエラーの文を返す
export function staleRunError(run: RunTimes, now: Date): string | null {
  if (run.status === 'running' && run.started_at) {
    return now.getTime() - new Date(run.started_at).getTime() > RUNNING_STALE_MS ? STALE_RUNNING_ERROR : null;
  }
  if (run.status === 'queued') {
    return now.getTime() - new Date(run.created_at).getTime() > QUEUED_STALE_MS ? STALE_QUEUED_ERROR : null;
  }
  return null;
}

// DSQL は、1つのトランザクションで 3,000 行までしか変更できない
const CHUNK = 1000;

// 止まったままの実行を failed にする。threadId を渡すと、そのスレッドだけ。閉じた数を返す
export async function failStaleRuns(q: Queryable, now: Date, threadId?: string): Promise<number> {
  const kinds = [
    { status: 'running', column: 'started_at', ms: RUNNING_STALE_MS, error: STALE_RUNNING_ERROR },
    { status: 'queued', column: 'created_at', ms: QUEUED_STALE_MS, error: STALE_QUEUED_ERROR },
  ];
  let total = 0;
  for (const kind of kinds) {
    const params: unknown[] = [kind.error, now, new Date(now.getTime() - kind.ms)];
    if (threadId) params.push(threadId);
    for (;;) {
      const res = await q.query(
        `UPDATE app.runs SET status = 'failed', error = $1, finished_at = $2
          WHERE status = '${kind.status}'
            AND id IN (SELECT id FROM app.runs
                        WHERE status = '${kind.status}' AND ${kind.column} < $3
                          ${threadId ? 'AND thread_id = $4' : ''}
                        LIMIT ${CHUNK})`,
        params,
      );
      const changed = res.rowCount ?? 0;
      total += changed;
      if (changed < CHUNK) break;
    }
  }
  return total;
}
