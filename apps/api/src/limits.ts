// 利用量の上限。値は Terraform が環境変数 LIMIT_* で渡す
import { HttpError } from './errors';

export interface Limits {
  dailyRunsPerUser: number;
  monthlyRunsTotal: number;
  runsPerThread: number;
  threadsPerUser: number;
  filesPerThread: number;
  fileMaxBytes: number;
}

function int(env: Record<string, string | undefined>, name: string): number {
  const value = Number(env[name]);
  if (!Number.isInteger(value) || value < 0) throw new Error(`環境変数 ${name} が正しくない`);
  return value;
}

export function loadLimits(env: Record<string, string | undefined>): Limits {
  return {
    dailyRunsPerUser: int(env, 'LIMIT_DAILY_RUNS_PER_USER'),
    monthlyRunsTotal: int(env, 'LIMIT_MONTHLY_RUNS_TOTAL'),
    runsPerThread: int(env, 'LIMIT_RUNS_PER_THREAD'),
    threadsPerUser: int(env, 'LIMIT_THREADS_PER_USER'),
    filesPerThread: int(env, 'LIMIT_FILES_PER_THREAD'),
    fileMaxBytes: int(env, 'LIMIT_FILE_MAX_BYTES'),
  };
}

export type LimitCode =
  | 'limit_daily_runs'
  | 'limit_monthly_runs'
  | 'limit_monthly_cost'
  | 'limit_user_monthly_cost'
  | 'limit_thread_runs'
  | 'limit_threads'
  | 'limit_files';

export interface RunCounts {
  threadRuns: number; // このスレッドの指示の数
  dailyRuns: number; // 送る本人の、今日の実行の数
  monthlyRuns: number; // 全員の、今月の実行の数
}

// 新しい指示を受け付けられないとき、その理由を返す
export function checkRunLimits(counts: RunCounts, limits: Limits): LimitCode | null {
  if (counts.threadRuns >= limits.runsPerThread) return 'limit_thread_runs';
  if (counts.dailyRuns >= limits.dailyRunsPerUser) return 'limit_daily_runs';
  if (counts.monthlyRuns >= limits.monthlyRunsTotal) return 'limit_monthly_runs';
  return null;
}

export function checkThreadLimit(ownedThreads: number, limits: Limits): LimitCode | null {
  return ownedThreads >= limits.threadsPerUser ? 'limit_threads' : null;
}

export function checkFileLimit(threadFiles: number, limits: Limits): LimitCode | null {
  return threadFiles >= limits.filesPerThread ? 'limit_files' : null;
}

export function limitError(code: LimitCode, limits: Limits): HttpError {
  const messages: Record<LimitCode, string> = {
    limit_thread_runs: `1つのスレッドで送れる指示は ${limits.runsPerThread} 回までです。続きは新しいスレッドで行ってください。`,
    limit_daily_runs: `1日に送れる指示は ${limits.dailyRunsPerUser} 回までです。明日また試してください。`,
    limit_monthly_runs: '今月の全体の上限に達したため、新しい指示を受け付けていません。',
    limit_monthly_cost: '今月の費用の上限に達したため、新しい指示を受け付けていません。来月になると再開します。',
    limit_user_monthly_cost: '今月、あなたが使える費用の上限に達しました。来月になると再開します。',
    limit_threads: `持てるスレッドは ${limits.threadsPerUser} 個までです。不要なスレッドを削除してください。`,
    limit_files: `1つのスレッドに置けるファイルは ${limits.filesPerThread} 個までです。`,
  };
  return new HttpError(429, code, messages[code]);
}
