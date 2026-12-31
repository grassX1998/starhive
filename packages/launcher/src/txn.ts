/**
 * Transaction helpers shared by the launcher and by gateway/broker releases.
 *
 * This module is pure node: it only touches the filesystem under `<root>/state`
 * and the single `<root>/current` symlink. Business processes use it to prepare
 * a switch, publish the switched transaction, notify readiness and read the
 * previous transaction result on startup.
 *
 * All durable writes follow the same rule (docs/architecture.md §3):
 * write temp file -> fsync -> rename -> fsync directory.
 */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

export const TXN_PHASES = [
  'prepared',
  'switched',
  'confirming',
  'committed',
  'rolling_back',
  'rolled_back',
  'halted',
] as const

export type TxnPhase = (typeof TXN_PHASES)[number]

/** Phases representing an in-flight update transaction that must not be overwritten. */
export const IN_FLIGHT_TXN_PHASES = [
  'prepared',
  'switched',
  'confirming',
  'rolling_back',
] as const

export function isInFlightTxnPhase(phase: TxnPhase): boolean {
  return (IN_FLIGHT_TXN_PHASES as readonly string[]).includes(phase)
}

/** Shape of `<root>/state/update-txn.json`. */
export interface UpdateTxn {
  txnId: string
  /** Version reference recorded before the switch, e.g. `releases/v1-abcd1234`; null if unknown. */
  from: string | null
  /** Version reference that the transaction switches to, e.g. `releases/v2-efgh5678`; null only for a synthetic halted record. */
  to: string | null
  phase: TxnPhase
  /** Launcher generation that owns this transaction. */
  gen: number
  startedAt: string
  updatedAt?: string
  meta?: Record<string, unknown>
  /** Present on halted records (and useful on rolled_back records). */
  reason?: string
}

/** Thrown when the transaction file exists but cannot be parsed or validated. */
export class TxnCorruptError extends Error {
  override readonly name = 'TxnCorruptError'

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
  }
}

/** Thrown when attempting to overwrite an in-flight update transaction. */
export class TxnInProgressError extends Error {
  override readonly name = 'TxnInProgressError'
  readonly existing: UpdateTxn

  constructor(existing: UpdateTxn, message?: string) {
    super(
      message ??
        `update transaction ${existing.txnId} is still in progress (phase=${existing.phase})`,
    )
    this.existing = existing
  }
}

export interface PrepareSwitchOptions {
  root: string
  from: string | null
  to: string
  txnId: string
  meta?: Record<string, unknown>
  /** Defaults to `STARHIVE_LAUNCH_GEN` or 0. */
  gen?: number
}

export interface SwitchCurrentOptions {
  root: string
  from?: string | null
  to: string
  txnId?: string
  meta?: Record<string, unknown>
  gen?: number
}

export interface AtomicWriteOptions {
  /** File mode for newly created temp files. Default 0o644. */
  mode?: number
  /** 测试注入平台（默认 process.platform）。 */
  platform?: NodeJS.Platform
  /** 测试注入 renameSync 实现。 */
  renameSyncImpl?: typeof renameSync
}

/** `<root>/state` */
export function stateDir(root: string): string {
  return path.join(path.resolve(root), 'state')
}

/** `<root>/state/update-txn.json` */
export function txnPath(root: string): string {
  return path.join(stateDir(root), 'update-txn.json')
}

/** `<root>/state/update-log.jsonl` */
export function updateLogPath(root: string): string {
  return path.join(stateDir(root), 'update-log.jsonl')
}

/** `<root>/current` */
export function currentLink(root: string): string {
  return path.join(path.resolve(root), 'current')
}

/** `<root>/state/current-release.txt`（Windows 切链双保险回退指针文件）。 */
export function currentPointerPath(root: string): string {
  return path.join(stateDir(root), 'current-release.txt')
}

/** `<root>/releases` */
export function releasesDir(root: string): string {
  return path.join(path.resolve(root), 'releases')
}

/** Absolute path of a version reference (`releases/v1-x` or an absolute path), normalized without trailing slash. */
export function releasePath(root: string, ref: string): string {
  const cleaned = ref.replace(/[\\/]+$/, '')
  const normalized = cleaned.length > 0 ? cleaned : ref
  return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(root, normalized)
}

