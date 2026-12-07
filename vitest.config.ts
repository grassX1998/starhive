import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

/** 始终解析到 workspace 包源码，避免冷检出失败或各包测试读到过期的 lib/。 */
export const protocolSourceAlias = fileURLToPath(
  new URL('./packages/protocol/src/index.ts', import.meta.url),
)
export const releaseSourceAlias = fileURLToPath(
  new URL('./packages/release/src/index.ts', import.meta.url),
)
export const webServerSourceAlias = fileURLToPath(
  new URL('./packages/web-server/src/index.ts', import.meta.url),
)
export const launcherTxnSourceAlias = fileURLToPath(
  new URL('./packages/launcher/src/txn.ts', import.meta.url),
)

// Workspace packages export a `source` condition pointing at src/*.ts, so tests
// (and tsc via tsconfig customConditions) consume siblings without a prior build.
// The launcher project builds its bundle in globalSetup and runs serially; the
// web project runs component tests under jsdom (packages/web/vitest.config.ts).
export default defineConfig({
  resolve: {
    conditions: ['source'],
    alias: [
      { find: /^@starhive\/protocol$/, replacement: protocolSourceAlias },
      {
        find: /^@starhive\/protocol\/artifacts$/,
        replacement: fileURLToPath(new URL('./packages/protocol/src/artifacts.ts', import.meta.url)),
      },
      {
        find: /^@starhive\/protocol\/tailnet-compiler$/,
        replacement: fileURLToPath(
          new URL('./packages/protocol/src/tailnetPolicyCompiler.ts', import.meta.url),
        ),
      },
      {
        find: /^@starhive\/protocol\/usage$/,
        replacement: fileURLToPath(new URL('./packages/protocol/src/usage.ts', import.meta.url)),
      },
      { find: /^@starhive\/release$/, replacement: releaseSourceAlias },
      { find: /^@starhive\/web-server$/, replacement: webServerSourceAlias },
      { find: /^@starhive\/launcher\/txn$/, replacement: launcherTxnSourceAlias },
      { find: /^@starhive\/launcher$/, replacement: launcherTxnSourceAlias },
    ],
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'packages',
          include: [
            'packages/*/src/**/*.test.ts',
            'apps/*/src/**/*.test.ts',
            'apps/*/scripts/**/*.test.mjs',
            'scripts/**/*.test.mjs',
          ],
          exclude: ['packages/web/**', '**/node_modules/**'],
        },
      },
      'packages/launcher',
      'packages/web',
    ],
  },
})
