import { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { createApp, type Deps } from '../src/app';
import { createAws, type Aws } from '../src/aws';
import type { Config } from '../src/config';
import { loadCostConfig } from '../src/cost';
import type { Db, QueryResult } from '../src/db';

const THREAD = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-06T03:00:00Z');

const config: Config = {
  allowedGroups: ['members'],
  userPoolId: 'pool',
  userPoolClientIdParam: '/file-checker/client-id',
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
  cost: loadCostConfig({
    LIMIT_MONTHLY_COST_USD: '7',
    PRICE_INPUT_PER_MTOK_USD: '0.11',
    PRICE_OUTPUT_PER_MTOK_USD: '0.55',
    COST_PER_RUN_OVERHEAD_USD: '0.005',
    COST_RESERVE_PER_RUN_USD: '0.05',
    LIMIT_USER_COST_SHARE: '0.5',
  }),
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
  // 本物と同じく、競合(40001)なら最初からやり直す
  const db: Db = {
    query,
    tx: async (fn) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn({ query });
        } catch (err) {
          if ((err as { code?: string }).code !== '40001' || attempt >= 2) throw err;
        }
      }
    },
  };
  return { db, log };
}

function fakeAws(): Aws {
  return {
    presignUpload: vi.fn(async (key: string, contentType: string) => ({
      url: 'https://s3.example/',
      fields: { key, 'Content-Type': contentType },
    })),
    presignDownload: vi.fn(async () => 'https://s3.example/get'),
    objectInfo: vi.fn(async (key: string) => (key.startsWith('uploads/') ? { size: 123, etag: '"staged"' } : { size: 123, etag: '"final"' })),
    copyObject: vi.fn(async () => {}),
    deleteObject: vi.fn(async () => {}),
    enqueueRun: vi.fn(async () => {}),
    listGroupUsers: vi.fn(async () => [
      { sub: 'owner', email: 'o@example.com', name: 'Owner' },
      { sub: 'friend', email: 'f@example.com', name: 'Friend' },
    ]),
  };
}

// 検証の代わり。トークンは、クレームの JSON を符号化しただけのもの(本物の検証は token.test.ts)
const fakeToken = (claims: unknown) => Buffer.from(JSON.stringify(claims)).toString('base64url');
const fakeVerify = vi.fn(async (token: string) => {
  const claims = JSON.parse(Buffer.from(token, 'base64url').toString());
  if (claims.invalid) throw new Error('invalid token');
  return claims as Record<string, unknown>;
});

