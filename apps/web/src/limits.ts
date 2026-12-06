import type { FileContentType, Me } from './api/types';

// 画面の側でも先に確かめるための値。正はサーバーの設定(LIMIT_*)で、ここは同じ値を写したもの
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_THREAD = 5;
export const MAX_RUNS_PER_THREAD = 10;
export const MAX_TITLE_LENGTH = 100;
export const MAX_INSTRUCTION_LENGTH = 4000;
export const POLL_INTERVAL_MS = 3000;
export const POLL_MAX_INTERVAL_MS = 30_000;

// 定期的な読み直しの結果。blocked は、API の手前(CloudFront と WAF)で制限されたとき
export type PollOutcome = 'ok' | 'blocked' | 'other';

// 次の読み直しまでの間隔。制限されている間は倍に延ばし(30 秒まで)、成功したら元に戻す
export function nextPollDelay(current: number, outcome: PollOutcome): number {
  if (outcome === 'blocked') return Math.min(current * 2, POLL_MAX_INTERVAL_MS);
  if (outcome === 'ok') return POLL_INTERVAL_MS;
  return current;
}

// 費用の上限で、新しい指示が止まっているか。'global' は全体、'user' はこの利用者だけ。
// 項目がない応答は、止まっていない扱いにする。両方なら、全体のほうだけを伝える
export type CostStop = 'global' | 'user';

export function costStop(me: Pick<Me, 'usage'>): CostStop | null {
  if (me.usage.monthlyCostStopped === true) return 'global';
  if (me.usage.userCostStopped === true) return 'user';
  return null;
}

// 送信が断られたときのコードが、費用の上限によるものか
export function isCostStopCode(code: string): boolean {
  return code === 'limit_monthly_cost' || code === 'limit_user_monthly_cost';
}

// ブラウザーが種類を付けないことがあるので、拡張子でも判定する
export function detectContentType(file: { name: string; type: string }): FileContentType | null {
  if (file.type === 'application/pdf' || file.type === 'image/png') return file.type;
  if (file.type !== '') return null;
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf')) return 'application/pdf';
  if (name.endsWith('.png')) return 'image/png';
  return null;
}

// 送る前の確認。問題があれば、理由の文を返す
export function validateFile(file: { name: string; type: string; size: number }, currentCount: number): string | null {
  if (currentCount >= MAX_FILES_PER_THREAD) return `1つのスレッドに置けるファイルは ${MAX_FILES_PER_THREAD} 個までです。`;
  if (!detectContentType(file)) return 'PDF か PNG のファイルを選んでください。';
  if (file.size === 0) return '空のファイルは送れません。';
  if (file.size > MAX_FILE_BYTES) return 'ファイルは 10 MB までです。';
  return null;
}
