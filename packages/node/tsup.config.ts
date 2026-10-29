import { defineConfig } from 'tsup'

/**
 * node 运行时包按插件入口分组构建（docs/21 §1.2）。M0 只有 node-core 一个入口；
 * 后续 node-exec/node-agentd/node-tty 各自追加一项，互不打包到一起。
 */
export default defineConfig([
  {
    entry: { 'core/index': 'src/core/index.ts' },
    format: ['esm'],
    platform: 'node',
    target: 'node22',
    outDir: 'lib',
    dts: true,
    clean: true,
    sourcemap: true,
    // tsup/esbuild strips the `node:` scheme by default; `node:sqlite` would
    // become the unresolvable bare specifier `sqlite` in the built artifact.
    removeNodeProtocol: false,
    external: ['@deepseek-ai/cordis', '@starhive/contracts', 'ws'],
    // `ws` (and other CJS deps) must stay external under ESM; if a future
    // dependency is bundled and uses dynamic require, this banner supplies one.
    banner: {
      js: "const require = (await import('node:module')).createRequire(import.meta.url);",
    },
  },
])