function setup(handler: Handler, cfg: Config = config) {
  const { db, log } = fakeDb(handler);
  const deps: Deps = { db, aws: fakeAws(), config: cfg, verifyToken: fakeVerify, deleteThread: vi.fn(async () => {}), now: () => NOW };
  const app = createApp(deps);
  // 経路は /api の下。トークンは X-Id-Token ヘッダーで渡す(claims が undefined なら、付けない)
  const call = (method: string, path: string, claims: unknown, body?: unknown) =>
    app.request(`/api${path}`, {
      method,
      headers: {
        ...(claims === undefined ? {} : { 'x-id-token': fakeToken(claims) }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { deps, log, call };
}

const owner = { token_use: 'id', sub: 'owner', email: 'o@example.com', name: 'Owner', 'cognito:groups': '[members]' };
const member = { token_use: 'id', sub: 'friend', email: 'f@example.com', name: 'Friend', 'cognito:groups': '[members]' };
const stranger = { token_use: 'id', sub: 'stranger', email: 's@example.com', name: 'S', 'cognito:groups': '[members]' };

const threadRow = { id: THREAD, owner_sub: 'owner', owner_name: 'Owner', title: 't', created_at: NOW, last_run_at: null };

// スレッドは owner のもので、friend に共有されている
const base: Handler = (sql, params) => {
  if (sql.includes('FROM app.threads t') && sql.includes('is_member')) {
    return params[0] === THREAD ? [{ ...threadRow, is_member: params[1] === 'friend' }] : [];
  }
  if (sql.startsWith('UPDATE app.threads')) return [{}];
  if (sql.startsWith('UPDATE app.locks')) return [{}];
  if (sql.includes('count(*)')) return [{ n: 0 }];
  return undefined;
};

describe('招待の確認', () => {
  it('グループに入っていない利用者は、DSQL に触る前に 403', async () => {
    const { call, log } = setup(base);
    for (const claims of [{ sub: 'x', email: 'x@example.com' }, { sub: 'x', 'cognito:groups': '[other]' }]) {
      const res = await call('GET', '/me', { token_use: 'id', ...claims });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe('not_invited');
    }
    expect((await call('GET', `/threads/${THREAD}`, { token_use: 'id', sub: 'x' })).status).toBe(403);
    expect(log).toHaveLength(0);
  });

  it('トークンがない、検証を通らない呼び出しは、DSQL に触る前に 401。理由は返さない', async () => {
    const { call, log } = setup(base);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const claims of [undefined, { ...owner, invalid: true }]) {
      for (const [method, path] of [['GET', '/me'], ['GET', `/threads/${THREAD}`], ['POST', '/threads'], ['GET', '/nothing']]) {
        const res = await call(method!, path!, claims, method === 'POST' ? { title: 'a' } : undefined);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: 'unauthorized', message: '認証が必要です。' });
      }
    }
    expect(log).toHaveLength(0);
  });

  it('Authorization ヘッダーは見ない(CloudFront が上書きする)', async () => {
    const { deps } = setup(base);
    const app = createApp(deps);
    const res = await app.request('/api/me', { headers: { authorization: `Bearer ${fakeToken(owner)}` } });
    expect(res.status).toBe(401);
  });

  it('/api の外の経路と、知らない経路は 404 の JSON', async () => {
    const { deps, call } = setup(base);
    const outside = await createApp(deps).request('/me', { headers: { 'x-id-token': fakeToken(owner) } });
    expect(outside.status).toBe(404);
    expect((await outside.json()).error).toBe('not_found');
    const unknown = await call('GET', '/nothing', owner);
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error).toBe('not_found');
  });

  it('配列のクレームでも通る', async () => {
    const { call } = setup(base);
    const res = await call('GET', '/me', { ...owner, 'cognito:groups': ['members'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sub: 'owner', groups: ['members'], usage: { dailyLimit: 10, threadLimit: 20 } });
  });
});

describe('Cache-Control', () => {
  it('すべての応答に no-store を付ける(成功、204、エラー、401、403、404、429、500、/api の外)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { call, deps } = setup((sql, params) => {
      if (sql.includes('count(*)') && sql.includes('app.threads')) return [{ n: 20 }];
      if (sql.includes('app.thread_members') && sql.startsWith('SELECT user_sub')) throw new Error('db down');
      return base(sql, params);
    });
    const responses: [number, Response][] = [
      [200, await call('GET', '/users', owner)],
      [204, await call('DELETE', `/threads/${THREAD}`, owner)],
      [400, await call('POST', '/threads', owner, { title: '' })],
      [401, await call('GET', '/me', undefined)],
      [403, await call('GET', '/me', { sub: 'x' })],
      [404, await call('GET', `/threads/${THREAD}`, stranger)],
      [404, await call('GET', '/nothing', owner)],
      [404, await createApp(deps).request('/outside')],
      [429, await call('POST', '/threads', owner, { title: 'a' })],
      [500, await call('GET', `/threads/${THREAD}`, owner)],
    ];
    for (const [status, res] of responses) {
      expect([status, res.status, res.headers.get('cache-control')]).toEqual([status, status, 'no-store']);
    }
    vi.restoreAllMocks();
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
      sql.includes('AS recorded') ? [{ runs: '300', recorded: '300', input_tokens: '0', output_tokens: '0' }] : base(sql, params));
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
      if (sql.startsWith('DELETE FROM app.files')) return [{ id: 'old', s3_key: `threads/${THREAD}/old` }];
      if (sql.startsWith('INSERT INTO app.files')) {
        return [{ id: params[0], name: params[2], content_type: params[3], size_bytes: String(params[4]), status: 'pending', uploaded_by: params[6], created_at: params[7] }];
      }
      return base(sql, params);
    });
    const res = await call('POST', `/threads/${THREAD}/files`, owner, { name: 'a.png', contentType: 'image/png', sizeBytes: 10 });
    expect(res.status).toBe(200);
    const { file, upload } = await res.json();
    expect(file).toMatchObject({ name: 'a.png', contentType: 'image/png', sizeBytes: 10, status: 'pending' });
    // 署名付きの POST は、uploads/ の下だけに書ける。エージェントが読む threads/ には書けない
    expect(upload.fields.key).toBe(`uploads/${THREAD}/${file.id}`);
    const insert = log.find((l) => l.sql.startsWith('INSERT INTO app.files'));
    expect(insert?.params[5]).toBe(`threads/${THREAD}/${file.id}`);
    expect(deps.aws.deleteObject).toHaveBeenCalledWith(`uploads/${THREAD}/old`);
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

