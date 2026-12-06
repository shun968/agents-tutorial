import { createSign, generateKeyPairSync } from 'node:crypto';
import { handle } from 'hono/aws-lambda';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type Deps } from '../src/app';
import { loadConfig } from '../src/config';
import type { Db } from '../src/db';
import { createTokenVerifier, ssmClientIdLoader } from '../src/token';

// 手元で作った鍵で署名し、その公開鍵を JWKS として検証器に渡す。ネットワークは使わない
const POOL = 'ap-northeast-1_TestPool1';
const CLIENT = 'client-123';
const ISSUER = `https://cognito-idp.ap-northeast-1.amazonaws.com/${POOL}`;
const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...key.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] };

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const nowSec = () => Math.floor(Date.now() / 1000);

function sign(claims: Record<string, unknown>, privateKey = key.privateKey): string {
  const head = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
  return `${head}.${createSign('RSA-SHA256').update(head).sign(privateKey).toString('base64url')}`;
}

const idToken = (over: Record<string, unknown> = {}) =>
  sign({
    sub: 'owner',
    email: 'o@example.com',
    name: 'Owner',
    'cognito:groups': ['members'],
    iss: ISSUER,
    aud: CLIENT,
    token_use: 'id',
    iat: nowSec() - 10,
    exp: nowSec() + 3600,
    ...over,
  });

const env = {
  ALLOWED_GROUPS: 'members',
  USER_POOL_ID: POOL,
  USER_POOL_CLIENT_ID_PARAM: '/file-checker/client-id',
  DSQL_ENDPOINT: 'x.dsql.ap-northeast-1.on.aws',
  DSQL_DB_ROLE: 'api',
  FILES_BUCKET: 'b',
  QUEUE_URL: 'https://q',
  MEMORY_ID: 'm',
  AWS_REGION: 'ap-northeast-1',
  LIMIT_DAILY_RUNS_PER_USER: '10',
  LIMIT_MONTHLY_RUNS_TOTAL: '300',
  LIMIT_RUNS_PER_THREAD: '10',
  LIMIT_THREADS_PER_USER: '20',
  LIMIT_FILES_PER_THREAD: '5',
  LIMIT_FILE_MAX_BYTES: '10485760',
};

function setup(options: { userPoolId?: string; loadClientId?: () => Promise<string> } = {}) {
  const log: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    log.push({ sql, params });
    const rows = sql.startsWith('INSERT INTO app.threads')
      ? [{ id: params[0], owner_sub: params[1], owner_name: params[2], title: params[3], created_at: params[4], last_run_at: null }]
      : sql.startsWith('UPDATE') ? [{}] : [{ n: 0 }];
    return { rows, rowCount: rows.length };
  };
  const db: Db = { query, tx: (fn) => fn({ query }) };
  const loadClientId = vi.fn(options.loadClientId ?? (async () => CLIENT));
  const deps: Deps = {
    db,
    aws: {} as Deps['aws'],
    config: loadConfig(env),
    verifyToken: createTokenVerifier({ userPoolId: options.userPoolId ?? POOL, loadClientId, jwks }),
    deleteThread: async () => {},
  };
  const app = createApp(deps);
  const me = (token?: string) => app.request('/api/me', { headers: token === undefined ? {} : { 'x-id-token': token } });
  return { app, me, log, loadClientId };
}

afterEach(() => vi.restoreAllMocks());
const quiet = () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  return vi.spyOn(console, 'error').mockImplementation(() => {});
};

