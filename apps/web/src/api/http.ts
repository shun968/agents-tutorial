// 本物の API を呼ぶ。API は、画面と同じオリジンの /api にある(CloudFront の後ろの Lambda)。
// ID トークンは X-Id-Token で送る。Authorization は、CloudFront が自分の署名に置き換えるので使わない。

import type { AppConfig } from '../config';
import { ApiError, AuthRequiredError, errorFromBody, messageFor, toNetworkError } from './errors';
import type { Api, FileItem, Me, Member, Run, Thread, ThreadDetail, Upload } from './types';

export type HttpDeps = {
  // force = true で、期限に関係なくトークンを取り直す
  getToken: (force?: boolean) => Promise<string>;
  onNotInvited: () => void;
  onSignedOut: () => void;
  fetch?: typeof fetch;
};

// 応答が返らない呼び出しを、この時間で打ち切る(止まった読み直しが、次の読み直しをふさがないように)
export const API_TIMEOUT_MS = 20_000;
// ファイルの送信は時間がかかるので、署名の期限(5 分)に合わせる
const UPLOAD_TIMEOUT_MS = 300_000;

const EMPTY = new Uint8Array(0);

// 本文の SHA-256 を、小文字の 16 進で返す。
// CloudFront の後ろの Lambda(関数 URL)は、本文のハッシュが付いていない書き込みを受け付けない
export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createHttpApi(config: Pick<AppConfig, 'apiUrl'>, deps: HttpDeps): Api {
  const doFetch = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  type Prepared = { method: string; path: string; bytes: Uint8Array<ArrayBuffer> | null; hash: string | null };

  // 本文を一度だけ文字列にし、そのバイト列を、ハッシュの計算と送信の両方に使う
  async function prepare(method: string, path: string, body: unknown): Promise<Prepared> {
    const bytes = body === undefined ? null : new TextEncoder().encode(JSON.stringify(body));
    const hash = method === 'GET' || method === 'HEAD' ? null : await sha256Hex(bytes ?? EMPTY);
    return { method, path, bytes, hash };
  }

  async function send(p: Prepared, force: boolean): Promise<Response> {
    const token = await deps.getToken(force);
    const headers: Record<string, string> = { 'X-Id-Token': token };
    if (p.bytes) headers['Content-Type'] = 'application/json';
    if (p.hash) headers['x-amz-content-sha256'] = p.hash;
    try {
      return await doFetch(`${config.apiUrl}${p.path}`, {
        method: p.method,
        headers,
        body: p.bytes ?? undefined,
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (e) {
      throw toNetworkError(e);
    }
  }

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const prepared = await prepare(method, path, body);
    let res: Response;
    try {
      res = await send(prepared, false);
      // 401 は、トークンを取り直して一度だけやり直す
      if (res.status === 401) res = await send(prepared, true);
    } catch (e) {
      if (e instanceof AuthRequiredError) deps.onSignedOut();
      throw e;
    }
    if (res.status === 401) {
      deps.onSignedOut();
      throw new AuthRequiredError();
    }
    if (res.status === 204) return undefined as T;
    const data: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const err = errorFromBody(res.status, data);
      if (err.code === 'not_invited') deps.onNotInvited();
      throw err;
    }
    // 成功なのに本文を読めないのは、通信の失敗ではなく、応答の不備として扱う
    if (typeof data !== 'object' || data === null) {
      throw new ApiError(res.status, 'bad_response', 'サーバーの応答を読めませんでした。少し待ってからお試しください。');
    }
    return data as T;
  }

  const t = (id: string) => `/threads/${encodeURIComponent(id)}`;

  return {
    getMe: () => request<Me>('GET', '/me'),
    listThreads: async () => (await request<{ threads: Thread[] }>('GET', '/threads')).threads,
    createThread: async (title) => (await request<{ thread: Thread }>('POST', '/threads', { title })).thread,
    getThread: (id) => request<ThreadDetail>('GET', t(id)),
    deleteThread: (id) => request<void>('DELETE', t(id)),
    createFile: (threadId, file) => request<{ file: FileItem; upload: Upload }>('POST', `${t(threadId)}/files`, file),
    uploadToStorage: (upload, file) => postToStorage(upload, file, doFetch),
    completeFile: async (threadId, fileId) =>
      (await request<{ file: FileItem }>('POST', `${t(threadId)}/files/${encodeURIComponent(fileId)}/complete`)).file,
    getFileUrl: async (threadId, fileId) =>
      (await request<{ url: string }>('GET', `${t(threadId)}/files/${encodeURIComponent(fileId)}/url`)).url,
    createRun: async (threadId, instruction) =>
      (await request<{ run: Run }>('POST', `${t(threadId)}/runs`, { instruction })).run,
    listUsers: async () => (await request<{ users: Member[] }>('GET', '/users')).users,
    addMember: async (threadId, sub) =>
      (await request<{ members: Member[] }>('POST', `${t(threadId)}/members`, { sub })).members,
    removeMember: (threadId, sub) => request<void>('DELETE', `${t(threadId)}/members/${encodeURIComponent(sub)}`),
  };
}

// S3 の署名付き POST。fields を先に、ファイルを最後の項目 file として送る
export function buildUploadForm(upload: Upload, file: Blob): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(upload.fields)) form.append(k, v);
  form.append('file', file);
  return form;
}

async function postToStorage(upload: Upload, file: File, doFetch: typeof fetch): Promise<void> {
  // S3 には、トークンもハッシュも付けない(署名付き POST の条件にない項目は送らない)。Content-Type はブラウザーが multipart の境界つきで付ける
  let res: Response;
  try {
    res = await doFetch(upload.url, { method: 'POST', body: buildUploadForm(upload, file), signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
  } catch (e) {
    throw toNetworkError(e);
  }
  if (!res.ok) {
    throw new ApiError(res.status, 'upload_failed', messageFor(res.status, 'upload_failed', 'ファイルを送れませんでした。もう一度お試しください。'));
  }
}
