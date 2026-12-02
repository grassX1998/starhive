import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

/** 始终解析到 protocol 的源码，避免各包测试读到过期的 lib/。 */
export const protocolSourceAlias = fileURLToPath(
  new URL('./packages/protocol/src/index.ts', import.meta.url),
)

// Workspace packages export a `source` condition pointing at src/*.ts, so tests
// (and tsc via tsconfig customConditions) consume siblings without a prior build.
// The launcher project builds its bundle in globalSetup and runs serially; the
// web project runs component tests under jsdom (packages/web/vitest.config.ts).
export default defineConfig({
  resolve: {
    conditions: ['source'],
    alias: { '@starhive/protocol': protocolSourceAlias },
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
