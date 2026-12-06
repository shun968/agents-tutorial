import { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { createApp, type Deps } from '../src/app';
import { createAws, type Aws } from '../src/aws';
import type { Config } from '../src/config';
import type { Db, QueryResult } from '../src/db';

const THREAD = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-06T03:00:00Z');

const config: Config = {
  allowedGroups: ['members'],
  userPoolId: 'pool',
  dsqlEndpoint: 'example.dsql.ap-northeast-1.on.aws',
  dsqlRole: 'api',
  filesBucket: 'bucket',
  queueUrl: 'https://sqs.example/q.fifo',
  memoryId: 'mem',
  region: 'ap-northeast-1',
  limits: {
    dailyRunsPerUser: 10,
    monthlyRunsTotal: 300,
    runsPerThread: 10,
    threadsPerUser: 20,
    filesPerThread: 5,
    fileMaxBytes: 10485760,
  },
};

type Handler = (sql: string, params: unknown[]) => any[] | undefined;

// SQL の文字列を見て行を返す、簡単な代わりの DB
function fakeDb(handler: Handler) {
  const log: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []): Promise<QueryResult> => {
    log.push({ sql, params });
    const rows = handler(sql, params) ?? [];
    return { rows, rowCount: rows.length };
  };
  const db: Db = { query, tx: (fn) => fn({ query }) };
  return { db, log };
}

function fakeAws(): Aws {
  return {
    presignUpload: vi.fn(async (key: string, contentType: string) => ({
      url: 'https://s3.example/',
      fields: { key, 'Content-Type': contentType },
    })),
    presignDownload: vi.fn(async () => 'https://s3.example/get'),
    objectSize: vi.fn(async () => 123),
    deleteObject: vi.fn(async () => {}),
    enqueueRun: vi.fn(async () => {}),
    listGroupUsers: vi.fn(async () => [
      { sub: 'owner', email: 'o@example.com', name: 'Owner' },
      { sub: 'friend', email: 'f@example.com', name: 'Friend' },
    ]),
  };
}

function setup(handler: Handler) {
  const { db, log } = fakeDb(handler);
  const deps: Deps = { db, aws: fakeAws(), config, deleteThread: vi.fn(async () => {}), now: () => NOW };
  const app = createApp(deps);
  const call = (method: string, path: string, claims: unknown, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      { event: { requestContext: { authorizer: { jwt: { claims } } } } },
    );
  return { deps, log, call };
}

const owner = { sub: 'owner', email: 'o@example.com', name: 'Owner', 'cognito:groups': '[members]' };
const member = { sub: 'friend', email: 'f@example.com', name: 'Friend', 'cognito:groups': '[members]' };
const stranger = { sub: 'stranger', email: 's@example.com', name: 'S', 'cognito:groups': '[members]' };

const threadRow = { id: THREAD, owner_sub: 'owner', owner_name: 'Owner', title: 't', created_at: NOW, last_run_at: null };

// スレッドは owner のもので、friend に共有されている
const base: Handler = (sql, params) => {
  if (sql.includes('FROM app.threads t') && sql.includes('is_member')) {
    return params[0] === THREAD ? [{ ...threadRow, is_member: params[1] === 'friend' }] : [];
  }
  if (sql.includes('FOR UPDATE')) return [{ id: THREAD }];
  if (sql.startsWith('UPDATE app.threads')) return [{}];
  if (sql.includes('count(*)')) return [{ n: 0 }];
  return undefined;
};

