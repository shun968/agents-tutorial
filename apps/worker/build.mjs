// esbuild で1つの ESM(index.mjs)にまとめ、dist/lambda.zip を作る。
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const dist = join(import.meta.dirname, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);

await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.mjs',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  // pg の任意の依存。使わない
  external: ['pg-native'],
  // CommonJS の依存(pg など)が require を使えるようにする
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  legalComments: 'none',
});

// ZIP の直下に index.mjs を置く(ハンドラーは index.handler)
execFileSync('zip', ['-q', '-X', '-j', join(dist, 'lambda.zip'), join(dist, 'index.mjs')]);
