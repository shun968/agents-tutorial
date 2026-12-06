// Cognito のマネージドログインに対する、認可コード + PKCE のログイン。
// トークンは sessionStorage に置く(タブを閉じると消える)。

import { ApiError, AppError, AuthRequiredError, toNetworkError } from '../api/errors';
import type { AppConfig } from '../config';
import { MOCK } from '../env';
import { buildAuthorizeUrl, codeChallenge, randomString, safeReturnTo } from './pkce';
import { needsRefresh, parseStoredTokens, tokensFromResponse, type Tokens } from './tokens';

const TOKENS_KEY = 'file-checker.tokens';
const PKCE_KEY = 'file-checker.pkce';

type Pending = { verifier: string; state: string; returnTo: string };

function loadTokens(): Tokens | null {
  return parseStoredTokens(sessionStorage.getItem(TOKENS_KEY));
}

function saveTokens(t: Tokens): void {
  sessionStorage.setItem(TOKENS_KEY, JSON.stringify(t));
}

// ログアウトなどで保存を消すたびに進める。途中だった更新が、消したあとに保存し直さないようにする
let generation = 0;

export function clearSession(): void {
  generation += 1;
  sessionStorage.removeItem(TOKENS_KEY);
  sessionStorage.removeItem(PKCE_KEY);
}

export function hasSession(): boolean {
  return loadTokens() !== null;
}

// ログインを始める。本物は Cognito へ移動するので戻らない。
// 偽物(mock)はその場でログイン済みにして true を返す
export async function startLogin(config: AppConfig, returnTo: string): Promise<boolean> {
  if (MOCK) {
    saveTokens({ idToken: 'mock-token', refreshToken: null, expiresAt: Date.now() + 3_600_000 });
    return true;
  }
  const verifier = randomString();
  const state = randomString();
  const pending: Pending = { verifier, state, returnTo: safeReturnTo(returnTo) };
  sessionStorage.setItem(PKCE_KEY, JSON.stringify(pending));
  const url = buildAuthorizeUrl({
    cognitoDomain: config.cognitoDomain,
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    challenge: await codeChallenge(verifier),
    state,
  });
  window.location.assign(url);
  return false;
}

const TOKEN_TIMEOUT_MS = 20_000;

class TokenEndpointError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`token endpoint: ${status}`);
    this.status = status;
  }
}

async function postToken(config: AppConfig, params: Record<string, string>): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${config.cognitoDomain}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: config.clientId, ...params }),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (e) {
    throw toNetworkError(e);
  }
  if (!res.ok) throw new TokenEndpointError(res.status);
  return res.json();
}

// /callback で、認可コードをトークンに換える。戻り先のパスを返す
export async function completeLogin(config: AppConfig, search: string): Promise<string> {
  const q = new URLSearchParams(search);
  const raw = sessionStorage.getItem(PKCE_KEY);
  // 一度しか使わない
  sessionStorage.removeItem(PKCE_KEY);

  const error = q.get('error');
  if (error) throw new AppError(`ログインできませんでした(${q.get('error_description') ?? error})。`);

  let pending: Pending | null = null;
  try {
    pending = raw ? (JSON.parse(raw) as Pending) : null;
  } catch {
    pending = null;
  }
  const code = q.get('code');
  const state = q.get('state');
  // state が一致しない応答は、自分が始めたログインではないので受け取らない
  if (!pending || !code || !state || state !== pending.state) {
    throw new AppError('ログインの途中で問題が起きました。もう一度ログインしてください。');
  }

  let body: unknown;
  try {
    body = await postToken(config, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.redirectUri,
      code_verifier: pending.verifier,
    });
  } catch {
    throw new AppError('ログインを完了できませんでした。もう一度ログインしてください。');
  }
  saveTokens(tokensFromResponse(body, Date.now()));
  return safeReturnTo(pending.returnTo);
}

// 同時に複数の更新を走らせない
let refreshing: Promise<Tokens> | null = null;

async function refresh(config: AppConfig, current: Tokens): Promise<Tokens> {
  if (!current.refreshToken) throw new AuthRequiredError();
  const startedAt = generation;
  let body: unknown;
  try {
    body = await postToken(config, { grant_type: 'refresh_token', refresh_token: current.refreshToken });
  } catch (e) {
    // 更新の途中でログアウトしていたら、何も保存せず、ログインが必要な扱いにする
    if (generation !== startedAt) throw new AuthRequiredError();
    // 400(invalid_grant など)は、リフレッシュトークンがもう使えない。ログインし直す
    if (e instanceof TokenEndpointError && e.status === 400) {
      clearSession();
      throw new AuthRequiredError();
    }
    // 5xx や 429 は、一時的な失敗。ログイン状態を残し、あとで試せるようにする
    if (e instanceof TokenEndpointError) {
      throw new ApiError(e.status, 'token_refresh_failed', 'ログインの更新に失敗しました。少し待ってからお試しください。');
    }
    // 通信の失敗(NetworkError)も、ログイン状態を残す
    throw e;
  }
  if (generation !== startedAt) throw new AuthRequiredError();
  let next: Tokens;
  try {
    next = tokensFromResponse(body, Date.now(), current.refreshToken);
  } catch {
    throw new ApiError(502, 'token_refresh_failed', 'ログインの更新に失敗しました。少し待ってからお試しください。');
  }
  saveTokens(next);
  return next;
}

// API に付ける ID トークンを返す。期限が近ければ、先に更新する
export async function getIdToken(config: AppConfig, force = false): Promise<string> {
  const current = loadTokens();
  if (!current) throw new AuthRequiredError();
  if (MOCK) return current.idToken;
  if (!force && !needsRefresh(current.expiresAt, Date.now())) return current.idToken;
  refreshing ??= refresh(config, current).finally(() => {
    refreshing = null;
  });
  return (await refreshing).idToken;
}

// ログアウト。本物は Cognito のログアウトへ移動する(Cognito 側のセッションも消す)。
// 別のページへ移動を始めたら true を返す。その場合、呼び出し側は画面を触らない
export function logout(config: AppConfig): boolean {
  clearSession();
  if (MOCK) return false;
  const q = new URLSearchParams({ client_id: config.clientId, logout_uri: config.logoutUri });
  window.location.assign(`${config.cognitoDomain}/logout?${q.toString()}`);
  return true;
}
