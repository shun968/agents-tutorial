// PKCE(RFC 7636)の値を Web Crypto で作る。

export function base64UrlEncode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// 32 バイトの乱数を base64url にする(43 文字)。verifier と state の両方に使う
export function randomString(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

export type AuthorizeParams = {
  cognitoDomain: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string;
};

export function buildAuthorizeUrl(p: AuthorizeParams): string {
  const q = new URLSearchParams({
    identity_provider: 'Google',
    response_type: 'code',
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    scope: 'openid email profile',
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    state: p.state,
  });
  return `${p.cognitoDomain}/oauth2/authorize?${q.toString()}`;
}

// ログイン後の戻り先。自分のサイトの中のパスだけを許す
export function safeReturnTo(path: string | null | undefined): string {
  if (!path || !path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return '/';
  if (path === '/callback' || path.startsWith('/callback?')) return '/';
  return path;
}
