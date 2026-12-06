import { AppError } from './api/errors';
import { MOCK } from './env';

// 起動時に /config.json から読む設定。Terraform が S3 に置く。秘密の値は入っていない
export type AppConfig = {
  region: string;
  apiUrl: string;
  cognitoDomain: string;
  userPoolId: string;
  clientId: string;
  redirectUri: string;
  logoutUri: string;
};

const KEYS = ['region', 'apiUrl', 'cognitoDomain', 'userPoolId', 'clientId', 'redirectUri', 'logoutUri'] as const;

export function parseConfig(raw: unknown): AppConfig {
  if (typeof raw !== 'object' || raw === null) throw new AppError('config.json の形が正しくありません。');
  const r = raw as Record<string, unknown>;
  const out = {} as Record<(typeof KEYS)[number], string>;
  for (const k of KEYS) {
    const v = r[k];
    if (typeof v !== 'string' || v === '') throw new AppError(`config.json に ${k} がありません。`);
    out[k] = v;
  }
  // apiUrl は、同じオリジンの相対パス("/api")。末尾の / は取る
  out.apiUrl = out.apiUrl.replace(/\/+$/, '');
  out.cognitoDomain = out.cognitoDomain.replace(/\/+$/, '');
  return out;
}

export async function loadConfig(): Promise<AppConfig> {
  if (MOCK) {
    return {
      region: 'mock',
      apiUrl: '/api',
      cognitoDomain: 'http://mock.invalid',
      userPoolId: 'mock',
      clientId: 'mock',
      redirectUri: `${window.location.origin}/callback`,
      logoutUri: window.location.origin,
    };
  }
  let raw: unknown;
  try {
    const res = await fetch('/config.json', { cache: 'no-store' });
    if (!res.ok) throw new AppError(String(res.status));
    raw = await res.json();
  } catch {
    throw new AppError('設定(/config.json)を読み込めませんでした。');
  }
  const config = parseConfig(raw);
  if (import.meta.env.DEV) {
    // 手元では、配備先の config.json をそのまま使えるように、戻り先だけを手元のオリジンにする
    config.redirectUri = `${window.location.origin}/callback`;
    config.logoutUri = window.location.origin;
  }
  return config;
}
