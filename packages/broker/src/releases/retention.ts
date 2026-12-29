import { lstat, readdir, readFile, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  currentLink,
  currentPointerPath,
  getCurrentRef,
  isInFlightTxnPhase,
  readTxn,
  releasePath,
  releasesDir,
} from '@starhive/launcher/txn'

import { silentLogger, type Logger } from '../log.js'

export const RELEASES_KEEP_ENV = 'STARHIVE_RELEASES_KEEP'
export const DEFAULT_RELEASES_KEEP = 5
export const MAX_RELEASES_KEEP = 1000
export const DEFAULT_STALE_TEMP_AGE_MS = 60 * 60_000
export const DEFAULT_RETENTION_INITIAL_DELAY_MS = 60_000
export const DEFAULT_RETENTION_INTERVAL_MS = 24 * 60 * 60_000

const VERSION_DIR_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/
const TEMP_DIR_PATTERN = /^\.(?:staging|tmp|old)-/
const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.+)?$/
const LOCKED_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])

export interface ReleaseDirEntry {
  name: string
  mtimeMs: number
}

export type PruneSkipReason =
  | 'disabled'
  | 'updating'
  | 'txn_in_flight'
  | 'txn_halted'
  | 'txn_error'
  | 'current_ref_error'
  | 'no_releases_dir'
  | 'invalid_releases_dir'
  | 'already_running'
  | 'stopped'

export interface PruneReleasesResult {
  kept: string[]
  removed: string[]
  removedTemps: string[]
  skippedLocked: string[]
  failed: string[]
  skippedReason?: PruneSkipReason
}

export interface PruneReleasesOptions {
  root: string
  keep?: number
  env?: NodeJS.ProcessEnv
  isUpdating?: () => boolean
  /** 覆盖当前运行进程相关路径（默认 process.execPath / process.argv[1] / 当前模块路径）。 */
  protectedPaths?: readonly string[]
  staleTempAgeMs?: number
  now?: () => number
  platform?: NodeJS.Platform
  rmImpl?: typeof rm
  logger?: Logger
}

export interface ReleaseRetentionSchedulerOptions extends PruneReleasesOptions {
  /** broker 就绪后首次清理延迟毫秒数（默认 60s，严格长于 launcher 30s 确认窗口）。 */
  delayMs?: number
  /** 周期兜底间隔毫秒数（默认 24h；传 0 表示仅首次执行）。 */
  intervalMs?: number
}

export interface ReleaseRetentionScheduler {
  /** 幂等启动：就绪后延迟执行首次清理，再挂低频周期兜底定时器（均 .unref()）。 */
  schedule(): void
  /** 停机彻底清理全部定时器。 */
  stop(): void
  /** 立即执行一轮清理（受防重入锁保护）。 */
  runNow(): Promise<PruneReleasesResult>
}

function emptyResult(skippedReason?: PruneSkipReason): PruneReleasesResult {
  return {
    kept: [],
    removed: [],
    removedTemps: [],
    skippedLocked: [],
    failed: [],
    ...(skippedReason !== undefined ? { skippedReason } : {}),
  }
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeKey(name: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? name.toLowerCase() : name
}

function normalizePlatformPath(input: string, platform: NodeJS.Platform): string {
  return platform === 'win32' && path.sep !== '\\' ? input.replace(/\\/g, path.sep) : input
}

/** 解析 `STARHIVE_RELEASES_KEEP`：正整数 1..1000 生效，0 禁用，非法值 warn 并回退 5。 */
export function resolveReleasesKeepCount(
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = silentLogger,
): number {
  const raw = env[RELEASES_KEEP_ENV]
  if (raw === undefined || raw.trim() === '') return DEFAULT_RELEASES_KEEP
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    logger.warn(`invalid ${RELEASES_KEEP_ENV}=${raw}; falling back to ${DEFAULT_RELEASES_KEEP}`)
    return DEFAULT_RELEASES_KEEP
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_RELEASES_KEEP) {
    logger.warn(`out-of-range ${RELEASES_KEEP_ENV}=${raw}; falling back to ${DEFAULT_RELEASES_KEEP}`)
    return DEFAULT_RELEASES_KEEP
  }
  return parsed
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
}

function parseSemver(name: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(name)
  if (match === null) return null
  const major = Number.parseInt(match[1]!, 10)
  const minor = Number.parseInt(match[2]!, 10)
  const patch = Number.parseInt(match[3]!, 10)
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  return { major, minor, patch, prerelease: match[4] ?? null }
}

