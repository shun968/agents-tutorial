import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  // Cognito に登録した開発用のコールバック(http://localhost:5173/callback)に合わせる
  server: { port: 5173, strictPort: true },
  test: { environment: 'node', include: ['src/**/*.test.{ts,tsx}'] },
});
