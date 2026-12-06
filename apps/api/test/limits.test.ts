import { describe, expect, it } from 'vitest';
import { checkFileLimit, checkRunLimits, checkThreadLimit, loadLimits, type Limits } from '../src/limits';
import { jstDayStart, jstMonthStart } from '../src/time';

const limits: Limits = {
  dailyRunsPerUser: 10,
  monthlyRunsTotal: 300,
  runsPerThread: 10,
  threadsPerUser: 20,
  filesPerThread: 5,
  fileMaxBytes: 10485760,
};

describe('上限の判定', () => {
  it('上限に達していなければ null', () => {
    expect(checkRunLimits({ threadRuns: 9, dailyRuns: 9, monthlyRuns: 299 }, limits)).toBeNull();
  });
  it('スレッドごとの上限', () => {
    expect(checkRunLimits({ threadRuns: 10, dailyRuns: 0, monthlyRuns: 0 }, limits)).toBe('limit_thread_runs');
  });
  it('1日の上限', () => {
    expect(checkRunLimits({ threadRuns: 0, dailyRuns: 10, monthlyRuns: 0 }, limits)).toBe('limit_daily_runs');
  });
  it('月の上限', () => {
    expect(checkRunLimits({ threadRuns: 0, dailyRuns: 0, monthlyRuns: 300 }, limits)).toBe('limit_monthly_runs');
  });
  it('スレッドの数', () => {
    expect(checkThreadLimit(19, limits)).toBeNull();
    expect(checkThreadLimit(20, limits)).toBe('limit_threads');
  });
  it('ファイルの数', () => {
    expect(checkFileLimit(4, limits)).toBeNull();
    expect(checkFileLimit(5, limits)).toBe('limit_files');
  });
  it('環境変数から読む。ないと失敗する', () => {
    const env = {
      LIMIT_DAILY_RUNS_PER_USER: '10',
      LIMIT_MONTHLY_RUNS_TOTAL: '300',
      LIMIT_RUNS_PER_THREAD: '10',
      LIMIT_THREADS_PER_USER: '20',
      LIMIT_FILES_PER_THREAD: '5',
      LIMIT_FILE_MAX_BYTES: '10485760',
    };
    expect(loadLimits(env)).toEqual(limits);
    expect(() => loadLimits({ ...env, LIMIT_FILES_PER_THREAD: undefined })).toThrow();
  });
});

describe('日本時間の区切り', () => {
  it('日本時間の 0:00 より前は、前の日に入る', () => {
    // 日本時間 12/6 23:59
    expect(jstDayStart(new Date('2026-12-06T14:59:59Z')).toISOString()).toBe('2026-12-05T15:00:00.000Z');
    // 日本時間 12/7 0:00
    expect(jstDayStart(new Date('2026-12-06T15:00:00Z')).toISOString()).toBe('2026-12-06T15:00:00.000Z');
  });
  it('月の区切り', () => {
    // 日本時間 12/1 8:59 は 12 月
    expect(jstMonthStart(new Date('2026-11-30T23:59:00Z')).toISOString()).toBe('2026-11-30T15:00:00.000Z');
    // 日本時間 11/30 23:59 は 11 月
    expect(jstMonthStart(new Date('2026-11-30T14:59:00Z')).toISOString()).toBe('2026-10-31T15:00:00.000Z');
  });
  it('年をまたぐ', () => {
    // 日本時間 2027/1/1 0:30
    expect(jstMonthStart(new Date('2026-12-31T15:30:00Z')).toISOString()).toBe('2026-12-31T15:00:00.000Z');
    expect(jstDayStart(new Date('2026-12-31T15:30:00Z')).toISOString()).toBe('2026-12-31T15:00:00.000Z');
  });
});
