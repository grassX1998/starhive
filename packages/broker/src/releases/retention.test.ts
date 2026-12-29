import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { currentPointerPath, setCurrentLink, txnPath, writeTxn, type TxnPhase } from '@starhive/launcher/txn'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Logger } from '../log.js'
import {
  compareReleaseEntries,
  createReleaseRetentionScheduler,
  DEFAULT_RELEASES_KEEP,
  pruneOldReleases,
  RELEASES_KEEP_ENV,
  resolveReleasesKeepCount,
} from './retention.js'

const createdRoots: string[] = []

function createSpyLogger(): { logger: Logger; infos: string[]; warns: string[] } {
  const infos: string[] = []
  const warns: string[] = []
  return {
    infos,
    warns,
    logger: {
      debug: () => undefined,
      info: msg => infos.push(msg),
      warn: msg => warns.push(msg),
      error: msg => warns.push(msg),
    },
  }
}

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'starhive-retention-'))
  createdRoots.push(root)
  await mkdir(path.join(root, 'releases'), { recursive: true })
  await mkdir(path.join(root, 'state'), { recursive: true })
  return root
}

async function createReleaseDir(
  root: string,
  name: string,
  opts: { marker?: 'main.mjs' | 'manifest.json' | 'none'; mtimeMs?: number } = {},
): Promise<string> {
  const dir = path.join(root, 'releases', name)
  await mkdir(dir, { recursive: true })
  const marker = opts.marker ?? 'main.mjs'
  if (marker !== 'none') await writeFile(path.join(dir, marker), 'export {}\n', 'utf8')
  if (opts.mtimeMs !== undefined) {
    const sec = opts.mtimeMs / 1000
    await utimes(dir, sec, sec)
  }
  return dir
}

