import type { FileContentType, Me } from './api/types';

// 画面の側でも先に確かめるための値。正はサーバーの設定(LIMIT_*)で、ここは同じ値を写したもの
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_THREAD = 5;
export const MAX_RUNS_PER_THREAD = 10;
export const MAX_TITLE_LENGTH = 100;
export const MAX_INSTRUCTION_LENGTH = 4000;
export const POLL_INTERVAL_MS = 3000;

// 費用の上限で、新しい指示が止まっているか。項目がない応答は、止まっていない扱いにする
export function isCostStopped(me: Pick<Me, 'usage'>): boolean {
  return me.usage.monthlyCostStopped === true;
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
