import { defineConfig } from 'vitest/config'

// Workspace packages export a `source` condition pointing at src/*.ts, so tests
// (and tsc via tsconfig customConditions) consume siblings without a prior build.
// The launcher project builds its bundle in globalSetup and runs serially; the
// web project runs component tests under jsdom (packages/web/vitest.config.ts).
export default defineConfig({
  resolve: { conditions: ['source'] },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'packages',
          include: ['packages/*/src/**/*.test.ts', 'scripts/**/*.test.mjs'],
          exclude: ['packages/web/**', '**/node_modules/**'],
        },
      },
      'packages/launcher',
      'packages/web',
    ],
  },
})
