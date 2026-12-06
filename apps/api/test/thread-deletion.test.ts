import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db';
import { deleteThread } from '../src/thread-deletion';

const THREAD = '11111111-1111-4111-8111-111111111111';

describe('deleteThread', () => {
  it('S3、記憶、行の順に消す。スレッドの行は最後。usage_runs は消さない', async () => {
    const log: string[] = [];
    const query = async (sql: string) => {
      log.push(sql.replace(/\s+/g, ' ').trim().split(' WHERE')[0]!);
      return { rows: [], rowCount: 0 };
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
    await deleteThread({ db, s3, agentcore, bucket: 'b', memoryId: 'm' }, THREAD);
    expect(log).toEqual([
      `ListObjectsV2Command threads/${THREAD}/`,
      `DeleteObjectsCommand threads/${THREAD}/f1`,
      `ListEventsCommand thread ${THREAD}`,
      `DeleteEventCommand thread ${THREAD} e1`,
      `DeleteEventCommand thread ${THREAD} e2`,
      'DELETE FROM app.thread_members',
      'DELETE FROM app.thread_members',
      'DELETE FROM app.files',
      'DELETE FROM app.runs',
      'DELETE FROM app.threads',
    ]);
  });

  it('記憶のセッションがなくても失敗しない', async () => {
    const query = async () => ({ rows: [], rowCount: 0 });
    const db: Db = { query, tx: (fn) => fn({ query }) };
    const s3 = { send: async () => ({}) };
    const agentcore = {
      send: async () => {
        throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
      },
    };
    await expect(deleteThread({ db, s3, agentcore, bucket: 'b', memoryId: 'm' }, THREAD)).resolves.toBeUndefined();
  });
});
