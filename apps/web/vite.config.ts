import react from '@vitejs/plugin-react';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => {
  // 任意: 手元の画面から、配備済みの API(CloudFront の /api)を呼ぶための中継。
  // .env.local などに API_PROXY_TARGET=https://<CloudFront のドメイン> を書いたときだけ有効になる
  const proxyTarget = loadEnv(mode, '.', '').API_PROXY_TARGET;

  return {
    plugins: [react()],
    server: {
      // Cognito に登録した開発用のコールバック(http://localhost:5173/callback)に合わせる
      port: 5173,
      strictPort: true,
      proxy: proxyTarget ? { '/api': { target: proxyTarget, changeOrigin: true } } : undefined,
    },
    test: { environment: 'node', include: ['src/**/*.test.{ts,tsx}'] },
  };
});
