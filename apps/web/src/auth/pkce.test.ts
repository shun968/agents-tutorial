import { describe, expect, it } from 'vitest';
import { base64UrlEncode, buildAuthorizeUrl, codeChallenge, randomString, safeReturnTo } from './pkce';

describe('PKCE', () => {
  it('base64url は +, /, = を使わない', () => {
    expect(base64UrlEncode(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe('-__-');
    expect(base64UrlEncode(new Uint8Array([0xff]))).toBe('_w');
  });

  it('verifier は 43 文字で、毎回違う', () => {
    const a = randomString();
    const b = randomString();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it('challenge は RFC 7636 の例と一致する', async () => {
    // RFC 7636 Appendix B
    expect(await codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('認可の URL に、必要な項目が入る', () => {
    const url = new URL(
      buildAuthorizeUrl({
        cognitoDomain: 'https://x.auth.ap-northeast-1.amazoncognito.com',
        clientId: 'cid',
        redirectUri: 'http://localhost:5173/callback',
        challenge: 'ch',
        state: 'st',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://x.auth.ap-northeast-1.amazoncognito.com/oauth2/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      identity_provider: 'Google',
      response_type: 'code',
      client_id: 'cid',
      redirect_uri: 'http://localhost:5173/callback',
      scope: 'openid email profile',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      state: 'st',
    });
  });

  it('戻り先は、サイトの中のパスだけを許す', () => {
    expect(safeReturnTo('/threads/abc')).toBe('/threads/abc');
    expect(safeReturnTo('//evil.example')).toBe('/');
    expect(safeReturnTo('https://evil.example')).toBe('/');
    expect(safeReturnTo('/callback?code=x')).toBe('/');
    expect(safeReturnTo(null)).toBe('/');
  });
});
