import { describe, expect, it } from 'vitest';
import { failStaleRuns, STALE_QUEUED_ERROR, STALE_RUNNING_ERROR, staleRunError } from '../src/stale-runs';

const NOW = new Date('2026-12-06T03:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

describe('staleRunError', () => {
  it('running は、開始から 10 分を過ぎたら', () => {
    expect(staleRunError({ status: 'running', created_at: ago(60), started_at: ago(9) }, NOW)).toBeNull();
    expect(staleRunError({ status: 'running', created_at: ago(60), started_at: ago(11) }, NOW)).toBe(STALE_RUNNING_ERROR);
  });
  it('queued は、作成から 6 時間を過ぎたら', () => {
    // ワーカーが 2 回続けて止まったときの待ち(33 分 x 2)では、閉じない
    expect(staleRunError({ status: 'queued', created_at: ago(91), started_at: null }, NOW)).toBeNull();
    expect(staleRunError({ status: 'queued', created_at: ago(359), started_at: null }, NOW)).toBeNull();
    expect(staleRunError({ status: 'queued', created_at: ago(361), started_at: null }, NOW)).toBe(STALE_QUEUED_ERROR);
  });
  it('終わった実行は対象外', () => {
    expect(staleRunError({ status: 'succeeded', created_at: ago(999), started_at: ago(999) }, NOW)).toBeNull();
    expect(staleRunError({ status: 'failed', created_at: ago(999), started_at: null }, NOW)).toBeNull();
  });
});

describe('failStaleRuns', () => {
  it('running と queued を、それぞれの期限で failed にする', async () => {
    const log: { sql: string; params: unknown[] }[] = [];
    const q = {
      async query(sql: string, params: unknown[] = []) {
        log.push({ sql, params });
        return { rows: [], rowCount: 2 };
      },
    };
    expect(await failStaleRuns(q, NOW, 't1')).toBe(4);
    expect(log).toHaveLength(2);
    expect(log[0]!.sql).toContain("status = 'running' AND started_at < $3");
    expect(log[0]!.sql).toContain('AND thread_id = $4');
    expect(log[0]!.params).toEqual([STALE_RUNNING_ERROR, NOW, ago(10), 't1']);
    expect(log[1]!.sql).toContain("status = 'queued' AND created_at < $3");
    expect(log[1]!.params).toEqual([STALE_QUEUED_ERROR, NOW, ago(360), 't1']);
  });
  it('スレッドを指定しなければ、すべてのスレッドが対象', async () => {
    const log: { sql: string; params: unknown[] }[] = [];
    const q = {
      async query(sql: string, params: unknown[] = []) {
        log.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    };
    await failStaleRuns(q, NOW);
    expect(log[0]!.sql).not.toContain('thread_id');
    expect(log[0]!.params).toHaveLength(3);
  });
});
