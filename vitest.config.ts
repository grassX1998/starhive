import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

/**
 * 解析全仓 Vitest 默认并发上限：
 * - 优先读取 `STARHIVE_VITEST_MAX_WORKERS` / `VITEST_MAX_WORKERS` 环境变量覆写（正整数，不超过逻辑核数）；
 * - 缺省按 `Math.min(4, Math.max(1, Math.floor(availableParallelism() / 4)))` 封顶，避免高核宿主机并发风暴。
 */
export function resolveVitestMaxWorkers(
  env: NodeJS.ProcessEnv = process.env,
  cpus: number = availableParallelism(),
): number {
  const hostCpus = Number.isFinite(cpus) && cpus >= 1 ? Math.floor(cpus) : 1
  const rawOverride = env.STARHIVE_VITEST_MAX_WORKERS ?? env.VITEST_MAX_WORKERS
  if (rawOverride !== undefined && /^\s*\d+\s*$/.test(rawOverride)) {
    const parsed = Number.parseInt(rawOverride.trim(), 10)
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return Math.min(parsed, hostCpus)
    }
  }
  return Math.min(4, Math.max(1, Math.floor(hostCpus / 4)))
}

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
    maxWorkers: resolveVitestMaxWorkers(),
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
