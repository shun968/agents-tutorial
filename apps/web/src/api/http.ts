// 本物の API を呼ぶ。ID トークンを Bearer で付ける。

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

export function createHttpApi(config: Pick<AppConfig, 'apiUrl'>, deps: HttpDeps): Api {
  const doFetch = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  async function send(method: string, path: string, body: unknown, force: boolean): Promise<Response> {
    const token = await deps.getToken(force);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      return await doFetch(`${config.apiUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (e) {
      throw toNetworkError(e);
    }
  }

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await send(method, path, body, false);
      // 401 は、トークンを取り直して一度だけやり直す
      if (res.status === 401) res = await send(method, path, body, true);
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
  // S3 には Authorization を付けない。Content-Type はブラウザーが multipart の境界つきで付ける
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