describe('招待の確認', () => {
  it('グループに入っていない利用者は、DSQL に触る前に 403', async () => {
    const { call, log } = setup(base);
    for (const claims of [{ sub: 'x', email: 'x@example.com' }, { sub: 'x', 'cognito:groups': '[other]' }, undefined]) {
      const res = await call('GET', '/me', claims);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe('not_invited');
    }
    expect((await call('GET', `/threads/${THREAD}`, { sub: 'x' })).status).toBe(403);
    expect(log).toHaveLength(0);
  });

  it('配列のクレームでも通る', async () => {
    const { call } = setup(base);
    const res = await call('GET', '/me', { ...owner, 'cognito:groups': ['members'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sub: 'owner', groups: ['members'], usage: { dailyLimit: 10, threadLimit: 20 } });
  });
});

describe('スレッドへのアクセス', () => {
  it('共有されていない利用者には、すべて 404', async () => {
    const { call, deps } = setup(base);
    const calls: [string, string, unknown?][] = [
      ['GET', `/threads/${THREAD}`],
      ['DELETE', `/threads/${THREAD}`],
      ['POST', `/threads/${THREAD}/files`, { name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 1 }],
      ['POST', `/threads/${THREAD}/files/${THREAD}/complete`],
      ['GET', `/threads/${THREAD}/files/${THREAD}/url`],
      ['POST', `/threads/${THREAD}/runs`, { instruction: 'x' }],
      ['POST', `/threads/${THREAD}/members`, { sub: 'friend' }],
      ['DELETE', `/threads/${THREAD}/members/friend`],
    ];
    for (const [method, path, body] of calls) {
      const res = await call(method, path, stranger, body);
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
    expect(deps.deleteThread).not.toHaveBeenCalled();
    expect(deps.aws.enqueueRun).not.toHaveBeenCalled();
  });

  it('ない ID と、UUID でない ID も 404', async () => {
    const { call } = setup(base);
    expect((await call('GET', '/threads/22222222-2222-4222-8222-222222222222', owner)).status).toBe(404);
    expect((await call('GET', '/threads/abc', owner)).status).toBe(404);
  });

  it('メンバーは見られるが、削除と共有の追加はできない', async () => {
    const { call, deps } = setup(base);
    const res = await call('GET', `/threads/${THREAD}`, member);
    expect(res.status).toBe(200);
    expect((await res.json()).thread.role).toBe('member');
    expect((await call('DELETE', `/threads/${THREAD}`, member)).status).toBe(403);
    expect((await call('POST', `/threads/${THREAD}/members`, member, { sub: 'owner' })).status).toBe(403);
    expect(deps.deleteThread).not.toHaveBeenCalled();
  });

  it('所有者は削除できる', async () => {
    const { call, deps } = setup(base);
    expect((await call('DELETE', `/threads/${THREAD}`, owner)).status).toBe(204);
    expect(deps.deleteThread).toHaveBeenCalledWith(THREAD);
  });

  it('メンバーは自分だけを外せる', async () => {
    const { call, log } = setup(base);
    expect((await call('DELETE', `/threads/${THREAD}/members/other`, member)).status).toBe(403);
    expect((await call('DELETE', `/threads/${THREAD}/members/friend`, member)).status).toBe(204);
    expect(log.at(-1)?.sql).toContain('DELETE FROM app.thread_members');
  });
});

describe('指示の受け付け', () => {
  it('受け付けて、キューに入れる', async () => {
    const { call, deps, log } = setup((sql, params) => {
      if (sql.startsWith('INSERT INTO app.runs')) {
        return [{ id: params[0], sender_sub: params[2], sender_name: params[3], instruction: params[4], status: 'queued', created_at: params[5] }];
      }
      return base(sql, params);
    });
    const res = await call('POST', `/threads/${THREAD}/runs`, member, { instruction: ' 確認して ' });
    expect(res.status).toBe(202);
    const { run } = await res.json();
    expect(run).toMatchObject({ senderSub: 'friend', instruction: '確認して', status: 'queued', result: null });
    expect(deps.aws.enqueueRun).toHaveBeenCalledWith(run.id, THREAD);
    // 利用量は、送った本人で数える
    const usage = log.find((l) => l.sql.startsWith('INSERT INTO app.usage_runs'));
    expect(usage?.params.slice(0, 2)).toEqual([run.id, 'friend']);
  });

  it('1日の上限に達していたら 429。キューには入れない', async () => {
    const { call, deps, log } = setup((sql, params) => {
      if (sql.includes('FROM app.usage_runs WHERE user_sub')) return [{ n: 10 }];
      return base(sql, params);
    });
    const res = await call('POST', `/threads/${THREAD}/runs`, owner, { instruction: 'x' });
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe('limit_daily_runs');
    expect(deps.aws.enqueueRun).not.toHaveBeenCalled();
    expect(log.some((l) => l.sql.startsWith('INSERT'))).toBe(false);
    // 日本時間の今日の 0:00 から数える
    const daily = log.find((l) => l.sql.includes('FROM app.usage_runs WHERE user_sub'));
    expect((daily?.params[1] as Date).toISOString()).toBe('2026-12-05T15:00:00.000Z');
  });

  it('月とスレッドの上限', async () => {
    const monthly = setup((sql, params) =>
      sql.includes('FROM app.usage_runs WHERE created_at') ? [{ n: 300 }] : base(sql, params));
    expect((await (await monthly.call('POST', `/threads/${THREAD}/runs`, owner, { instruction: 'x' })).json()).error).toBe('limit_monthly_runs');
    const thread = setup((sql, params) => (sql.includes('FROM app.runs WHERE thread_id') ? [{ n: 10 }] : base(sql, params)));
    expect((await (await thread.call('POST', `/threads/${THREAD}/runs`, owner, { instruction: 'x' })).json()).error).toBe('limit_thread_runs');
  });

  it('空の指示と、長すぎる指示は 400', async () => {
    const { call } = setup(base);
    expect((await call('POST', `/threads/${THREAD}/runs`, owner, { instruction: '  ' })).status).toBe(400);
    expect((await call('POST', `/threads/${THREAD}/runs`, owner, { instruction: 'a'.repeat(4001) })).status).toBe(400);
    expect((await call('POST', `/threads/${THREAD}/runs`, owner)).status).toBe(400);
  });
});

describe('スレッドとファイルの上限', () => {
  it('スレッドは 20 個まで', async () => {
    const { call } = setup((sql) => (sql.includes('count(*)') ? [{ n: 20 }] : undefined));
    const res = await call('POST', '/threads', owner, { title: 'a' });
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe('limit_threads');
  });

  it('ファイルは 5 個まで。種類と大きさも確かめる', async () => {
    const { call } = setup((sql, params) =>
      sql.includes('count(*)') && sql.includes('app.files') ? [{ n: 5 }] : base(sql, params));
    const post = (body: unknown) => call('POST', `/threads/${THREAD}/files`, owner, body);
    expect((await (await post({ name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10 })).json()).error).toBe('limit_files');
    expect((await post({ name: 'a.txt', contentType: 'text/plain', sizeBytes: 10 })).status).toBe(400);
    expect((await post({ name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10485761 })).status).toBe(400);
    expect((await post({ name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 0 })).status).toBe(400);
  });

  it('期限の切れた pending の行を消し、そのキーのオブジェクトも消す', async () => {
    const { call, deps, log } = setup((sql, params) => {
      if (sql.startsWith('DELETE FROM app.files')) return [{ s3_key: `threads/${THREAD}/old` }];
      if (sql.startsWith('INSERT INTO app.files')) {
        return [{ id: params[0], name: params[2], content_type: params[3], size_bytes: String(params[4]), status: 'pending', uploaded_by: params[6], created_at: params[7] }];
      }
      return base(sql, params);
    });
    const res = await call('POST', `/threads/${THREAD}/files`, owner, { name: 'a.png', contentType: 'image/png', sizeBytes: 10 });
    expect(res.status).toBe(200);
    const { file, upload } = await res.json();
    expect(file).toMatchObject({ name: 'a.png', contentType: 'image/png', sizeBytes: 10, status: 'pending' });
    expect(upload.fields.key).toBe(`threads/${THREAD}/${file.id}`);
    expect(deps.aws.deleteObject).toHaveBeenCalledWith(`threads/${THREAD}/old`);
    // 10 分より前の pending が対象
    const expired = log.find((l) => l.sql.startsWith('DELETE FROM app.files'));
    expect((expired?.params[1] as Date).toISOString()).toBe('2026-12-06T02:50:00.000Z');
    // 一覧でも、同じ時刻より前の pending を返さない
    await call('GET', `/threads/${THREAD}`, owner);
    const list = log.find((l) => l.sql.includes("status = 'ready' OR created_at >="));
    expect((list?.params[1] as Date).toISOString()).toBe('2026-12-06T02:50:00.000Z');
  });
});

describe('共有', () => {
  it('同じグループの利用者だけを追加できる', async () => {
    const { call, log } = setup(base);
    expect((await call('POST', `/threads/${THREAD}/members`, owner, { sub: 'outsider' })).status).toBe(400);
    // 自分は追加できない
    expect((await call('POST', `/threads/${THREAD}/members`, owner, { sub: 'owner' })).status).toBe(400);
    expect((await call('POST', `/threads/${THREAD}/members`, owner, { sub: 'friend' })).status).toBe(200);
    const insert = log.find((l) => l.sql.startsWith('INSERT INTO app.thread_members'));
    expect(insert?.params.slice(0, 4)).toEqual([THREAD, 'friend', 'f@example.com', 'Friend']);
  });

  it('一覧から自分を除く', async () => {
    const { call } = setup(base);
    const res = await call('GET', '/users', owner);
    expect(await res.json()).toEqual({ users: [{ sub: 'friend', email: 'f@example.com', name: 'Friend' }] });
  });
});

describe('署名付きの POST(AWS は呼ばない。手元で署名するだけ)', () => {
  it('fields に key と Content-Type が入り、条件で大きさと種類を固定する', async () => {
    const s3 = new S3Client({
      region: 'ap-northeast-1',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
    });
    const key = `threads/${THREAD}/file`;
    const { url, fields } = await createAws(config, s3).presignUpload(key, 'image/png');
    expect(url).toContain('bucket');
    expect(fields.key).toBe(key);
    expect(fields['Content-Type']).toBe('image/png');
    expect(fields.Policy).toBeTruthy();
    expect(fields['X-Amz-Signature']).toBeTruthy();
    const policy = JSON.parse(Buffer.from(fields.Policy!, 'base64').toString());
    expect(policy.conditions).toContainEqual(['content-length-range', 1, 10485760]);
    expect(policy.conditions).toContainEqual(['eq', '$Content-Type', 'image/png']);
    expect(policy.conditions).toContainEqual({ key });
    const seconds = (Date.parse(policy.expiration) - Date.now()) / 1000;
    expect(seconds).toBeGreaterThan(290);
    expect(seconds).toBeLessThanOrEqual(300);
  });
});