describe('月の費用の上限', () => {
  interface UsageRow { user_sub: string; created_at: Date; input_tokens: number | null; output_tokens: number | null }
  // DB の集計と同じ計算を、行の一覧に対して行う
  const withUsage = (rows: UsageRow[]): Handler => (sql, params) => {
    if (sql.includes('AS recorded')) {
      const mine = sql.includes('AND user_sub = $2');
      const month = rows.filter((r) => r.created_at >= (params[0] as Date) && (!mine || r.user_sub === params[1]));
      const rec = month.filter((r) => r.input_tokens !== null && r.output_tokens !== null);
      return [{
        runs: String(month.length),
        recorded: String(rec.length),
        input_tokens: String(rec.reduce((a, r) => a + r.input_tokens!, 0)),
        output_tokens: String(rec.reduce((a, r) => a + r.output_tokens!, 0)),
      }];
    }
    if (sql.startsWith('INSERT INTO app.runs')) return [{ id: params[0], status: 'queued', created_at: NOW }];
    return base(sql, params);
  };
  // 記録のない行(1 件 0.05 ドル)。既定では、ほかの利用者の分
  const unrecorded = (n: number, user_sub = 'other', at = NOW): UsageRow[] =>
    Array.from({ length: n }, () => ({ user_sub, created_at: at, input_tokens: null, output_tokens: null }));
  const post = (s: ReturnType<typeof setup>) => s.call('POST', `/threads/${THREAD}/runs`, owner, { instruction: 'x' });
  const me = async (s: ReturnType<typeof setup>) => (await (await s.call('GET', '/me', owner)).json()).usage;
  // 月と1日の件数の上限に、先に掛からないようにする
  const roomy: Config = { ...config, limits: { ...config.limits, monthlyRunsTotal: 100000, dailyRunsPerUser: 100000 } };

  it('この指示の見込みを足して、ちょうど上限なら受け付ける(記録のない 139 件 x 0.05 + 0.05 = 7.00)', async () => {
    const s = setup(withUsage(unrecorded(139)), roomy);
    expect((await post(s)).status).toBe(202);
    expect((await me(s)).monthlyCostStopped).toBe(false);
  });

  it('上限を超えるなら 429。実行も利用量も足さず、キューにも入れない', async () => {
    const s = setup(withUsage(unrecorded(140)), roomy);
    const res = await post(s);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'limit_monthly_cost',
      message: '今月の費用の上限に達したため、新しい指示を受け付けていません。来月になると再開します。',
    });
    expect(s.log.some((l) => l.sql.startsWith('INSERT'))).toBe(false);
    expect(s.deps.aws.enqueueRun).not.toHaveBeenCalled();
  });

  it('/me の知らせは、指示の受け付けと同じ判定(断られるときに、ちょうど true)', async () => {
    for (const n of [0, 138, 139, 140, 141]) {
      const s = setup(withUsage(unrecorded(n)), roomy);
      const refused = (await post(s)).status === 429;
      expect([n, (await me(s)).monthlyCostStopped]).toEqual([n, refused]);
    }
  });

  it('記録のある実行は、トークン数で数える', async () => {
    // 1 件で、入力 6,000 万トークン = 6.60 ドル + 0.005。見込みを足して 6.655 ドル
    const under = setup(withUsage([{ user_sub: 'other', created_at: NOW, input_tokens: 60_000_000, output_tokens: 0 }]), roomy);
    expect((await post(under)).status).toBe(202);
    // 入力 6,400 万トークン = 7.04 ドル
    const over = setup(withUsage([{ user_sub: 'other', created_at: NOW, input_tokens: 64_000_000, output_tokens: 0 }]), roomy);
    expect((await (await post(over)).json()).error).toBe('limit_monthly_cost');
  });

  it('日本時間で先月の分は数えない。月が変わると再開する', async () => {
    // NOW は日本時間の 12/6。日本時間の 11/30 23:59 までは先月、12/1 0:00 からは今月
    const lastMonth = setup(withUsage(unrecorded(500, 'owner', new Date('2026-11-30T14:59:59Z'))), roomy);
    expect((await post(lastMonth)).status).toBe(202);
    const thisMonth = setup(withUsage(unrecorded(500, 'other', new Date('2026-11-30T15:00:00Z'))), roomy);
    expect((await post(thisMonth)).status).toBe(429);
    const aggregates = lastMonth.log.filter((l) => l.sql.includes('AS recorded'));
    expect(aggregates).toHaveLength(2);
    expect(aggregates.map((l) => (l.params[0] as Date).toISOString())).toEqual(['2026-11-30T15:00:00.000Z', '2026-11-30T15:00:00.000Z']);
  });

  it('月のロックの行に書き込んだあとで、見積もる', async () => {
    const s = setup(withUsage([]), roomy);
    await post(s);
    const lock = s.log.findIndex((l) => l.sql.startsWith('UPDATE app.locks') && String(l.params[0]).startsWith('month:'));
    const aggregate = s.log.findIndex((l) => l.sql.includes('AS recorded'));
    expect(lock).toBeGreaterThan(-1);
    expect(aggregate).toBeGreaterThan(lock);
  });

  describe('1人が使える分(全体の上限 7 ドル × 0.5 = 3.50 ドル)', () => {
    it('本人の分が、ちょうど上限なら受け付ける(69 件 x 0.05 + 0.05 = 3.50)', async () => {
      const s = setup(withUsage(unrecorded(69, 'owner')), roomy);
      expect((await post(s)).status).toBe(202);
      expect(await me(s)).toMatchObject({ monthlyCostStopped: false, userCostStopped: false });
    });

    it('超えるなら 429 limit_user_monthly_cost。全体は止まっていない', async () => {
      const s = setup(withUsage(unrecorded(70, 'owner')), roomy);
      const res = await post(s);
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({
        error: 'limit_user_monthly_cost',
        message: '今月、あなたが使える費用の上限に達しました。来月になると再開します。',
      });
      expect(s.log.some((l) => l.sql.startsWith('INSERT'))).toBe(false);
      expect(s.deps.aws.enqueueRun).not.toHaveBeenCalled();
      expect(await me(s)).toMatchObject({ monthlyCostStopped: false, userCostStopped: true });
    });

    it('ほかの人の分は、本人の分に数えない', async () => {
      // ほかの人が 100 件(5.00 ドル)、本人は 0 件
      const s = setup(withUsage(unrecorded(100, 'other')), roomy);
      expect((await post(s)).status).toBe(202);
      expect(await me(s)).toMatchObject({ monthlyCostStopped: false, userCostStopped: false });
      const mine = s.log.filter((l) => l.sql.includes('AND user_sub = $2') && l.sql.includes('AS recorded'));
      expect(mine.every((l) => l.params[1] === 'owner')).toBe(true);
    });

    it('両方を超えるときは、全体の上限を先に返す', async () => {
      const s = setup(withUsage([...unrecorded(70, 'owner'), ...unrecorded(70, 'other')]), roomy);
      expect((await (await post(s)).json()).error).toBe('limit_monthly_cost');
      expect(await me(s)).toMatchObject({ monthlyCostStopped: true, userCostStopped: true });
    });

    it('本人の分も、日本時間の月で区切る', async () => {
      const s = setup(withUsage(unrecorded(500, 'owner', new Date('2026-11-30T14:59:59Z'))), roomy);
      expect((await me(s)).userCostStopped).toBe(false);
    });
  });

  it('環境変数が正しくなければ、新しい指示を断る。見ることはできる', async () => {
    const s = setup(withUsage([]), { ...roomy, cost: null });
    expect((await (await post(s)).json()).error).toBe('limit_monthly_cost');
    expect((await s.call('GET', `/threads/${THREAD}`, owner)).status).toBe(200);
    expect(await me(s)).toMatchObject({ monthlyCostStopped: true, userCostStopped: true });
  });

  it('/me は、止まっているかどうかだけを返す(金額は返さない)', async () => {
    const s = setup(withUsage(unrecorded(10)), roomy);
    expect(await me(s)).toEqual({ runsToday: 0, dailyLimit: 100000, threads: 0, threadLimit: 20, monthlyCostStopped: false, userCostStopped: false });
  });
});