/** 降序排列版本目录（最新在前）：SemVer 数值降序 -> 正式版优于预发布 -> mtimeMs 降序 -> 名称降序。 */
export function compareReleaseEntries(a: ReleaseDirEntry, b: ReleaseDirEntry): number {
  const pa = parseSemver(a.name)
  const pb = parseSemver(b.name)
  if (pa !== null && pb !== null) {
    if (pa.major !== pb.major) return pb.major - pa.major
    if (pa.minor !== pb.minor) return pb.minor - pa.minor
    if (pa.patch !== pb.patch) return pb.patch - pa.patch
    if (pa.prerelease === null && pb.prerelease !== null) return -1
    if (pa.prerelease !== null && pb.prerelease === null) return 1
  } else if (pa !== null) {
    return -1
  } else if (pb !== null) {
    return 1
  }
  if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs
  if (a.name === b.name) return 0
  return a.name > b.name ? -1 : 1
}

function firstSegmentUnder(baseDir: string, targetPath: string, platform: NodeJS.Platform): string | null {
  const base = path.resolve(baseDir)
  const target = path.resolve(targetPath)
  let rel: string
  if (platform === 'win32') {
    const baseNorm = base.toLowerCase()
    const targetNorm = target.toLowerCase()
    if (targetNorm === baseNorm) return null
    const sep = baseNorm.endsWith(path.sep) ? '' : path.sep
    if (!targetNorm.startsWith(`${baseNorm}${sep}`)) return null
    rel = target.slice(base.length + sep.length)
  } else {
    rel = path.relative(base, target)
  }
  if (rel === '' || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null
  }
  const first = rel.split(/[\\/]+/)[0]
  if (first === undefined || first === '' || first === '.' || first === '..') return null
  return first
}

function defaultProtectedPaths(): string[] {
  const paths: string[] = []
  if (process.execPath) paths.push(process.execPath)
  if (process.argv[1]) paths.push(process.argv[1])
  try {
    paths.push(fileURLToPath(import.meta.url))
  } catch {
    // ignore non-file URLs in bundled/test environments
  }
  return paths
}

async function hasReleaseMarker(dirPath: string): Promise<boolean> {
  for (const marker of ['main.mjs', 'manifest.json']) {
    try {
      await lstat(path.join(dirPath, marker))
      return true
    } catch {
      // try next marker
    }
  }
  return false
}

function isSafeChildName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..')
  )
}

function isDirectChildPath(baseRealDir: string, targetRealDir: string): boolean {
  const rel = path.relative(baseRealDir, targetRealDir)
  return (
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith('..') &&
    !path.isAbsolute(rel) &&
    !rel.includes('/') &&
    !rel.includes('\\')
  )
}

function resolveEffectiveKeep(options: PruneReleasesOptions, logger: Logger): number {
  if (options.keep === undefined) {
    return resolveReleasesKeepCount(options.env ?? process.env, logger)
  }
  if (!Number.isInteger(options.keep) || options.keep < 0 || options.keep > MAX_RELEASES_KEEP) {
    logger.warn(`invalid keep=${String(options.keep)}; falling back to ${DEFAULT_RELEASES_KEEP}`)
    return DEFAULT_RELEASES_KEEP
  }
  return options.keep
}

/**
 * 清理 `<root>/releases/` 下的历史旧版本目录与陈旧孤儿临时目录。
 * 严格 Fail-Closed：任何事务异常/在途/更新中/符号链接逃逸均拒绝误删，单目录锁文件失败不中断其余清理。
 */
