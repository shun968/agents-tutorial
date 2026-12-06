import { describe, expect, it, vi } from 'vitest';
import { ApiError, AuthRequiredError, describeError, errorFromBody, messageFor, NetworkError, toNetworkError } from './errors';
import { parseConfig } from '../config';
import { buildUploadForm, createHttpApi, sha256Hex } from './http';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// sha256('')
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// ヘッダーの名前を小文字にそろえて返す(HTTP では、大文字と小文字を区別しない)
function headersOf(call: { init: RequestInit }): Record<string, string> {
  return Object.fromEntries(Object.entries((call.init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
}

function setup(responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return responses.shift() ?? json(500, {});
  });
  const deps = {
    getToken: vi.fn(async (force?: boolean) => (force ? 'fresh' : 'tok')),
    onNotInvited: vi.fn(),
    onSignedOut: vi.fn(),
    fetch: fetchMock as unknown as typeof fetch,
  };
  return { api: createHttpApi({ apiUrl: '/api' }, deps), deps, calls };
}

describe('エラーの文', () => {
  it('決まったコードは、決まった日本語の文になる', () => {
    expect(messageFor(403, 'not_invited', 'x')).toContain('招待');
    expect(messageFor(429, 'limit_daily_runs')).toContain('1日');
    expect(messageFor(429, 'limit_monthly_runs')).toContain('今月');
    expect(messageFor(429, 'limit_thread_runs')).toContain('新しいスレッド');
    expect(messageFor(429, 'limit_threads')).toContain('スレッドの数');
    expect(messageFor(429, 'limit_files')).toContain('ファイルの数');
    expect(messageFor(429, 'limit_user_monthly_cost', 'server text')).toBe('今月、あなたが使える費用の上限に達しました。来月になると再開します。');
    expect(messageFor(429, 'limit_monthly_cost', 'server text')).toBe('今月の費用の上限に達したため、新しい指示を受け付けていません。来月になると再開します。');
  });

  it('404 は、あるかどうかを明かさない文にする', () => {
    expect(messageFor(404, 'not_found', 'thread xyz missing')).toBe('見つかりません。削除されたか、見る権限がありません。');
  });

  it('知らないコードは、サーバーの文を使い、なければ状態ごとの文にする', () => {
    expect(errorFromBody(400, { error: 'invalid_title', message: '名前は 100 文字までです。' }).message).toBe('名前は 100 文字までです。');
    expect(errorFromBody(400, { error: 'invalid_title' }).message).toContain('入力');
    // API Gateway 自身の応答({"message":"..."} だけ)は、英語なので使わない
    expect(errorFromBody(429, { message: 'Too Many Requests' }).message).toContain('少し待って');
    expect(errorFromBody(503, null).message).toContain('サーバー');
  });

  it('fetch の失敗と時間切れだけを、通信の失敗にする', () => {
    expect(toNetworkError(new TypeError('Failed to fetch'))).toBeInstanceOf(NetworkError);
    expect(describeError(toNetworkError(new DOMException('t', 'TimeoutError')))).toContain('応答がありません');
    const other = new RangeError('x');
    expect(toNetworkError(other)).toBe(other);
    expect(describeError(new NetworkError())).toContain('通信');
    expect(describeError(new ApiError(429, 'limit_files', 'm'))).toBe('m');
  });

  it('画面の側の TypeError は、通信の失敗と言わない', () => {
    const msg = describeError(new TypeError("Cannot read properties of undefined (reading 'map')"));
    expect(msg).not.toContain('通信');
    expect(msg).not.toContain('Cannot read');
  });
});

describe('API の呼び出し', () => {
  it('ID トークンを X-Id-Token で送り、Authorization は付けない', async () => {
    const { api, calls } = setup([json(200, { threads: [] })]);
    expect(await api.listThreads()).toEqual([]);
    expect(calls[0]!.url).toBe('/api/threads');
    // GET には、本文のハッシュを付けない
    expect(headersOf(calls[0]!)).toEqual({ 'x-id-token': 'tok' });
  });

  it('SHA-256 は、小文字の 16 進で、既知の値と一致する', async () => {
    expect(await sha256Hex(new Uint8Array(0))).toBe(EMPTY_SHA256);
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('本文のある呼び出しは、送るバイト列そのもののハッシュを付ける', async () => {
    const { api, calls } = setup([json(200, { thread: { id: 't1' } })]);
    await api.createThread('abc');
    const sent = calls[0]!.init.body as Uint8Array<ArrayBuffer>;
    expect(new TextDecoder().decode(sent)).toBe('{"title":"abc"}');
    const h = headersOf(calls[0]!);
    // sha256('{"title":"abc"}')。sha256sum で別に計算した値
    expect(h['x-amz-content-sha256']).toBe('44a61ee0ea8969821223161125416c3879b25e9454cd2633a7bb25451b7c34a7');
    expect(h['x-amz-content-sha256']).toBe(await sha256Hex(sent));
    expect(h['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(h['content-type']).toBe('application/json');
    expect(h['x-id-token']).toBe('tok');
    expect(h.authorization).toBeUndefined();
  });

  it('日本語の本文は、UTF-8 のバイト列でハッシュを計算する', async () => {
    const { api, calls } = setup([json(202, { run: { id: 'r1' } })]);
    await api.createRun('t1', 'やって');
    // sha256sum で別に計算した値(UTF-8)
    expect(headersOf(calls[0]!)['x-amz-content-sha256']).toBe('268bb69d8670959e01b81dafb255cb3578d7de85deb7b936d4bf9e462605d18e');
  });

  it('本文のない書き込み(DELETE、完了の通知)は、空の文字列のハッシュを付ける', async () => {
    const { api, calls } = setup([new Response(null, { status: 204 }), json(200, { file: { id: 'f1' } }), new Response(null, { status: 204 })]);
    await api.deleteThread('t1');
    await api.completeFile('t1', 'f1');
    await api.removeMember('t1', 'u1');
    expect(calls.map((c) => c.init.method)).toEqual(['DELETE', 'POST', 'DELETE']);
    for (const c of calls) {
      expect(c.init.body).toBeUndefined();
      expect(headersOf(c)).toEqual({ 'x-id-token': 'tok', 'x-amz-content-sha256': EMPTY_SHA256 });
    }
  });

  it('どの呼び出しにも、Authorization を付けない', async () => {
    const { api, calls } = setup([
      json(200, { sub: 's' }), json(200, { users: [] }), json(200, { url: 'u' }), json(200, { members: [] }),
      json(200, { file: {}, upload: {} }),
    ]);
    await api.getMe();
    await api.listUsers();
    await api.getFileUrl('t1', 'f1');
    await api.addMember('t1', 'u1');
    await api.createFile('t1', { name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 1 });
    expect(calls).toHaveLength(5);
    for (const c of calls) {
      expect(c.url.startsWith('/api/')).toBe(true);
      expect(headersOf(c).authorization).toBeUndefined();
      expect(headersOf(c)['x-id-token']).toBe('tok');
    }
  });

  it('config.json の apiUrl は、相対パス("/api")でよく、末尾の / を取る', () => {
    const base = { region: 'r', cognitoDomain: 'https://a.example/', userPoolId: 'p', clientId: 'c', redirectUri: 'https://w/callback', logoutUri: 'https://w' };
    expect(parseConfig({ ...base, apiUrl: '/api' }).apiUrl).toBe('/api');
    expect(parseConfig({ ...base, apiUrl: '/api/' }).apiUrl).toBe('/api');
    expect(() => parseConfig({ ...base, apiUrl: '' })).toThrow();
    expect(() => parseConfig(base)).toThrow();
  });

  it('本文は JSON で送り、202 の応答を読む', async () => {
    const { api, calls } = setup([json(202, { run: { id: 'r1' } })]);
    expect((await api.createRun('t 1', 'やって')).id).toBe('r1');
    expect(calls[0]!.url).toBe('/api/threads/t%201/runs');
    expect(calls[0]!.init.method).toBe('POST');
    expect(new TextDecoder().decode(calls[0]!.init.body as Uint8Array<ArrayBuffer>)).toBe('{"instruction":"やって"}');
  });

  it('204 は、本文なしで成功にする', async () => {
    const { api } = setup([new Response(null, { status: 204 })]);
    await expect(api.deleteThread('t1')).resolves.toBeUndefined();
  });

  it('not_invited は、通知してからエラーにする', async () => {
    const { api, deps } = setup([json(403, { error: 'not_invited', message: 'x' })]);
    await expect(api.getMe()).rejects.toMatchObject({ status: 403, code: 'not_invited' });
    expect(deps.onNotInvited).toHaveBeenCalledOnce();
  });

  it('上限のエラーは、コードつきの ApiError になる', async () => {
    const { api } = setup([json(429, { error: 'limit_thread_runs', message: 'x' })]);
    const err = await api.createRun('t1', 'a').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toContain('新しいスレッド');
  });

  it('401 は、トークンを取り直して一度だけやり直す', async () => {
    const { api, deps, calls } = setup([json(401, { message: 'Unauthorized' }), json(200, { users: [] })]);
    expect(await api.listUsers()).toEqual([]);
    expect(deps.getToken).toHaveBeenLastCalledWith(true);
    expect(headersOf(calls[1]!)['x-id-token']).toBe('fresh');
    expect(deps.onSignedOut).not.toHaveBeenCalled();
  });

  it('やり直しても 401 なら、ログアウトの扱いにする', async () => {
    const { api, deps } = setup([json(401, {}), json(401, {})]);
    await expect(api.getMe()).rejects.toBeInstanceOf(AuthRequiredError);
    expect(deps.onSignedOut).toHaveBeenCalledOnce();
  });

  it('つながらないときは NetworkError、時間切れも NetworkError にする', async () => {
    const down = setup([]);
    down.deps.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    const api1 = createHttpApi({ apiUrl: '/api' }, down.deps);
    await expect(api1.getMe()).rejects.toBeInstanceOf(NetworkError);

    // 呼び出しに、打ち切りのための signal を渡している
    const { api, calls } = setup([json(200, { threads: [] })]);
    await api.listThreads();
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);

    const hung = setup([]);
    hung.deps.fetch = vi.fn(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    }) as unknown as typeof fetch;
    const api2 = createHttpApi({ apiUrl: '/api' }, hung.deps);
    await expect(api2.getThread('t1')).rejects.toMatchObject({ name: 'NetworkError', message: expect.stringContaining('応答がありません') });
  });

  it('成功なのに本文を読めない応答は、通信の失敗ではなく、応答の不備にする', async () => {
    const { api } = setup([new Response('<html>oops</html>', { status: 200 })]);
    const err = await api.getMe().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('bad_response');
  });

  it('S3 への送信は、fields のあと、最後に file を置き、ヘッダーを何も足さない', async () => {
    const form = buildUploadForm({ url: 'https://s3.example', fields: { key: 'threads/t/f', 'Content-Type': 'image/png', Policy: 'p' } }, new Blob(['x']));
    expect([...form.keys()]).toEqual(['key', 'Content-Type', 'Policy', 'file']);

    const { api, calls } = setup([new Response(null, { status: 204 })]);
    await api.uploadToStorage({ url: 'https://s3.example/', fields: { key: 'k' } }, new File(['x'], 'a.png', { type: 'image/png' }));
    expect(calls[0]!.url).toBe('https://s3.example/');
    expect(calls[0]!.init.headers).toBeUndefined();

    const failed = setup([new Response('<Error/>', { status: 403 })]);
    await expect(failed.api.uploadToStorage({ url: 'https://s3.example/', fields: {} }, new File(['x'], 'a.png'))).rejects.toMatchObject({ code: 'upload_failed' });
  });
});
