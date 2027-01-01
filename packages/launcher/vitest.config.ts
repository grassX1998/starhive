import { defineProject } from 'vitest/config'

export default defineProject({
  test: {
    name: 'launcher',
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
})