/**
 * Symlink target for `current`: relative to root when possible so the whole
 * root directory stays relocatable.
 */
export function toLinkTarget(root: string, ref: string): string {
  const abs = releasePath(root, ref)
  const rel = path.relative(path.resolve(root), abs)
  if (rel === '') return '.'
  if (rel.startsWith('..') || path.isAbsolute(rel)) return abs
  return rel.split(path.sep).join('/')
}

/** Raw target of `<root>/current`, falling back to `<root>/state/current-release.txt` on Windows/junction failures. */
export function getCurrentRef(root: string): string | null {
  try {
    const raw = readlinkSync(currentLink(root))
    return raw.replace(/[\\/]+$/, '') || raw
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'EINVAL') throw error
  }
  try {
    const raw = readFileSync(currentPointerPath(root), 'utf8').trim()
    return raw.length > 0 ? raw : null
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    throw error
  }
}

/** Absolute (not realpath-resolved) release directory currently pointed to. */
export function currentReleasePath(root: string): string | null {
  const ref = getCurrentRef(root)
  return ref === null ? null : releasePath(root, ref)
}

/** Whether two version references resolve to the same directory under root. */
export function sameRelease(
  root: string,
  a: string | null,
  b: string | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (a === null || b === null) return a === b
  const pa = releasePath(root, a)
  const pb = releasePath(root, b)
  return platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb
}

