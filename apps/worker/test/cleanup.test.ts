import { describe, expect, it, vi } from 'vitest';
import { cleanup, monthLockCutoff, retentionCutoff, sweepOrphanPrefixes } from '../src/cleanup';
import type { Db } from '../src/db';

const NOW = new Date('2026-12-06T18:00:00Z');
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function fakeDb(handler: (sql: string, params: unknown[]) => { rows?: any[]; rowCount?: number } | undefined) {
  const log: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    log.push({ sql: text, params });
    const res = handler(text, params) ?? {};
    const rows = res.rows ?? [];
    return { rows, rowCount: res.rowCount ?? rows.length };
  };
  const db: Db = { query, tx: (fn) => fn({ query }) };
  return { db, log };
}

const noS3 = { send: async () => ({}) };

describe('cleanup', () => {
  it('保持期間を過ぎたスレッドを消し、1つ失敗しても続ける。失敗したものを選び直さない', async () => {
    const usage = [1000, 5];
    const { db, log } = fakeDb((sql, params) => {
      if (sql.startsWith('SELECT id FROM app.threads')) {
        // ID の順に、続きだけを返す
        return { rows: [A, B, C].filter((id) => id > (params[1] as string)).map((id) => ({ id })) };
      }
      if (sql.startsWith('DELETE FROM app.usage_runs')) return { rowCount: usage.shift() ?? 0 };
      if (sql.startsWith('DELETE FROM app.locks')) return { rowCount: 1 };
      if (sql.startsWith('UPDATE app.runs')) return { rowCount: 1 };
      return undefined;
    });
    const deleteThread = vi.fn(async (id: string, _idleBefore: Date) => {
      if (id === B) throw new Error('x');
      return id !== C; // C は、選んだあとに新しい指示が来た
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await cleanup({ db, deleteThread, s3: noS3, bucket: 'b', retentionDays: 30, now: () => NOW });
    expect(result).toEqual({ threads: 1, failed: 1, staleRuns: 2, orphanPrefixes: 0, usageRows: 1005, lockRows: 1 });
    // 1回ずつ。30 日前を条件として渡す
    expect(deleteThread.mock.calls.map((c) => [c[0], c[1].toISOString()])).toEqual([
      [A, '2026-11-06T18:00:00.000Z'],
      [B, '2026-11-06T18:00:00.000Z'],
      [C, '2026-11-06T18:00:00.000Z'],
    ]);
    const select = log.find((l) => l.sql.startsWith('SELECT id FROM app.threads'))!;
    expect(select.sql).toContain('coalesce(last_run_at, created_at) < $1 AND id > $2 ORDER BY id');
    // 利用量は 62 日前より古い行を、分けて消す
    const usageDeletes = log.filter((l) => l.sql.startsWith('DELETE FROM app.usage_runs'));
    expect(usageDeletes).toHaveLength(2);
    expect((usageDeletes[0]!.params[0] as Date).toISOString()).toBe('2026-10-05T18:00:00.000Z');
    // 古い月のロックの行
    expect(log.at(-1)).toEqual({ sql: "DELETE FROM app.locks WHERE key LIKE 'month:%' AND key < $1", params: ['month:2026-10'] });
  });

  it('100 件を超えるスレッドは、続きから選ぶ', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
    const { db } = fakeDb((sql, params) =>
      sql.startsWith('SELECT id FROM app.threads')
        ? { rows: ids.filter((id) => id > (params[1] as string)).slice(0, 100).map((id) => ({ id })) }
        : undefined);
    // すべて失敗しても、同じものを選び続けない
    const deleteThread = vi.fn(async (_id: string, _idleBefore: Date): Promise<boolean> => {
      throw new Error('x');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await cleanup({ db, deleteThread, s3: noS3, bucket: 'b', retentionDays: 30, now: () => NOW });
    expect(deleteThread).toHaveBeenCalledTimes(150);
    expect(result.failed).toBe(150);
  });

  it('残り時間が少なければ、何もしない', async () => {
    const { db, log } = fakeDb(() => undefined);
    const deleteThread = vi.fn(async () => true);
    const result = await cleanup({ db, deleteThread, s3: noS3, bucket: 'b', retentionDays: 30, remainingMs: () => 1000 });
    expect(result).toEqual({ threads: 0, failed: 0, staleRuns: 0, orphanPrefixes: 0, usageRows: 0, lockRows: 0 });
    expect(log).toHaveLength(0);
  });

  it('区切りの計算', () => {
    expect(retentionCutoff(NOW, 30).toISOString()).toBe('2026-11-06T18:00:00.000Z');
    expect(monthLockCutoff(NOW)).toBe('month:2026-10');
    // 今月と先月の行は、必ず残る
    expect(monthLockCutoff(new Date('2026-03-01T00:00:00Z')) < 'month:2026-02').toBe(true);
  });
});

describe('sweepOrphanPrefixes', () => {
  it('スレッドの行がない threads/{id}/ だけを消す', async () => {
    const { db } = fakeDb((sql, params) =>
      sql.startsWith('SELECT 1 FROM app.threads') ? { rows: params[0] === A ? [{}] : [] } : undefined);
    const calls: string[] = [];
    const s3 = {
      async send(cmd: any) {
        const name = cmd.constructor.name;
        if (name === 'ListObjectsV2Command' && cmd.input.Delimiter === '/') {
          calls.push(`list ${cmd.input.Prefix}`);
          return { CommonPrefixes: [{ Prefix: `threads/${A}/` }, { Prefix: `threads/${B}/` }, { Prefix: 'threads/not-a-uuid/' }] };
        }
        if (name === 'ListObjectsV2Command') return { Contents: [{ Key: `${cmd.input.Prefix}f1` }] };
        calls.push(`delete ${cmd.input.Delete.Objects.map((o: any) => o.Key)}`);
        return {};
      },
    };
    expect(await sweepOrphanPrefixes({ db, s3, bucket: 'b' })).toBe(1);
    expect(calls).toEqual(['list threads/', `delete threads/${B}/f1`]);
  });
});