describe('並行する呼び出しで上限を超えないための書き込み', () => {
  const sqls = (log: { sql: string; params: unknown[] }[]) =>
    log.map((l) => (l.sql.includes('app.locks') ? `${l.sql.split(' ').slice(0, 2).join(' ')} ${l.params[0]}` : l.sql.trim().split(/\s+/).slice(0, 4).join(' ')));

  it('指示: 数える前に、スレッド、本人、今月の行に書き込む', async () => {
    const { call, log } = setup((sql, params) => (sql.startsWith('INSERT INTO app.runs') ? [{ id: params[0], status: 'queued', created_at: NOW }] : base(sql, params)));
    expect((await call('POST', `/threads/${THREAD}/runs`, owner, { instruction: 'x' })).status).toBe(202);
    const order = sqls(log);
    const firstCount = order.findIndex((s) => s.startsWith('SELECT count(*)'));
    expect(order.slice(1, firstCount)).toEqual([
      'UPDATE app.threads SET version',
      'UPDATE app.locks user:owner',
      // 2026-12-06 03:00 UTC は、日本時間の 12 月
      'UPDATE app.locks month:2026-12',
    ]);
    expect(log[1]!.sql).toContain('version = version + 1, last_run_at = $2');
  });

  it('スレッドの作成: 数える前に、本人の行に書き込む', async () => {
    const { call, log } = setup((sql, params) => (sql.startsWith('INSERT INTO app.threads') ? [{ id: params[0], owner_sub: 'owner', owner_name: 'Owner', title: 'a', created_at: NOW, last_run_at: null }] : base(sql, params)));
    expect((await call('POST', '/threads', owner, { title: 'a' })).status).toBe(200);
    expect(sqls(log).slice(0, 2)).toEqual(['UPDATE app.locks user:owner', 'SELECT count(*)::int AS n']);
  });

  it('ファイルと共有の追加: スレッドの行に実際に書き込む(FOR UPDATE には頼らない)', async () => {
    const { call, log } = setup(base);
    await call('POST', `/threads/${THREAD}/files`, owner, { name: 'a.png', contentType: 'image/png', sizeBytes: 10 });
    await call('POST', `/threads/${THREAD}/members`, owner, { sub: 'friend' });
    expect(log.filter((l) => l.sql.startsWith('UPDATE app.threads SET version = version + 1 WHERE'))).toHaveLength(2);
    expect(log.some((l) => l.sql.includes('FOR UPDATE'))).toBe(false);
  });

  it('ロックの行がなければ作る。並行して作られていたら(23505)、競合としてやり直す', async () => {
    let inserts = 0;
    const { call, log } = setup((sql, params) => {
      if (sql.startsWith('UPDATE app.locks')) return [];
      if (sql.startsWith('INSERT INTO app.locks') && ++inserts === 1) {
        throw Object.assign(new Error('duplicate key'), { code: '23505', severity: 'ERROR' });
      }
      if (sql.startsWith('INSERT INTO app.threads')) return [{ id: params[0], owner_sub: 'owner', owner_name: 'Owner', title: 'a', created_at: NOW, last_run_at: null }];
      return base(sql, params);
    });
    expect((await call('POST', '/threads', owner, { title: 'a' })).status).toBe(200);
    const lockInserts = log.filter((l) => l.sql.startsWith('INSERT INTO app.locks'));
    expect(lockInserts.map((l) => l.params)).toEqual([['user:owner'], ['user:owner']]);
    expect(log.filter((l) => l.sql.startsWith('INSERT INTO app.threads'))).toHaveLength(1);
  });
});

