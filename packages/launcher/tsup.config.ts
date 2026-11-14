import { defineConfig } from 'tsup'

/**
 * Two standalone ESM bundles:
 * - lib/launcher.mjs: the resident launcher, copied to <root>/launcher.mjs.
 * - lib/txn.mjs: the tiny helper imported by gateway/broker (and bundled into
 *   their own releases).
 *
 * `splitting: false` keeps shared code duplicated into each file so launcher.mjs
 * remains a single self-contained file with only node builtins as externals.
 */
export default defineConfig({
  entry: {
    launcher: 'src/launcher.ts',
    txn: 'src/txn.ts',
  },
  outDir: 'lib',
  format: ['esm'],
  outExtension: () => ({ js: '.mjs' }),
  target: 'node22',
  platform: 'node',
  bundle: true,
  splitting: false,
  clean: true,
  dts: true,
  sourcemap: true,
})
