import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db';
import { deleteThread } from '../src/thread-deletion';

const THREAD = '11111111-1111-4111-8111-111111111111';
const CUTOFF = new Date('2026-11-06T18:00:00Z');

function setup(rowsFor: (sql: string) => any[] = () => [{}]) {
  const log: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    log.push(text.split(' WHERE')[0]! + (text.includes('coalesce(last_run_at, created_at) < $2') && params[1] === CUTOFF ? ' [idle]' : ''));
    const rows = rowsFor(text);
    return { rows, rowCount: rows.length };
  };
  const db: Db = { query, tx: (fn) => fn({ query }) };
  const s3 = {
    async send(cmd: any) {
      const name = cmd.constructor.name;
      log.push(`${name} ${cmd.input.Prefix ?? cmd.input.Delete.Objects.map((o: any) => o.Key)}`);
      return name === 'ListObjectsV2Command' ? { Contents: [{ Key: `threads/${THREAD}/f1` }] } : {};
    },
  };
  const agentcore = {
    async send(cmd: any) {
      const name = cmd.constructor.name;
      log.push(`${name} ${cmd.input.actorId} ${cmd.input.sessionId} ${cmd.input.eventId ?? ''}`.trim());
      return name === 'ListEventsCommand' ? { events: [{ eventId: 'e1' }, { eventId: 'e2' }] } : {};
    },
  };
  return { log, deps: { db, s3, agentcore, bucket: 'b', memoryId: 'm' } };
}

describe('deleteThread', () => {
  it('先に行を消し、そのあとで S3(threads/ と uploads/)と記憶を消す。usage_runs は消さない', async () => {
    const { log, deps } = setup((sql) => (sql.includes('thread_members') ? [] : [{}]));
    expect(await deleteThread(deps, THREAD)).toBe(true);
    expect(log).toEqual([
      'DELETE FROM app.threads',
      'DELETE FROM app.files',
      'DELETE FROM app.runs',
      'DELETE FROM app.thread_members',
      'DELETE FROM app.thread_members',
      `ListObjectsV2Command threads/${THREAD}/`,
      `DeleteObjectsCommand threads/${THREAD}/f1`,
      `ListObjectsV2Command uploads/${THREAD}/`,
      `DeleteObjectsCommand threads/${THREAD}/f1`,
      `ListEventsCommand thread ${THREAD}`,
      `DeleteEventCommand thread ${THREAD} e1`,
      `DeleteEventCommand thread ${THREAD} e2`,
    ]);
  });

  it('idleBefore を渡すと、動きのあったスレッドには何もしない(S3 にも記憶にも触らない)', async () => {
    const { log, deps } = setup((sql) => (sql.startsWith('DELETE FROM app.threads') ? [] : [{}]));
    expect(await deleteThread(deps, THREAD, CUTOFF)).toBe(false);
    expect(log).toEqual(['DELETE FROM app.threads [idle]']);
  });

  it('idleBefore に合うスレッドは消す', async () => {
    const { log, deps } = setup();
    expect(await deleteThread(deps, THREAD, CUTOFF)).toBe(true);
    expect(log[0]).toBe('DELETE FROM app.threads [idle]');
    expect(log).toContain(`ListObjectsV2Command uploads/${THREAD}/`);
  });

  it('行を消したあとの失敗は、記録して先に進む(残りは日次の掃除と、Memory の期限が片付ける)', async () => {
    const { log, deps } = setup();
    const s3 = {
      send: async () => {
        throw new Error('s3 down');
      },
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await deleteThread({ ...deps, s3 }, THREAD)).toBe(true);
    expect(errors).toHaveBeenCalledTimes(2);
    expect(log.at(-1)).toBe(`DeleteEventCommand thread ${THREAD} e2`);
    errors.mockRestore();
  });

  it('行を消せなければ投げ、S3 にも記憶にも触らない', async () => {
    const { log, deps } = setup(() => {
      throw new Error('db down');
    });
    await expect(deleteThread(deps, THREAD)).rejects.toThrow('db down');
    expect(log.some((l) => l.includes('Command'))).toBe(false);
  });

  it('記憶のセッションがなくても失敗しない', async () => {
    const { deps } = setup();
    const agentcore = {
      send: async () => {
        throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
      },
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(deleteThread({ ...deps, agentcore }, THREAD)).resolves.toBe(true);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
