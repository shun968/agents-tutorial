import { describe, expect, it, vi } from 'vitest';
import { cleanup, retentionCutoff } from '../src/cleanup';
import type { Db } from '../src/db';

const NOW = new Date('2026-12-06T18:00:00Z');

function fakeDb(threadIds: string[], usageDeleted: number[]) {
  const log: { sql: string; params: unknown[] }[] = [];
  let selects = 0;
  const query = async (sql: string, params: unknown[] = []) => {
    log.push({ sql: sql.trim(), params });
    if (sql.trim().startsWith('SELECT id FROM app.threads')) {
      const rows = selects++ === 0 ? threadIds.map((id) => ({ id })) : [];
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: usageDeleted.shift() ?? 0 };
  };
  const db: Db = { query, tx: (fn) => fn({ query }) };
  return { db, log };
}

describe('cleanup', () => {
  it('保持期間を過ぎたスレッドを消し、1つ失敗しても続ける', async () => {
    const { db, log } = fakeDb(['a', 'b', 'c'], [1000, 5]);
    const deleteThread = vi.fn(async (id: string) => {
      if (id === 'b') throw new Error('x');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await cleanup({ db, deleteThread, retentionDays: 30, now: () => NOW });
    expect(result).toEqual({ threads: 2, failed: 1, usageRows: 1005 });
    expect(deleteThread.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c']);
    // 30 日前より古いスレッド
    expect((log[0]!.params[0] as Date).toISOString()).toBe('2026-11-06T18:00:00.000Z');
    expect(log[0]!.sql).toContain('coalesce(last_run_at, created_at) < $1');
    // 利用量は 62 日前より古い行を、分けて消す
    const usage = log.filter((l) => l.sql.startsWith('DELETE FROM app.usage_runs'));
    expect(usage).toHaveLength(2);
    expect((usage[0]!.params[0] as Date).toISOString()).toBe('2026-10-05T18:00:00.000Z');
  });

  it('残り時間が少なければ、何もしない', async () => {
    const { db, log } = fakeDb(['a'], []);
    const deleteThread = vi.fn(async () => {});
    const result = await cleanup({ db, deleteThread, retentionDays: 30, remainingMs: () => 1000 });
    expect(result).toEqual({ threads: 0, failed: 0, usageRows: 0 });
    expect(log).toHaveLength(0);
  });

  it('retentionCutoff', () => {
    expect(retentionCutoff(NOW, 30).toISOString()).toBe('2026-11-06T18:00:00.000Z');
  });
});
