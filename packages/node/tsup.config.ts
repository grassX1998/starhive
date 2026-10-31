import { defineConfig } from 'tsup'

/**
 * node 运行时包按插件入口分组构建（docs/21 §1.2）。M0 只有 node-core 一个入口；
 * 后续 node-exec/node-agentd/node-tty 各自追加一项，互不打包到一起。
 */
export default defineConfig([
  {
    entry: {
      'core/index': 'src/core/index.ts',
      'exec/index': 'src/exec/index.ts',
      'agentd/index': 'src/agentd/index.ts',
      'tty/index': 'src/tty/index.ts',
      'metrics/index': 'src/metrics/index.ts',
      'supervisor/index': 'src/supervisor/index.ts',
    },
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
    external: ['@deepseek-ai/cordis', '@starhive/contracts'],
    // `ws` is CommonJS and is bundled (devDependency); esbuild's ESM output
    // needs a real `require` for its dynamic builtin calls.
    banner: {
      js: "import { createRequire as __starhiveCreateRequire } from 'node:module'; const require = __starhiveCreateRequire(import.meta.url);",
    },
  },
  {
    // WP14c: the supervisor process entry boot.sh executes. It is bundled as a
    // single file (no shared chunks) so the packer can publish it as
    // `runtime/supervisor/supervisor.mjs` next to its own node_modules/contracts.
    entry: { 'supervisor/supervisor': 'src/supervisor/main.ts' },
    format: ['esm'],
    platform: 'node',
    target: 'node22',
    outDir: 'lib',
    dts: false,
    clean: false,
    splitting: false,
    sourcemap: true,
    removeNodeProtocol: false,
    external: ['@starhive/contracts'],
    banner: {
      js: "import { createRequire as __starhiveCreateRequire } from 'node:module'; const require = __starhiveCreateRequire(import.meta.url);",
    },
  },
])
