import { defineConfig } from 'vitest/config'

// Workspace packages export a `source` condition pointing at src/*.ts, so tests
// (and tsc via tsconfig customConditions) consume siblings without a prior build.
export default defineConfig({
  resolve: { conditions: ['source'] },
  test: {
    include: ['packages/*/src/**/*.test.ts'],
  },
})