export async function pruneOldReleases(options: PruneReleasesOptions): Promise<PruneReleasesResult> {
  const logger = options.logger ?? silentLogger
  const platform = options.platform ?? process.platform
  const now = options.now ?? (() => Date.now())
  const isUpdating = options.isUpdating ?? (() => false)
  const staleTempAgeMs = Math.max(0, options.staleTempAgeMs ?? DEFAULT_STALE_TEMP_AGE_MS)
  const rmImpl = options.rmImpl ?? rm

  const keep = resolveEffectiveKeep(options, logger)
  if (keep === 0) return emptyResult('disabled')
  if (isUpdating()) return emptyResult('updating')

  let txn: ReturnType<typeof readTxn>
  try {
    txn = readTxn(options.root)
  } catch (error) {
    logger.warn(`releases retention skipped (cannot read update-txn.json): ${describeError(error)}`)
    return emptyResult('txn_error')
  }
  if (txn !== null) {
    if (isInFlightTxnPhase(txn.phase)) return emptyResult('txn_in_flight')
    if (txn.phase === 'halted') return emptyResult('txn_halted')
  }

  const relDir = releasesDir(options.root)
  let relStat: Awaited<ReturnType<typeof lstat>>
  try {
    relStat = await lstat(relDir)
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return emptyResult('no_releases_dir')
    logger.warn(`releases retention skipped (lstat releases dir failed): ${describeError(error)}`)
    return emptyResult('invalid_releases_dir')
  }
  if (relStat.isSymbolicLink() || !relStat.isDirectory()) {
    logger.warn('releases retention skipped (releases path is not a real directory)')
    return emptyResult('invalid_releases_dir')
  }

  let relRealDir: string
  try {
    relRealDir = await realpath(relDir)
  } catch (error) {
    logger.warn(`releases retention skipped (realpath releases dir failed): ${describeError(error)}`)
    return emptyResult('invalid_releases_dir')
  }

  const protectedKeys = new Set<string>()
  const protectPath = async (candidatePath: string | null | undefined): Promise<void> => {
    if (candidatePath === null || candidatePath === undefined || candidatePath.trim() === '') return
    const normalized = normalizePlatformPath(candidatePath.trim(), platform)
    for (const base of [relDir, relRealDir]) {
      const seg = firstSegmentUnder(base, normalized, platform)
      if (seg !== null) protectedKeys.add(normalizeKey(seg, platform))
    }
    try {
      const real = await realpath(normalized)
      for (const base of [relRealDir, relDir]) {
        const seg = firstSegmentUnder(base, real, platform)
        if (seg !== null) protectedKeys.add(normalizeKey(seg, platform))
      }
    } catch {
      // path may not exist on disk; lexical protection above still applies
    }
  }
  const protectRef = async (ref: string | null | undefined): Promise<void> => {
    if (ref === null || ref === undefined || ref.trim() === '') return
    const normalizedRef = normalizePlatformPath(ref.trim(), platform)
    await protectPath(releasePath(options.root, normalizedRef))
  }

  try {
    const currentRef = getCurrentRef(options.root)
    await protectRef(currentRef)
  } catch (error) {
    logger.warn(`releases retention skipped (cannot read current ref): ${describeError(error)}`)
    return emptyResult('current_ref_error')
  }
  try {
    const pointerRaw = (await readFile(currentPointerPath(options.root), 'utf8')).trim()
    if (pointerRaw !== '') await protectRef(pointerRaw)
  } catch (error) {
    if (errorCodeOf(error) !== 'ENOENT') {
      logger.warn(`releases retention skipped (cannot read current-release.txt): ${describeError(error)}`)
      return emptyResult('current_ref_error')
    }
  }
  await protectPath(currentLink(options.root))

  for (const runtimePath of options.protectedPaths ?? defaultProtectedPaths()) {
    await protectPath(runtimePath)
  }
  if (txn !== null) {
    await protectRef(txn.from)
    await protectRef(txn.to)
  }

  let names: string[]
  try {
    names = await readdir(relDir)
  } catch (error) {
    logger.warn(`releases retention skipped (readdir failed): ${describeError(error)}`)
    return emptyResult('invalid_releases_dir')
  }

  const nowMs = now()
  const releaseCandidates: Array<ReleaseDirEntry & { target: string }> = []
  const staleTemps: Array<{ name: string; target: string }> = []

  for (const name of names) {
    if (!isSafeChildName(name)) continue
    const target = path.join(relDir, name)
    if (path.dirname(target) !== relDir) continue
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(target)
    } catch {
      continue
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue
    let targetReal: string
    try {
      targetReal = await realpath(target)
    } catch {
      continue
    }
    if (!isDirectChildPath(relRealDir, targetReal)) continue

    if (TEMP_DIR_PATTERN.test(name)) {
      if (nowMs - st.mtimeMs > staleTempAgeMs) staleTemps.push({ name, target })
      continue
    }
    if (!VERSION_DIR_PATTERN.test(name)) continue
    if (!(await hasReleaseMarker(target))) continue
    releaseCandidates.push({ name, target, mtimeMs: st.mtimeMs })
  }

  releaseCandidates.sort(compareReleaseEntries)
  for (let i = 0; i < Math.min(keep, releaseCandidates.length); i += 1) {
    protectedKeys.add(normalizeKey(releaseCandidates[i]!.name, platform))
  }

  const kept: string[] = []
  const removed: string[] = []
  const removedTemps: string[] = []
  const skippedLocked: string[] = []
  const failed: string[] = []
  let abortedForUpdate = false

  for (const entry of releaseCandidates) {
    if (protectedKeys.has(normalizeKey(entry.name, platform))) {
      kept.push(entry.name)
      continue
    }
    if (isUpdating()) {
      kept.push(entry.name)
      abortedForUpdate = true
      continue
    }
    try {
      await rmImpl(entry.target, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
      removed.push(entry.name)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code !== undefined && LOCKED_ERROR_CODES.has(code)) {
        skippedLocked.push(entry.name)
        logger.warn(`releases retention skipped locked directory ${entry.name} (${code})`)
      } else {
        failed.push(entry.name)
        logger.warn(`releases retention failed to remove ${entry.name}: ${describeError(error)}`)
      }
    }
  }

  if (!abortedForUpdate) {
    for (const temp of staleTemps) {
      if (isUpdating()) {
        abortedForUpdate = true
        break
      }
      try {
        await rmImpl(temp.target, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
        removedTemps.push(temp.name)
      } catch (error) {
        const code = errorCodeOf(error)
        if (code !== undefined && LOCKED_ERROR_CODES.has(code)) {
          skippedLocked.push(temp.name)
          logger.warn(`releases retention skipped locked temp directory ${temp.name} (${code})`)
        } else {
          failed.push(temp.name)
          logger.warn(`releases retention failed to remove temp ${temp.name}: ${describeError(error)}`)
        }
      }
    }
  }

  if (removed.length > 0 || removedTemps.length > 0 || skippedLocked.length > 0 || failed.length > 0) {
    logger.info(
      `releases retention finished: kept=${kept.length} removed=${removed.length} removedTemps=${removedTemps.length} skippedLocked=${skippedLocked.length} failed=${failed.length}`,
    )
  }

  return {
    kept,
    removed,
    removedTemps,
    skippedLocked,
    failed,
    ...(abortedForUpdate ? { skippedReason: 'updating' as const } : {}),
  }
}

/** 创建就绪后延迟 60s 首次执行 + 24h 周期兜底的 releases 保留调度器。 */
export function createReleaseRetentionScheduler(
  options: ReleaseRetentionSchedulerOptions,
): ReleaseRetentionScheduler {
  const logger = options.logger ?? silentLogger
  const delayMs = Math.max(0, options.delayMs ?? DEFAULT_RETENTION_INITIAL_DELAY_MS)
  const intervalMs = Math.max(0, options.intervalMs ?? DEFAULT_RETENTION_INTERVAL_MS)

  let initialTimer: ReturnType<typeof setTimeout> | null = null
  let intervalTimer: ReturnType<typeof setInterval> | null = null
  let scheduled = false
  let stopped = false
  let running = false
  let cachedKeep: number | undefined

  const getKeep = (): number => {
    if (cachedKeep === undefined) cachedKeep = resolveEffectiveKeep(options, logger)
    return cachedKeep
  }

  const runNow = async (): Promise<PruneReleasesResult> => {
    if (stopped) return emptyResult('stopped')
    if (running) return emptyResult('already_running')
    running = true
    try {
      return await pruneOldReleases({ ...options, keep: getKeep() })
    } catch (error) {
      logger.warn(`releases retention unexpected error: ${describeError(error)}`)
      return emptyResult()
    } finally {
      running = false
    }
  }

  const schedule = (): void => {
    if (stopped || scheduled) return
    scheduled = true
    if (getKeep() === 0) {
      logger.info(`releases auto-retention disabled (${RELEASES_KEEP_ENV}=0)`)
      return
    }
    initialTimer = setTimeout(() => {
      initialTimer = null
      if (stopped) return
      void runNow()
      if (!stopped && intervalMs > 0) {
        intervalTimer = setInterval(() => {
          if (!stopped) void runNow()
        }, intervalMs)
        intervalTimer.unref?.()
      }
    }, delayMs)
    initialTimer.unref?.()
  }

  const stop = (): void => {
    stopped = true
    if (initialTimer !== null) {
      clearTimeout(initialTimer)
      initialTimer = null
    }
    if (intervalTimer !== null) {
      clearInterval(intervalTimer)
      intervalTimer = null
    }
  }

  return { schedule, stop, runNow }
}