describe('ID トークンの検証', () => {
  it('正しい ID トークンは通る。クレームは、検証したトークンから読む', async () => {
    const { me } = setup();
    const res = await me(idToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sub: 'owner', email: 'o@example.com', name: 'Owner', groups: ['members'] });
  });

  it('グループに入っていなければ 403(検証は通っている)', async () => {
    const { me } = setup();
    const res = await me(idToken({ 'cognito:groups': undefined }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('not_invited');
  });

  it('通らないトークンは、どれも同じ 401。DSQL には触らず、トークンを記録しない', async () => {
    const errors = quiet();
    const warns = vi.mocked(console.warn);
    const { me, log } = setup();
    const cases: Record<string, string | undefined> = {
      'ヘッダーがない': undefined,
      '空': '',
      '形が違う': 'not-a-jwt',
      'Bearer が付いている': `Bearer ${idToken()}`,
      'アクセストークン': sign({ sub: 'owner', iss: ISSUER, client_id: CLIENT, token_use: 'access', scope: 'openid', iat: nowSec(), exp: nowSec() + 3600 }),
      'token_use がない': idToken({ token_use: undefined }),
      '対象(aud)が違う': idToken({ aud: 'another-client' }),
      '期限切れ': idToken({ iat: nowSec() - 7200, exp: nowSec() - 3600 }),
      '発行元が違う': idToken({ iss: 'https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_Other' }),
      '別の鍵で署名': sign({ sub: 'owner', iss: ISSUER, aud: CLIENT, token_use: 'id', 'cognito:groups': ['members'], iat: nowSec(), exp: nowSec() + 3600 }, other.privateKey),
      '署名のあとに書き換え': (() => {
        const [h, , sig] = idToken().split('.');
        return `${h}.${b64({ sub: 'admin', iss: ISSUER, aud: CLIENT, token_use: 'id', 'cognito:groups': ['members'], exp: nowSec() + 3600 })}.${sig}`;
      })(),
      '署名なし(alg none)': `${b64({ alg: 'none', kid: 'k1' })}.${b64({ sub: 'owner', iss: ISSUER, aud: CLIENT, token_use: 'id', exp: nowSec() + 3600 })}.`,
    };
    for (const [name, token] of Object.entries(cases)) {
      const res = await me(token);
      expect([name, res.status]).toEqual([name, 401]);
      expect(await res.json()).toEqual({ error: 'unauthorized', message: '認証が必要です。' });
    }
    expect(log).toHaveLength(0);
    const logged = JSON.stringify([...warns.mock.calls, ...errors.mock.calls]);
    for (const token of Object.values(cases)) {
      if (token && token.length > 20) expect(logged).not.toContain(token);
    }
  });

  it('クライアント ID は、取れたら使い回す', async () => {
    const { me, loadClientId } = setup();
    expect((await me(idToken())).status).toBe(200);
    expect((await me(idToken())).status).toBe(200);
    expect(loadClientId).toHaveBeenCalledTimes(1);
  });

  it('クライアント ID が取れない間は 401。失敗は覚えず、次の呼び出しで取り直す', async () => {
    const errors = quiet();
    let available = false;
    const { me, loadClientId, log } = setup({
      loadClientId: async () => {
        if (!available) throw new Error('ssm down');
        return CLIENT;
      },
    });
    expect((await me(idToken())).status).toBe(401);
    expect((await me(idToken())).status).toBe(401);
    expect(loadClientId).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalled();
    expect(log).toHaveLength(0);
    available = true;
    expect((await me(idToken())).status).toBe(200);
    expect((await me(idToken())).status).toBe(200);
    expect(loadClientId).toHaveBeenCalledTimes(3);
  });

  it('環境変数がなければ、すべての呼び出しが 401', async () => {
    const errors = quiet();
    // USER_POOL_ID がない
    const noPool = createTokenVerifier({ userPoolId: '', loadClientId: async () => CLIENT, jwks });
    await expect(noPool(idToken())).rejects.toThrow();
    // USER_POOL_CLIENT_ID_PARAM がない
    const send = vi.fn();
    const noParam = setup({ loadClientId: ssmClientIdLoader({ send }, undefined) });
    expect((await noParam.me(idToken())).status).toBe(401);
    expect(send).not.toHaveBeenCalled();
    // パラメーターの値が空
    const empty = setup({ loadClientId: ssmClientIdLoader({ send: async () => ({ Parameter: { Value: ' ' } }) }, '/p') });
    expect((await empty.me(idToken())).status).toBe(401);
    expect(errors).toHaveBeenCalled();
    // 環境変数がなくても、設定の読み込みは失敗しない(起動は止めない)
    expect(loadConfig({ ...env, USER_POOL_ID: undefined, USER_POOL_CLIENT_ID_PARAM: undefined })).toMatchObject({ userPoolId: '', userPoolClientIdParam: '' });
  });

  it('Parameter Store から、名前を指定して読む', async () => {
    const send = vi.fn(async (_cmd: any) => ({ Parameter: { Value: `${CLIENT}\n` } }));
    expect(await ssmClientIdLoader({ send }, '/file-checker/client-id')()).toBe(CLIENT);
    const cmd = send.mock.calls[0]![0];
    expect(cmd.constructor.name).toBe('GetParameterCommand');
    expect(cmd.input).toEqual({ Name: '/file-checker/client-id' });
  });
});

describe('Lambda の関数 URL のイベント', () => {
  // ペイロード形式 2.0。requestContext.authorizer はない。経路には /api が付く
  const event = (method: string, rawPath: string, headers: Record<string, string>, body?: string, isBase64Encoded = false) => ({
    version: '2.0',
    routeKey: '$default',
    rawPath,
    rawQueryString: '',
    headers: { host: 'abc.lambda-url.ap-northeast-1.on.aws', ...headers },
    requestContext: {
      accountId: 'anonymous',
      domainName: 'abc.lambda-url.ap-northeast-1.on.aws',
      http: { method, path: rawPath, protocol: 'HTTP/1.1', sourceIp: '192.0.2.1', userAgent: 'test' },
      requestId: 'r1',
      routeKey: '$default',
      stage: '$default',
    },
    body,
    isBase64Encoded,
  });

  it('GET /api/me を受ける', async () => {
    const handler = handle(setup().app);
    const res = await handler(event('GET', '/api/me', { 'x-id-token': idToken() }) as any, {} as any);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ sub: 'owner' });
    expect((await handler(event('GET', '/api/me', {}) as any, {} as any)).statusCode).toBe(401);
    expect((await handler(event('GET', '/me', { 'x-id-token': idToken() }) as any, {} as any)).statusCode).toBe(404);
  });

  it('base64 の本文と、そのままの本文の POST を受ける', async () => {
    for (const base64 of [true, false]) {
      const { app, log } = setup();
      const json = JSON.stringify({ title: 'スレッド' });
      const body = base64 ? Buffer.from(json).toString('base64') : json;
      const res = await handle(app)(
        event('POST', '/api/threads', { 'x-id-token': idToken(), 'content-type': 'application/json' }, body, base64) as any,
        {} as any,
      );
      expect([base64, res.statusCode]).toEqual([base64, 200]);
      expect(JSON.parse(res.body).thread).toMatchObject({ title: 'スレッド', ownerSub: 'owner', role: 'owner' });
      expect(log.find((l) => l.sql.startsWith('INSERT INTO app.threads'))?.params[3]).toBe('スレッド');
    }
  });
});