describe('止まったままの実行', () => {
  it('スレッドを開いたときに、失敗として閉じる', async () => {
    let closed = false;
    const { call, log } = setup((sql, params) => {
      if (sql.startsWith('SELECT * FROM app.runs')) {
        return [{ id: 'r1', status: closed ? 'failed' : 'running', error: closed ? 'e' : null, created_at: new Date(NOW.getTime() - 3_600_000), started_at: new Date(NOW.getTime() - 11 * 60_000) }];
      }
      if (sql.startsWith('UPDATE app.runs')) {
        closed = true;
        return [{}];
      }
      return base(sql, params);
    });
    const res = await call('GET', `/threads/${THREAD}`, member);
    expect((await res.json()).runs[0]).toMatchObject({ status: 'failed', error: 'e' });
    const updates = log.filter((l) => l.sql.startsWith('UPDATE app.runs'));
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.every((l) => l.params[3] === THREAD)).toBe(true);
  });

  it('動いている実行には、書き込まない', async () => {
    const { call, log } = setup((sql, params) => {
      if (sql.startsWith('SELECT * FROM app.runs')) {
        return [
          { id: 'r1', status: 'running', created_at: NOW, started_at: new Date(NOW.getTime() - 60_000) },
          { id: 'r2', status: 'queued', created_at: new Date(NOW.getTime() - 60 * 60_000), started_at: null },
        ];
      }
      return base(sql, params);
    });
    expect((await call('GET', `/threads/${THREAD}`, owner)).status).toBe(200);
    expect(log.some((l) => l.sql.startsWith('UPDATE'))).toBe(false);
  });
});

