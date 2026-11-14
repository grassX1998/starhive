/**
 * 测试前置：gateway 的 vitest 通过包导出的 `import` 条件加载 @starhive/protocol 与
 * @starhive/release，因此需要它们的 lib/ 产物。仅在 VITEST 且仓库布局存在时按需构建一次。
 * 用文件锁串行化：vitest 多 worker 同时收集时只允许一个进程执行构建。
 * 生产制品由 build-release 单文件打包，不会执行这里（VITEST 未设置）。
 */
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const TARGETS = [
  ['@starhive/protocol', 'packages/protocol/lib/index.js'],
  ['@starhive/release', 'packages/release/lib/index.js'],
  ['@starhive/launcher', 'packages/launcher/lib/txn.mjs'],
] as const

function missingTargets(): readonly (typeof TARGETS)[number][] {
  return TARGETS.filter(([, lib]) => !existsSync(join(repoRoot, lib)))
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function ensureBuiltWithLock(): void {
  if (missingTargets().length === 0) return
  const lockDir = join(repoRoot, '.tmp')
  const lockFile = join(lockDir, 'ensure-build.lock')
  mkdirSync(lockDir, { recursive: true })
  for (let attempt = 0; attempt < 600; attempt += 1) {
    let fd: number | undefined
    try {
      fd = openSync(lockFile, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // 另一个 worker 正在构建；等待产物出现。超过 5 分钟的锁视为陈旧。
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > 5 * 60 * 1000) unlinkSync(lockFile)
      } catch {
        // 锁刚被释放。
      }
      if (missingTargets().length === 0) return
      sleepSync(100)
      continue
    }
    try {
      for (const [filter, lib] of missingTargets()) {
        if (existsSync(join(repoRoot, lib))) continue
        execFileSync('pnpm', ['--filter', filter, 'build'], { cwd: repoRoot, stdio: 'inherit' })
      }
      return
    } finally {
      closeSync(fd)
      try {
        unlinkSync(lockFile)
      } catch {
        // best effort
      }
    }
  }
  throw new Error('timed out waiting for workspace package builds')
}

if (process.env.VITEST === 'true' && existsSync(join(repoRoot, 'packages', 'release'))) {
  ensureBuiltWithLock()
}