/** fsync a directory; tolerate filesystems (and Windows, where opening a dir throws EPERM) that reject directory fsync. */
function fsyncDir(dir: string): void {
  if (process.platform === 'win32') return
  let fd: number | undefined
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (
      code !== 'EINVAL' &&
      code !== 'ENOTSUP' &&
      code !== 'EBADF' &&
      code !== 'EISDIR' &&
      code !== 'EPERM' &&
      code !== 'EACCES'
    ) {
      throw error
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function removeLinkEntry(targetPath: string, platform: NodeJS.Platform): void {
  if (platform === 'win32') {
    try {
      rmdirSync(targetPath)
      return
    } catch {
      // fall through to unlinkSync for non-directory links
    }
  }
  unlinkSync(targetPath)
}

function tempName(target: string): string {
  const dir = path.dirname(target)
  const base = path.basename(target)
  return path.join(dir, `.${base}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
}

const WIN_TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const WIN_RENAME_RETRY_DELAYS_MS = [15, 30, 60, 100, 150, 200] as const

function syncWaitMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Windows 上目标文件或 NTFS Junction 被杀毒软件/并发读取短暂占用时，renameSync 会抛瞬态 EPERM/EACCES/EBUSY。
 * 仅在 win32 且命中瞬态错误码时短退避重试，避免 launcher/updater 事务写入意外失败。
 */
export function renameWithWinRetrySync(
  from: string,
  to: string,
  platform: NodeJS.Platform = process.platform,
  renameImpl: typeof renameSync = renameSync,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameImpl(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const delay = WIN_RENAME_RETRY_DELAYS_MS[attempt]
      if (platform !== 'win32' || code === undefined || !WIN_TRANSIENT_RENAME_CODES.has(code) || delay === undefined) {
        throw error
      }
      syncWaitMs(delay)
    }
  }
}

/**
 * Durable single-file write: temp file -> fsync file -> rename -> fsync dir.
 */
export function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const dir = path.dirname(filePath)
  const platform = options.platform ?? process.platform
  const renameImpl = options.renameSyncImpl ?? renameSync
  mkdirSync(dir, { recursive: true })
  const tmp = tempName(filePath)
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'wx', options.mode ?? 0o644)
    writeFileSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameWithWinRetrySync(tmp, filePath, platform, renameImpl)
    fsyncDir(dir)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // best effort
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      // best effort
    }
    throw error
  }
}

/**
 * Atomically replace a symlink (POSIX) or NTFS Junction (Windows, no Administrator required).
 * On Windows, directory junctions require absolute targets and cannot be overwritten in-place
 * by renameSync, so we perform a safe swap with backup rollback.
 */
export function atomicSymlink(
  target: string,
  linkPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const dir = path.dirname(linkPath)
  mkdirSync(dir, { recursive: true })
  const tmp = tempName(linkPath)
  const symlinkType = platform === 'win32' ? 'junction' : undefined
  const linkTarget =
    platform === 'win32' && !path.isAbsolute(target) ? path.resolve(dir, target) : target

  try {
    if (symlinkType !== undefined) {
      symlinkSync(linkTarget, tmp, symlinkType)
    } else {
      symlinkSync(linkTarget, tmp)
    }
    try {
      renameSync(tmp, linkPath)
    } catch (renameErr) {
      if (platform !== 'win32') throw renameErr
      // Windows NTFS Junction 无法直接 rename 覆盖已有目录联接：先移走旧联接再切入新联接，失败回滚。
      const backup = tempName(`${linkPath}.old`)
      let movedOld = false
      try {
        renameWithWinRetrySync(linkPath, backup, platform)
        movedOld = true
      } catch (oldErr) {
        if ((oldErr as NodeJS.ErrnoException).code !== 'ENOENT') throw oldErr
      }
      try {
        renameWithWinRetrySync(tmp, linkPath, platform)
        if (movedOld) {
          try {
            removeLinkEntry(backup, platform)
          } catch {
            // best effort
          }
        }
      } catch (swapErr) {
        if (movedOld) {
          try {
            renameWithWinRetrySync(backup, linkPath, platform)
          } catch {
            // best effort rollback
          }
        }
        throw swapErr
      }
    }
    fsyncDir(dir)
  } catch (error) {
    try {
      removeLinkEntry(tmp, platform)
    } catch {
      // best effort
    }
    throw error
  }
}

/**
 * Update `<root>/current` symlink/junction AND persist the fallback pointer file
 * `<root>/state/current-release.txt` so Windows nodes never lose track of `current`.
 */
export function setCurrentLink(
  root: string,
  ref: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const relTarget = toLinkTarget(root, ref)
  atomicSymlink(relTarget, currentLink(root), platform)
  atomicWriteFile(currentPointerPath(root), `${relTarget}\n`, { mode: 0o644 })
}

function assertUpdateTxn(value: unknown): asserts value is UpdateTxn {
  if (typeof value !== 'object' || value === null) {
    throw new TxnCorruptError('transaction is not an object')
  }
  const record = value as Record<string, unknown>
  if (typeof record.txnId !== 'string' || record.txnId === '') {
    throw new TxnCorruptError('transaction.txnId must be a non-empty string')
  }
  if (record.from !== null && typeof record.from !== 'string') {
    throw new TxnCorruptError('transaction.from must be a string or null')
  }
  if (record.to !== null && typeof record.to !== 'string') {
    throw new TxnCorruptError('transaction.to must be a string or null')
  }
  if (typeof record.phase !== 'string' || !(TXN_PHASES as readonly string[]).includes(record.phase)) {
    throw new TxnCorruptError(`transaction.phase is invalid: ${String(record.phase)}`)
  }
  if (typeof record.gen !== 'number' || !Number.isFinite(record.gen) || record.gen < 0) {
    throw new TxnCorruptError('transaction.gen must be a non-negative number')
  }
  if (typeof record.startedAt !== 'string' || record.startedAt === '') {
    throw new TxnCorruptError('transaction.startedAt must be a non-empty string')
  }
  if (record.updatedAt !== undefined && typeof record.updatedAt !== 'string') {
    throw new TxnCorruptError('transaction.updatedAt must be a string')
  }
  if (record.reason !== undefined && typeof record.reason !== 'string') {
    throw new TxnCorruptError('transaction.reason must be a string')
  }
  if (
    record.meta !== undefined &&
    (typeof record.meta !== 'object' || record.meta === null || Array.isArray(record.meta))
  ) {
    throw new TxnCorruptError('transaction.meta must be an object')
  }
}

/**
 * Read the transaction file. Returns null when it does not exist; throws
 * TxnCorruptError when present but invalid.
 */
export function readTxn(root: string): UpdateTxn | null {
  const file = txnPath(root)
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new TxnCorruptError(`cannot parse ${file}`, { cause: error })
  }
  assertUpdateTxn(parsed)
  return parsed
}

/** Validate and durably write the transaction. Sets `updatedAt`. */
export function writeTxn(root: string, txn: UpdateTxn): UpdateTxn {
  assertUpdateTxn(txn)
  const next: UpdateTxn = { ...txn, updatedAt: new Date().toISOString() }
  atomicWriteFile(txnPath(root), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return next
}

/** Last transaction result, for the old version to report after a rollback. */
export function readLastResult(root: string): UpdateTxn | null {
  return readTxn(root)
}

function resolveGen(gen: number | undefined): number {
  if (gen !== undefined && Number.isInteger(gen) && gen >= 0) return gen
  const fromEnv = Number.parseInt(process.env.STARHIVE_LAUNCH_GEN ?? '', 10)
  return Number.isInteger(fromEnv) && fromEnv >= 0 ? fromEnv : 0
}

/**
 * Write phase=prepared. The caller has already extracted `to` and completed
 * self-checks; it must then call switchCurrent and exit(75).
 */
export function prepareSwitch(options: PrepareSwitchOptions): UpdateTxn {
  if (!options.txnId) throw new Error('prepareSwitch requires a non-empty txnId')
  const existing = readTxn(options.root)
  if (existing !== null && isInFlightTxnPhase(existing.phase)) {
    throw new TxnInProgressError(existing)
  }
  const startedAt = new Date().toISOString()
  const txn: UpdateTxn = {
    txnId: options.txnId,
    from: options.from,
    to: options.to,
    phase: 'prepared',
    gen: resolveGen(options.gen),
    startedAt,
  }
  if (options.meta !== undefined) txn.meta = options.meta
  return writeTxn(options.root, txn)
}

/**
 * Atomically point `<root>/current` at `to`, then write phase=switched.
 * The caller must immediately `process.exit(75)`; the launcher relaunches
 * current and starts the confirmation window.
 */
export function switchCurrent(options: SwitchCurrentOptions): UpdateTxn {
  const toAbs = releasePath(options.root, options.to)
  let isDirectory = false
  try {
    isDirectory = statSync(toAbs).isDirectory()
  } catch {
    isDirectory = false
  }
  if (!isDirectory) {
    throw new Error(`switchCurrent target is not a directory: ${toAbs}`)
  }
  const existing = readTxn(options.root)
  const txnId = options.txnId ?? existing?.txnId
  if (!txnId) throw new Error('switchCurrent requires a txnId when no transaction exists')
  if (
    existing !== null &&
    (existing.phase === 'confirming' ||
      existing.phase === 'rolling_back' ||
      (existing.phase === 'switched' && existing.txnId !== txnId))
  ) {
    throw new TxnInProgressError(existing)
  }
  const from = options.from !== undefined ? options.from : (existing?.from ?? null)
  const gen = options.gen !== undefined ? resolveGen(options.gen) : (existing?.gen ?? resolveGen(undefined))
  const startedAt = existing?.txnId === txnId ? existing.startedAt : new Date().toISOString()
  const txn: UpdateTxn = {
    txnId,
    from,
    to: options.to,
    phase: 'switched',
    gen,
    startedAt,
  }
  const meta = options.meta ?? existing?.meta
  if (meta !== undefined) txn.meta = meta

  const prevRef = getCurrentRef(options.root) ?? from
  setCurrentLink(options.root, options.to)
  try {
    return writeTxn(options.root, txn)
  } catch (error) {
    if (prevRef !== null) {
      try {
        setCurrentLink(options.root, prevRef)
      } catch {
        // best effort rollback
      }
    }
    throw error
  }
}

/**
 * Send `{type:'ready',gen}` over the launcher IPC channel. Returns false when
 * the process was not started by the launcher.
 */
export function notifyReady(gen: number): boolean {
  if (typeof process.send !== 'function' || !process.connected) return false
  try {
    process.send({ type: 'ready', gen })
    return true
  } catch {
    return false
  }
}

/**
 * Send `{type:'exiting',gen,code,txnId?}` over the launcher IPC channel so the
 * launcher can arm its exit grace watchdog immediately. Returns false when
 * detached or IPC delivery fails (never throws).
 */
export function notifyExiting(gen: number, code: number, txnId?: string): boolean {
  if (typeof process.send !== 'function' || !process.connected) return false
  try {
    process.send({
      type: 'exiting',
      gen,
      code,
      ...(txnId !== undefined ? { txnId } : {}),
    })
    return true
  } catch {
    return false
  }
}
