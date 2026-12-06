import type { Api } from './types';

let current: Api | null = null;

export function setApi(api: Api): void {
  current = api;
}

export function api(): Api {
  if (!current) throw new Error('API がまだ準備できていません。');
  return current;
}