afterEach(async () => {
  vi.useRealTimers()
  while (createdRoots.length > 0) {
    const dir = createdRoots.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('resolveReleasesKeepCount', () => {
  it.each([
    { raw: undefined, expected: DEFAULT_RELEASES_KEEP, warns: 0 },
    { raw: '', expected: DEFAULT_RELEASES_KEEP, warns: 0 },
    { raw: '  ', expected: DEFAULT_RELEASES_KEEP, warns: 0 },
    { raw: '0', expected: 0, warns: 0 },
    { raw: '1', expected: 1, warns: 0 },
    { raw: '12', expected: 12, warns: 0 },
    { raw: '1000', expected: 1000, warns: 0 },
    { raw: '-1', expected: DEFAULT_RELEASES_KEEP, warns: 1 },
    { raw: 'abc', expected: DEFAULT_RELEASES_KEEP, warns: 1 },
    { raw: '5.5', expected: DEFAULT_RELEASES_KEEP, warns: 1 },
    { raw: '1001', expected: DEFAULT_RELEASES_KEEP, warns: 1 },
  ])('parses STARHIVE_RELEASES_KEEP=$raw -> $expected', ({ raw, expected, warns }) => {
    const spy = createSpyLogger()
    const env: NodeJS.ProcessEnv = raw === undefined ? {} : { [RELEASES_KEEP_ENV]: raw }
    expect(resolveReleasesKeepCount(env, spy.logger)).toBe(expected)
    expect(spy.warns).toHaveLength(warns)
  })
})

describe('compareReleaseEntries', () => {
  it('sorts SemVer numerically descending, stable before prerelease, then non-SemVer by mtime', () => {
    const entries = [
      { name: '0.99.0', mtimeMs: 9_000 },
      { name: '0.100.0', mtimeMs: 1_000 },
      { name: '0.197.0-rc.1', mtimeMs: 5_000 },
      { name: '0.197.0', mtimeMs: 2_000 },
      { name: '0.197.0-rc.2', mtimeMs: 6_000 },
      { name: 'dev-old', mtimeMs: 3_000 },
      { name: 'dev-new', mtimeMs: 8_000 },
    ]
    entries.sort(compareReleaseEntries)
    expect(entries.map(e => e.name)).toEqual([
      '0.197.0',
      '0.197.0-rc.2',
      '0.197.0-rc.1',
      '0.100.0',
      '0.99.0',
      'dev-new',
      'dev-old',
    ])
  })
})

describe('pruneOldReleases', () => {
  it('keeps latest 5 SemVer versions by default and deletes older releases', async () => {
    const root = await makeRoot()
    const versions = ['0.98.0', '0.99.0', '0.100.0', '0.101.0', '0.196.0', '0.197.0-rc.1', '0.197.0']
    for (const v of versions) await createReleaseDir(root, v)
    setCurrentLink(root, 'releases/0.197.0')

    const result = await pruneOldReleases({ root, env: {}, protectedPaths: [] })
    expect(result.kept).toEqual(['0.197.0', '0.197.0-rc.1', '0.196.0', '0.101.0', '0.100.0'])
    expect(result.removed).toEqual(['0.99.0', '0.98.0'])
    expect(existsSync(path.join(root, 'releases', '0.100.0'))).toBe(true)
    expect(existsSync(path.join(root, 'releases', '0.99.0'))).toBe(false)
    expect(existsSync(path.join(root, 'releases', '0.98.0'))).toBe(false)
  })

  it('respects STARHIVE_RELEASES_KEEP override and 0 disable semantics', async () => {
    const root = await makeRoot()
    for (const v of ['0.1.0', '0.2.0', '0.3.0', '0.4.0']) await createReleaseDir(root, v)

    const disabled = await pruneOldReleases({
      root,
      env: { [RELEASES_KEEP_ENV]: '0' },
      protectedPaths: [],
    })
    expect(disabled.skippedReason).toBe('disabled')
    expect(disabled.removed).toEqual([])
    expect(existsSync(path.join(root, 'releases', '0.1.0'))).toBe(true)

    const pruned = await pruneOldReleases({
      root,
      env: { [RELEASES_KEEP_ENV]: '2' },
      protectedPaths: [],
    })
    expect(pruned.kept).toEqual(['0.4.0', '0.3.0'])
    expect(pruned.removed).toEqual(['0.2.0', '0.1.0'])
  })

  it('protects union of current symlink, current-release.txt fallback, running process path, and terminal txn from/to', async () => {
    const root = await makeRoot()
    for (let i = 1; i <= 10; i += 1) {
      await createReleaseDir(root, `0.${i}.0`, { marker: i === 2 ? 'manifest.json' : 'main.mjs' })
    }
    // 模拟 Windows 软链失效仅剩 state/current-release.txt 指向极旧版本 0.1.0
    await writeFile(currentPointerPath(root), 'releases/0.1.0\n', 'utf8')
    // 模拟当前进程正运行于非 current 的旧版本 0.2.0
    const runningMain = path.join(root, 'releases', '0.2.0', 'main.mjs')
    // 模拟终态事务记录 from=0.3.0, to=0.4.0
    writeTxn(root, {
      txnId: 'txn-1',
      from: 'releases/0.3.0',
      to: 'releases/0.4.0',
      phase: 'committed',
      gen: 2,
      startedAt: '2026-01-01T00:00:00.000Z',
    })

    const result = await pruneOldReleases({
      root,
      keep: 2,
      protectedPaths: [runningMain],
    })
    expect(result.kept).toEqual(['0.10.0', '0.9.0', '0.4.0', '0.3.0', '0.2.0', '0.1.0'])
    expect(result.removed).toEqual(['0.8.0', '0.7.0', '0.6.0', '0.5.0'])
    for (const v of ['0.1.0', '0.2.0', '0.3.0', '0.4.0', '0.9.0', '0.10.0']) {
      expect(existsSync(path.join(root, 'releases', v))).toBe(true)
    }
  })

  it.each<{ phase: TxnPhase; expectedReason: 'txn_in_flight' | 'txn_halted' }>([
    { phase: 'prepared', expectedReason: 'txn_in_flight' },
    { phase: 'switched', expectedReason: 'txn_in_flight' },
    { phase: 'confirming', expectedReason: 'txn_in_flight' },
    { phase: 'rolling_back', expectedReason: 'txn_in_flight' },
    { phase: 'halted', expectedReason: 'txn_halted' },
  ])('skips entire sweep when update-txn.json phase is $phase', async ({ phase, expectedReason }) => {
    const root = await makeRoot()
    for (const v of ['0.1.0', '0.2.0', '0.3.0']) await createReleaseDir(root, v)
    writeTxn(root, {
      txnId: 'txn-active',
      from: 'releases/0.1.0',
      to: 'releases/0.3.0',
      phase,
      gen: 1,
      startedAt: '2026-01-01T00:00:00.000Z',
    })

    const result = await pruneOldReleases({ root, keep: 1, protectedPaths: [] })
    expect(result.skippedReason).toBe(expectedReason)
    expect(result.removed).toEqual([])
    expect(existsSync(path.join(root, 'releases', '0.1.0'))).toBe(true)
  })

  it('skips entire sweep when updater isUpdating() or update-txn.json is corrupt', async () => {
    const root = await makeRoot()
    for (const v of ['0.1.0', '0.2.0']) await createReleaseDir(root, v)

    const updating = await pruneOldReleases({
      root,
      keep: 1,
      isUpdating: () => true,
      protectedPaths: [],
    })
    expect(updating.skippedReason).toBe('updating')
    expect(existsSync(path.join(root, 'releases', '0.1.0'))).toBe(true)

    const spy = createSpyLogger()
    await writeFile(txnPath(root), '{not-valid-json', 'utf8')
    const corrupt = await pruneOldReleases({
      root,
      keep: 1,
      protectedPaths: [],
      logger: spy.logger,
    })
    expect(corrupt.skippedReason).toBe('txn_error')
    expect(spy.warns).toHaveLength(1)
    expect(existsSync(path.join(root, 'releases', '0.1.0'))).toBe(true)
  })

  it('preserves recent temp dirs and unknown dirs, and removes orphan temp dirs older than 1h', async () => {
    const root = await makeRoot()
    const nowMs = 1_700_000_000_000
    await createReleaseDir(root, '0.1.0', { mtimeMs: nowMs - 10_000 })
    await createReleaseDir(root, '0.2.0', { mtimeMs: nowMs - 5_000 })
    await createReleaseDir(root, 'manual-backup', { marker: 'none', mtimeMs: nowMs - 999_999 })
    await createReleaseDir(root, '.staging-0.3.0-recent', { marker: 'none', mtimeMs: nowMs - 10 * 60_000 })
    await createReleaseDir(root, '.tmp-0.3.0-recent', { marker: 'none', mtimeMs: nowMs - 5 * 60_000 })
    await createReleaseDir(root, '.staging-0.0.9-stale', { marker: 'none', mtimeMs: nowMs - 2 * 60 * 60_000 })
    await createReleaseDir(root, '.old-0.0.8-stale', { marker: 'none', mtimeMs: nowMs - 90 * 60_000 })

    const result = await pruneOldReleases({
      root,
      keep: 1,
      now: () => nowMs,
      protectedPaths: [],
    })
    expect(result.kept).toEqual(['0.2.0'])
    expect(result.removed).toEqual(['0.1.0'])
    expect(result.removedTemps.sort()).toEqual(['.old-0.0.8-stale', '.staging-0.0.9-stale'])
    expect(existsSync(path.join(root, 'releases', 'manual-backup'))).toBe(true)
    expect(existsSync(path.join(root, 'releases', '.staging-0.3.0-recent'))).toBe(true)
    expect(existsSync(path.join(root, 'releases', '.tmp-0.3.0-recent'))).toBe(true)
    expect(existsSync(path.join(root, 'releases', '.staging-0.0.9-stale'))).toBe(false)
    expect(existsSync(path.join(root, 'releases', '.old-0.0.8-stale'))).toBe(false)
  })

  it('blocks symlink escape inside releases/ via lstat without touching external target', async () => {
    const root = await makeRoot()
    const outside = await mkdtemp(path.join(tmpdir(), 'starhive-outside-'))
    createdRoots.push(outside)
    const outsideSecret = path.join(outside, 'main.mjs')
    await writeFile(outsideSecret, 'keep-me\n', 'utf8')

    await createReleaseDir(root, '0.2.0')
    await createReleaseDir(root, '0.1.0')
    await symlink(outside, path.join(root, 'releases', '0.0.1'))

    const result = await pruneOldReleases({ root, keep: 1, protectedPaths: [] })
    expect(result.removed).toEqual(['0.1.0'])
    expect(existsSync(outsideSecret)).toBe(true)
  })

  it.each(['EBUSY', 'EPERM', 'EACCES'] as const)(
    'records skippedLocked on Windows %s error without aborting remaining deletions',
    async code => {
      const root = await makeRoot()
      for (const v of ['0.1.0', '0.2.0', '0.3.0']) await createReleaseDir(root, v)
      const spy = createSpyLogger()

      const rmImpl: typeof rm = async (targetPath, options) => {
        if (String(targetPath).endsWith(`${path.sep}0.2.0`)) {
          const err = new Error(`locked: ${code}`) as NodeJS.ErrnoException
          err.code = code
          throw err
        }
        await rm(targetPath, options)
      }

      const result = await pruneOldReleases({
        root,
        keep: 1,
        protectedPaths: [],
        rmImpl,
        logger: spy.logger,
      })
      expect(result.kept).toEqual(['0.3.0'])
      expect(result.skippedLocked).toEqual(['0.2.0'])
      expect(result.removed).toEqual(['0.1.0'])
      expect(spy.warns.some(msg => msg.includes('0.2.0') && msg.includes(code))).toBe(true)
      expect(existsSync(path.join(root, 'releases', '0.1.0'))).toBe(false)
      expect(existsSync(path.join(root, 'releases', '0.2.0'))).toBe(true)
    },
  )

  it('protects release case-insensitively on win32 when current-release.txt differs in case', async () => {
    const root = await makeRoot()
    await createReleaseDir(root, 'v0.1.0-old')
    await createReleaseDir(root, '0.2.0')
    await createReleaseDir(root, '0.3.0')
    await writeFile(currentPointerPath(root), 'releases\\V0.1.0-OLD\n', 'utf8')

    const result = await pruneOldReleases({
      root,
      keep: 1,
      platform: 'win32',
      protectedPaths: [],
    })
    expect(result.kept).toEqual(['0.3.0', 'v0.1.0-old'])
    expect(result.removed).toEqual(['0.2.0'])
    expect(existsSync(path.join(root, 'releases', 'v0.1.0-old'))).toBe(true)
  })
})

describe('createReleaseRetentionScheduler', () => {
  it('delays initial sweep, runs periodic sweep, deduplicates schedule(), and cleans up on stop()', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const root = await makeRoot()
    await createReleaseDir(root, '0.1.0')
    await createReleaseDir(root, '0.2.0')

    let notifyRemoved: (() => void) | null = null
    const nextRemoval = (): Promise<void> =>
      new Promise(resolve => {
        notifyRemoved = resolve
      })

    const rmImpl: typeof rm = async (targetPath, options) => {
      await rm(targetPath, options)
      notifyRemoved?.()
      notifyRemoved = null
    }

    const scheduler = createReleaseRetentionScheduler({
      root,
      keep: 1,
      delayMs: 60_000,
      intervalMs: 24 * 60 * 60_000,
      protectedPaths: [],
      rmImpl,
    })

    scheduler.schedule()
    scheduler.schedule()

    await vi.advanceTimersByTimeAsync(59_999)
    expect(existsSync(path.join(root, 'releases', '0.1.0'))).toBe(true)

    const firstDone = nextRemoval()
    await vi.advanceTimersByTimeAsync(1)
    await firstDone
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(existsSync(path.join(root, 'releases', '0.1.0'))).toBe(false)

    // 新增旧版后，验证 24h 周期兜底会补清
    await createReleaseDir(root, '0.1.5')
    const secondDone = nextRemoval()
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000)
    await secondDone
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(existsSync(path.join(root, 'releases', '0.1.5'))).toBe(false)

    // stop 后不再触发任何周期清理
    scheduler.stop()
    await createReleaseDir(root, '0.1.6')
    await vi.advanceTimersByTimeAsync(48 * 60 * 60_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(existsSync(path.join(root, 'releases', '0.1.6'))).toBe(true)
  })

  it('logs once and does not schedule timers when STARHIVE_RELEASES_KEEP=0', async () => {
    vi.useFakeTimers()
    const root = await makeRoot()
    await createReleaseDir(root, '0.1.0')
    await createReleaseDir(root, '0.2.0')
    const spy = createSpyLogger()

    const scheduler = createReleaseRetentionScheduler({
      root,
      env: { [RELEASES_KEEP_ENV]: '0' },
      delayMs: 1_000,
      intervalMs: 10_000,
      protectedPaths: [],
      logger: spy.logger,
    })

    scheduler.schedule()
    scheduler.schedule()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(existsSync(path.join(root, 'releases', '0.1.0'))).toBe(true)
    expect(spy.infos).toHaveLength(1)
    scheduler.stop()
  })
})
