import { describe, expect, it } from 'vitest';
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
  it('S3、記憶、行の順に消し、最後にもう一度 S3 を消す。usage_runs は消さない', async () => {
    const { log, deps } = setup((sql) => (sql.includes('thread_members') ? [] : [{}]));
    expect(await deleteThread(deps, THREAD)).toBe(true);
    expect(log).toEqual([
      `ListObjectsV2Command threads/${THREAD}/`,
      `DeleteObjectsCommand threads/${THREAD}/f1`,
      `ListEventsCommand thread ${THREAD}`,
      `DeleteEventCommand thread ${THREAD} e1`,
      `DeleteEventCommand thread ${THREAD} e2`,
      'DELETE FROM app.threads',
      'DELETE FROM app.files',
      'DELETE FROM app.runs',
      'DELETE FROM app.thread_members',
      'DELETE FROM app.thread_members',
      `ListObjectsV2Command threads/${THREAD}/`,
      `DeleteObjectsCommand threads/${THREAD}/f1`,
    ]);
  });

  it('idleBefore を渡すと、先に確かめる。動きのあったスレッドには、何もしない', async () => {
    const { log, deps } = setup((sql) => (sql.startsWith('SELECT 1 FROM app.threads') ? [] : [{}]));
    expect(await deleteThread(deps, THREAD, CUTOFF)).toBe(false);
    expect(log).toEqual(['SELECT 1 FROM app.threads [idle]']);
  });

  it('確かめたあとに新しい指示が来たら、行を消さない(最後の DELETE でも条件を見る)', async () => {
    const { log, deps } = setup((sql) => (sql.startsWith('DELETE FROM app.threads') ? [] : [{}]));
    expect(await deleteThread(deps, THREAD, CUTOFF)).toBe(false);
    expect(log.at(-1)).toBe('DELETE FROM app.threads [idle]');
    expect(log.some((l) => l.startsWith('DELETE FROM app.files') || l.startsWith('DELETE FROM app.runs'))).toBe(false);
  });

  it('記憶のセッションがなくても失敗しない', async () => {
    const { deps } = setup();
    const agentcore = {
      send: async () => {
        throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
      },
    };
    await expect(deleteThread({ ...deps, s3: { send: async () => ({}) }, agentcore }, THREAD)).resolves.toBe(true);
  });
});
