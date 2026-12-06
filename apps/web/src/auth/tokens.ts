// トークンの期限の計算。ここは保存先に触れない(テストしやすくするため)。

import { AppError } from '../api/errors';

export type Tokens = {
  idToken: string;
  refreshToken: string | null;
  // ID トークンが切れる時刻(ミリ秒)
  expiresAt: number;
};

// 期限のこれだけ前から、更新の対象にする
export const REFRESH_MARGIN_MS = 60_000;

// JWT の中身を読む。署名は検証しない(検証は API の Lambda が行う)
export function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const part = jwt.split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ID トークンの exp を優先し、読めなければ expires_in から計算する
export function computeExpiresAt(idToken: string, expiresInSec: unknown, now: number): number {
  const exp = decodeJwtPayload(idToken)?.exp;
  if (typeof exp === 'number' && Number.isFinite(exp)) return exp * 1000;
  if (typeof expiresInSec === 'number' && Number.isFinite(expiresInSec)) return now + expiresInSec * 1000;
  return now;
}

export function needsRefresh(expiresAt: number, now: number, marginMs = REFRESH_MARGIN_MS): boolean {
  return expiresAt - now <= marginMs;
}

// トークンのエンドポイントの応答を、保存する形に直す。
// 更新のときは refresh_token が返らないので、前のものを引き継ぐ
export function tokensFromResponse(body: unknown, now: number, previousRefreshToken: string | null = null): Tokens {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof b.id_token !== 'string' || b.id_token === '') throw new AppError('ID トークンを受け取れませんでした。');
  return {
    idToken: b.id_token,
    refreshToken: typeof b.refresh_token === 'string' && b.refresh_token !== '' ? b.refresh_token : previousRefreshToken,
    expiresAt: computeExpiresAt(b.id_token, b.expires_in, now),
  };
}

export function parseStoredTokens(raw: string | null): Tokens | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Tokens> | null;
    if (!v || typeof v.idToken !== 'string' || typeof v.expiresAt !== 'number') return null;
    return { idToken: v.idToken, refreshToken: typeof v.refreshToken === 'string' ? v.refreshToken : null, expiresAt: v.expiresAt };
  } catch {
    return null;
  }
}