describe('アップロードの完了', () => {
  const FILE = '33333333-3333-4333-8333-333333333333';
  const STAGING = `uploads/${THREAD}/${FILE}`;
  const FINAL = `threads/${THREAD}/${FILE}`;
  const pending = { id: FILE, s3_key: FINAL, status: 'pending', size_bytes: '1', created_at: NOW };
  const ready = { ...pending, status: 'ready', size_bytes: '123' };

  it('uploads/ から threads/ へコピーし、コピー先の大きさと ETag を控え、uploads/ の方を消す', async () => {
    const { call, log, deps } = setup((sql, params) => {
      if (sql.startsWith('SELECT * FROM app.files WHERE id')) return [pending];
      if (sql.startsWith('UPDATE app.files')) return [ready];
      return base(sql, params);
    });
    const res = await call('POST', `/threads/${THREAD}/files/${FILE}/complete`, member);
    expect((await res.json()).file).toMatchObject({ status: 'ready', sizeBytes: 123 });
    // コピー元の ETag を条件にして、確かめたものだけをコピーする
    expect(deps.aws.copyObject).toHaveBeenCalledWith(STAGING, FINAL, '"staged"');
    const update = log.find((l) => l.sql.startsWith('UPDATE app.files'));
    expect(update?.sql).toContain("AND status = 'pending'");
    expect(update?.params).toEqual([FILE, THREAD, 123, '"final"']);
    expect(deps.aws.deleteObject).toHaveBeenCalledWith(STAGING);
  });

  it('並行する完了に先を越されたら、いまの行を返す', async () => {
    let selects = 0;
    const { call } = setup((sql, params) => {
      if (sql.startsWith('SELECT * FROM app.files WHERE id')) return [++selects === 1 ? pending : ready];
      if (sql.startsWith('UPDATE app.files')) return [];
      return base(sql, params);
    });
    const res = await call('POST', `/threads/${THREAD}/files/${FILE}/complete`, member);
    expect(res.status).toBe(200);
    expect((await res.json()).file).toMatchObject({ status: 'ready', sizeBytes: 123 });
  });

  it('ready になったあとは、コピーし直さない(置き換えが届かない)', async () => {
    const { call, deps } = setup((sql, params) =>
      sql.startsWith('SELECT * FROM app.files WHERE id') ? [ready] : base(sql, params));
    expect((await call('POST', `/threads/${THREAD}/files/${FILE}/complete`, member)).status).toBe(200);
    expect(deps.aws.copyObject).not.toHaveBeenCalled();
    expect(deps.aws.objectInfo).not.toHaveBeenCalled();
  });

  it('アップロードされていなければ 409', async () => {
    const { call, deps } = setup((sql, params) =>
      sql.startsWith('SELECT * FROM app.files WHERE id') ? [pending] : base(sql, params));
    deps.aws.objectInfo = vi.fn(async () => null);
    const res = await call('POST', `/threads/${THREAD}/files/${FILE}/complete`, member);
    expect(res.status).toBe(409);
    expect(deps.aws.copyObject).not.toHaveBeenCalled();
  });

  it('表示用の URL は、threads/ の方を指す', async () => {
    const { call, deps } = setup((sql, params) =>
      sql.startsWith('SELECT * FROM app.files WHERE id') ? [{ ...ready, name: 'a.pdf' }] : base(sql, params));
    expect((await call('GET', `/threads/${THREAD}/files/${FILE}/url`, member)).status).toBe(200);
    expect(deps.aws.presignDownload).toHaveBeenCalledWith(FINAL, 'a.pdf');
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
