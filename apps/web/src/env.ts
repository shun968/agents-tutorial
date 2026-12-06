// 手元で AWS なしに画面を試すための切り替え(pnpm dev:mock)。
// '1' で通常の偽物、'not_invited' で「招待されていない」画面を試せる
// 本番のビルドでは、常に無効
export const MOCK: string = import.meta.env.DEV ? (import.meta.env.VITE_MOCK ?? '') : '';
