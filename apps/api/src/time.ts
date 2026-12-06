// 利用量を数える区切り。日本時間(UTC+9、夏時間なし)の日と月で区切る
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

// 日本時間の今日の 0:00
export function jstDayStart(now: Date): Date {
  const j = new Date(now.getTime() + JST_OFFSET_MS);
  return new Date(Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - JST_OFFSET_MS);
}

// 日本時間の今月1日の 0:00
export function jstMonthStart(now: Date): Date {
  const j = new Date(now.getTime() + JST_OFFSET_MS);
  return new Date(Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), 1) - JST_OFFSET_MS);
}

// 日本時間の年月("2026-12")。月ごとのロックの行のキーに使う
export function jstMonthKey(now: Date): string {
  return new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 7);
}
