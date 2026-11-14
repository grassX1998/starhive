import { defineConfig } from 'tsup'

/**
 * host 父插件唯一入口；浏览器半部由 `web-client.mjs`（repo 内直接跑
 * packages/web/build.client.mjs）产出 lib/client.js 与 lib/client.term.js。
 */
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  target: 'node22',
  dts: true,
  // clean:false —— tsup 先跑，client 产物随后写入同一 lib 目录。
  clean: false,
  sourcemap: true,
  outDir: 'lib',
})
