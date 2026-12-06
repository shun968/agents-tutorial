import { describe, expect, it } from 'vitest';
import { createDb, isUuid, withOccRetry, type Conn } from '../src/db';

const occ = () => Object.assign(new Error('change conflicts with another transaction (OC000)'), {
  code: '40001',
  severity: 'ERROR',
});
const noSleep = async () => {};

function fakeConn(log: string[], fail: (sql: string) => Error | undefined = () => undefined): Conn {
  return {
    async query(sql) {
      log.push(sql);
      const err = fail(sql);
      if (err) throw err;
      return { rows: [], rowCount: 0 };
    },
    async end() {
      log.push('end');
    },
  };
}

describe('withOccRetry', () => {
  it('競合(40001)はやり直す', async () => {
    let n = 0;
    const result = await withOccRetry(async () => {
      if (++n < 3) throw occ();
      return 'ok';
    }, { sleep: noSleep });
    expect(result).toBe('ok');
    expect(n).toBe(3);
  });
  it('ほかのエラーはやり直さない', async () => {
    let n = 0;
    await expect(withOccRetry(async () => { n++; throw new Error('x'); }, { sleep: noSleep })).rejects.toThrow('x');
    expect(n).toBe(1);
  });
  it('回数の上限でやめる', async () => {
    let n = 0;
    await expect(withOccRetry(async () => { n++; throw occ(); }, { retries: 2, sleep: noSleep })).rejects.toThrow();
    expect(n).toBe(3);
  });
});

describe('createDb', () => {
  it('コミットで競合したら、ロールバックして最初からやり直す', async () => {
    const log: string[] = [];
    let commits = 0;
    const db = createDb(async () => fakeConn(log, (sql) => (sql === 'COMMIT' && ++commits === 1 ? occ() : undefined)), { sleep: noSleep });
    let runs = 0;
    await db.tx(async (q) => {
      runs++;
      await q.query('INSERT 1');
    });
    expect(runs).toBe(2);
    expect(log).toEqual(['BEGIN', 'INSERT 1', 'COMMIT', 'ROLLBACK', 'BEGIN', 'INSERT 1', 'COMMIT']);
  });

  it('コミットでの一意性の違反(23505)も、競合としてやり直す', async () => {
    const log: string[] = [];
    let commits = 0;
    const dup = () => Object.assign(new Error('duplicate key'), { code: '23505', severity: 'ERROR' });
    const db = createDb(async () => fakeConn(log, (sql) => (sql === 'COMMIT' && ++commits === 1 ? dup() : undefined)), { sleep: noSleep });
    let runs = 0;
    await db.tx(async (q) => {
      runs++;
      await q.query('INSERT lock');
    });
    expect(runs).toBe(2);
    expect(log).toEqual(['BEGIN', 'INSERT lock', 'COMMIT', 'ROLLBACK', 'BEGIN', 'INSERT lock', 'COMMIT']);
  });

  it('文の途中の一意性の違反は、やり直さずに投げる', async () => {
    const dup = Object.assign(new Error('duplicate key'), { code: '23505', severity: 'ERROR' });
    const db = createDb(async () => fakeConn([], (sql) => (sql === 'INSERT x' ? dup : undefined)), { sleep: noSleep });
    let runs = 0;
    await expect(db.tx(async (q) => { runs++; await q.query('INSERT x'); })).rejects.toMatchObject({ code: '23505' });
    expect(runs).toBe(1);
  });

  it('fn のエラーはロールバックして、そのまま投げる', async () => {
    const log: string[] = [];
    const db = createDb(async () => fakeConn(log), { sleep: noSleep });
    await expect(db.tx(async () => { throw new Error('limit'); })).rejects.toThrow('limit');
    expect(log).toEqual(['BEGIN', 'ROLLBACK']);
  });

  it('接続を使い回し、最初の文が切断で失敗したら、つなぎ直す', async () => {
    const log: string[] = [];
    let connects = 0;
    const db = createDb(async () => {
      const n = ++connects;
      // 1本目の接続は、2回目の操作のときには切れている
      let used = 0;
      return fakeConn(log, () => (n === 1 && ++used > 1 ? new Error('Connection terminated') : undefined));
    }, { sleep: noSleep });
    await db.query('SELECT 1');
    await db.query('SELECT 2');
    await db.query('SELECT 3');
    expect(connects).toBe(2);
    expect(log).toEqual(['SELECT 1', 'SELECT 2', 'end', 'SELECT 2', 'SELECT 3']);
  });

  it('古い接続は作り直す(DSQL の接続は 60 分まで)', async () => {
    let connects = 0;
    let time = 0;
    const db = createDb(async () => { connects++; return fakeConn([]); }, { now: () => time });
    await db.query('SELECT 1');
    time = 49 * 60_000;
    await db.query('SELECT 1');
    expect(connects).toBe(1);
    time = 51 * 60_000;
    await db.query('SELECT 1');
    expect(connects).toBe(2);
  });

  it('SQL のエラーでは、接続を捨てない', async () => {
    let connects = 0;
    const sqlError = Object.assign(new Error('dup'), { code: '23505', severity: 'ERROR' });
    const db = createDb(async () => { connects++; return fakeConn([], (sql) => (sql === 'BAD' ? sqlError : undefined)); });
    await expect(db.query('BAD')).rejects.toThrow('dup');
    await db.query('SELECT 1');
    expect(connects).toBe(1);
  });
});

describe('isUuid', () => {
  it('UUID だけを通す', () => {
    expect(isUuid('11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(isUuid('../other')).toBe(false);
    expect(isUuid(undefined)).toBe(false);
  });
});
