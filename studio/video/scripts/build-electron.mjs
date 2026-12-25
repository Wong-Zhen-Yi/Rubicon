import { build } from 'esbuild';

await build({
  entryPoints: { main: 'electron/main.ts', backend: 'server/app.ts' },
  outdir: 'dist-electron',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: true,
});
