// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, AuthRequiredError, NetworkError } from '../api/errors';
import type { AppConfig } from '../config';
import { clearSession, completeLogin, getIdToken, hasSession } from './auth';

const config: AppConfig = {
  region: 'r',
  apiUrl: 'https://api.example',
  cognitoDomain: 'https://auth.example',
  userPoolId: 'p',
  clientId: 'cid',
  redirectUri: 'http://localhost:5173/callback',
  logoutUri: 'http://localhost:5173',
};
const TOKENS_KEY = 'file-checker.tokens';
const PKCE_KEY = 'file-checker.pkce';

const expired = () => sessionStorage.setItem(TOKENS_KEY, JSON.stringify({ idToken: 'old', refreshToken: 'rt', expiresAt: Date.now() - 1 }));
const stored = () => JSON.parse(sessionStorage.getItem(TOKENS_KEY) ?? 'null') as { idToken: string; refreshToken: string } | null;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('トークンの更新', () => {
  it('期限内なら、そのまま返す(更新しない)', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    sessionStorage.setItem(TOKENS_KEY, JSON.stringify({ idToken: 'cur', refreshToken: 'rt', expiresAt: Date.now() + 600_000 }));
    expect(await getIdToken(config)).toBe('cur');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('期限が近ければ更新し、同時の呼び出しは 1 回にまとめる', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => json(200, { id_token: 'new', expires_in: 3600 }));
    vi.stubGlobal('fetch', fetchMock);
    expired();
    expect(await Promise.all([getIdToken(config), getIdToken(config)])).toEqual(['new', 'new']);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://auth.example/oauth2/token');
    expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({ client_id: 'cid', grant_type: 'refresh_token', refresh_token: 'rt' });
    expect(stored()).toMatchObject({ idToken: 'new', refreshToken: 'rt' });
  });

  it('400(invalid_grant)なら、ログイン状態を捨てる', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(400, { error: 'invalid_grant' })));
    expired();
    await expect(getIdToken(config)).rejects.toBeInstanceOf(AuthRequiredError);
    expect(hasSession()).toBe(false);
  });

  it('5xx や 429 では、ログイン状態を残し、あとで試せるエラーにする', async () => {
    for (const status of [500, 503, 429]) {
      vi.stubGlobal('fetch', vi.fn(async () => json(status, {})));
      expired();
      const err = await getIdToken(config).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe('token_refresh_failed');
      expect(stored()?.refreshToken).toBe('rt');
    }
  });

  it('通信の失敗でも、ログイン状態を残す', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expired();
    await expect(getIdToken(config)).rejects.toBeInstanceOf(NetworkError);
    expect(hasSession()).toBe(true);
  });

  it('更新の途中でログアウトしたら、トークンを保存し直さない', async () => {
    let respond!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => (respond = r))));
    expired();
    const pending = getIdToken(config);
    await vi.waitFor(() => expect(respond).toBeTypeOf('function'));
    clearSession();
    respond(json(200, { id_token: 'new', expires_in: 3600 }));
    await expect(pending).rejects.toBeInstanceOf(AuthRequiredError);
    expect(sessionStorage.getItem(TOKENS_KEY)).toBeNull();
  });
});

describe('/callback', () => {
  it('state が一致すれば、verifier を付けてコードを換え、戻り先を返す', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => json(200, { id_token: 'id', refresh_token: 'rt', expires_in: 3600 }));
    vi.stubGlobal('fetch', fetchMock);
    sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier: 'ver', state: 'st', returnTo: '/threads/abc' }));
    expect(await completeLogin(config, '?code=c1&state=st')).toBe('/threads/abc');
    expect(Object.fromEntries(fetchMock.mock.calls[0]![1].body as URLSearchParams)).toEqual({
      client_id: 'cid', grant_type: 'authorization_code', code: 'c1', redirect_uri: config.redirectUri, code_verifier: 'ver',
    });
    expect(stored()).toMatchObject({ idToken: 'id', refreshToken: 'rt' });
    expect(sessionStorage.getItem(PKCE_KEY)).toBeNull();
  });

  it('state が一致しなければ、コードを換えない', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier: 'ver', state: 'st', returnTo: '/' }));
    await expect(completeLogin(config, '?code=c1&state=other')).rejects.toThrow();
    await expect(completeLogin(config, '?code=c1&state=st')).rejects.toThrow(); // 一度使った値は使えない
    expect(fetchMock).not.toHaveBeenCalled();
    expect(hasSession()).toBe(false);
  });
});
