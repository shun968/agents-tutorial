import { describe, expect, it } from 'vitest';
import { base64UrlEncode } from './pkce';
import { computeExpiresAt, decodeJwtPayload, needsRefresh, parseStoredTokens, REFRESH_MARGIN_MS, tokensFromResponse } from './tokens';

function jwt(payload: object): string {
  const enc = (o: object) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(o)));
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
}

describe('トークンの期限', () => {
  it('JWT の中身を読める(日本語も)', () => {
    expect(decodeJwtPayload(jwt({ sub: 'a', name: '山田' }))).toEqual({ sub: 'a', name: '山田' });
    expect(decodeJwtPayload('not-a-jwt')).toBeNull();
    expect(decodeJwtPayload('a.%%%.c')).toBeNull();
  });

  it('exp を優先し、なければ expires_in を使う', () => {
    expect(computeExpiresAt(jwt({ exp: 2000 }), 3600, 1_000)).toBe(2_000_000);
    expect(computeExpiresAt('broken', 3600, 1_000)).toBe(3_601_000);
    expect(computeExpiresAt('broken', undefined, 1_000)).toBe(1_000);
  });

  it('期限の 60 秒前から、更新の対象になる', () => {
    const exp = 10_000_000;
    expect(needsRefresh(exp, exp - REFRESH_MARGIN_MS - 1)).toBe(false);
    expect(needsRefresh(exp, exp - REFRESH_MARGIN_MS)).toBe(true);
    expect(needsRefresh(exp, exp + 1)).toBe(true);
  });

  it('更新の応答に refresh_token がなければ、前のものを引き継ぐ', () => {
    const id = jwt({ exp: 5000 });
    expect(tokensFromResponse({ id_token: id, expires_in: 3600 }, 0, 'old')).toEqual({ idToken: id, refreshToken: 'old', expiresAt: 5_000_000 });
    expect(tokensFromResponse({ id_token: id, refresh_token: 'new' }, 0, 'old').refreshToken).toBe('new');
    expect(() => tokensFromResponse({ access_token: 'x' }, 0)).toThrow();
  });

  it('保存した値が壊れていたら、ログインしていない扱いにする', () => {
    expect(parseStoredTokens(null)).toBeNull();
    expect(parseStoredTokens('{')).toBeNull();
    expect(parseStoredTokens('{"idToken":1}')).toBeNull();
    expect(parseStoredTokens('{"idToken":"a","expiresAt":5}')).toEqual({ idToken: 'a', refreshToken: null, expiresAt: 5 });
  });
});
