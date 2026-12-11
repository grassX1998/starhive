import type { Stats } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  type FileHandle,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import {
  FS_CHUNK_BYTES,
  FS_ENTRY_TYPES,
  MAX_EDITABLE_FILE_BYTES,
  MAX_FS_WATCHES_PER_DEVICE,
  type BrokerEvtBody,
  type BrokerReqBody,
  type BrokerResBody,
} from '@starhive/protocol'

import {
  FsError,
  createFsUploadController,
  createFsWatchController,
  hashFile,
  isMissing,
  mapFsError,
  truncMtime,
} from './fsWatcherAndUploads.js'
import { silentLogger, type Logger } from './log.js'
import { expandHome } from './shared/paths.js'

export { FsError }

type FsEntryType = (typeof FS_ENTRY_TYPES)[number]

export interface FsManagerOptions {
  /** 相对路径与 `~` 的展开目标（设备用户 home）。 */
  home: string
  /** 额外禁止 `fs.*` 读写的敏感根目录（如 `<broker-root>/state`）。 */
  deniedRoots?: readonly string[]
  /** fs.changed 事件出口（WS 断线时 sendEvent 自身丢弃，不影响本地状态）。 */
  send: (body: BrokerEvtBody<'fs.changed'>) => void
  logger?: Logger
  /** watch 事件防抖窗口，默认 150ms。 */
  watchDebounceMs?: number
  /** 未提交上传的空闲 TTL，默认 5 分钟。 */
  uploadTtlMs?: number
  /** 单设备同时存在的上传上限，默认 16。 */
  maxUploads?: number
  /** 单设备同时存在的 watch 上限，默认协议常量 64。 */
  maxWatches?: number
  /** 二进制探测读取的头部字节数，默认 8 KiB。 */
  binaryProbeBytes?: number
}

export interface FsManager {
  list(input: BrokerReqBody<'fs.list'>): Promise<BrokerResBody<'fs.list'>>
  stat(input: BrokerReqBody<'fs.stat'>): Promise<BrokerResBody<'fs.stat'>>
  read(input: BrokerReqBody<'fs.read'>): Promise<BrokerResBody<'fs.read'>>
  writeBegin(input: BrokerReqBody<'fs.writeBegin'>): Promise<BrokerResBody<'fs.writeBegin'>>
  writeChunk(input: BrokerReqBody<'fs.writeChunk'>): Promise<void>
  writeCommit(input: BrokerReqBody<'fs.writeCommit'>): Promise<BrokerResBody<'fs.writeCommit'>>
  writeAbort(input: BrokerReqBody<'fs.writeAbort'>): Promise<void>
  mkdir(input: BrokerReqBody<'fs.mkdir'>): Promise<void>
  rename(input: BrokerReqBody<'fs.rename'>): Promise<void>
  delete(input: BrokerReqBody<'fs.delete'>): Promise<void>
  watch(input: BrokerReqBody<'fs.watch'>): Promise<BrokerResBody<'fs.watch'>>
  unwatch(watchId: string): boolean
  /** 断线/停止：关闭全部 watch 并清理未提交上传（不抛错）。 */
  reset(): Promise<void>
  /** 测试与观测用。 */
  activeWatches(): number
  activeUploads(): number
}

const DEFAULT_WATCH_DEBOUNCE_MS = 150
const DEFAULT_UPLOAD_TTL_MS = 5 * 60_000
const DEFAULT_MAX_UPLOADS = 16
const DEFAULT_BINARY_PROBE_BYTES = 8 * 1024

function entryType(stats: Stats): FsEntryType | null {
  if (stats.isSymbolicLink()) return 'symlink'
  if (stats.isDirectory()) return 'dir'
  if (stats.isFile()) return 'file'
  return null
}

async function containsNul(path: string, size: number, probeBytes: number): Promise<boolean> {
  if (size === 0) return false
  const length = Math.min(size, probeBytes)
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    return buffer.subarray(0, bytesRead).includes(0)
  } finally {
    await handle.close()
  }
}

async function readFully(handle: FileHandle, buffer: Buffer, position: number): Promise<number> {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    )
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return offset
}

function compareEntries(a: BrokerResBody<'fs.list'>['entries'][number], b: typeof a): number {
  const aDir = a.type === 'dir' ? 0 : 1
  const bDir = b.type === 'dir' ? 0 : 1
  if (aDir !== bDir) return aDir - bDir
  if (a.name < b.name) return -1
  if (a.name > b.name) return 1
  return 0
}

function isInsideDeniedRoot(deniedRoot: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? deniedRoot.toLowerCase() : deniedRoot
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = relative(normRoot, normCandidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function resolveWithNearestExistingRealpath(target: string): Promise<string> {
  const normalized = resolve(target)
  try {
    return await realpath(normalized)
  } catch {
    // 路径或其末尾段尚未存在时，向上定位最近的已存在祖先并解析其 realpath。
  }
  const trailing: string[] = []
  let current = normalized
  while (true) {
    const parent = dirname(current)
    if (parent === current) return normalized
    trailing.unshift(basename(current))
    current = parent
    try {
      const ancestorReal = await realpath(current)
      return resolve(ancestorReal, ...trailing)
    } catch {
      // 继续向上探测
    }
  }
}

function defaultSensitiveRoots(home: string, extra?: readonly string[]): string[] {
  const roots = [
    resolve(home, '.local', 'share', 'starhive-net'),
    resolve(home, '.local', 'share', 'starhive-broker2', 'state'),
    resolve(home, '.config', 'starhive-hub'),
    ...(extra ?? []).filter(r => r.trim().length > 0).map(r => resolve(r)),
  ]
  return [...new Set(roots)]
}

/**
 * broker 侧文件系统服务：以 broker 用户身份读写设备文件。
 *
 * - 写入采用同目录临时文件 + 原子 rename，保留已有文件的权限位（生产 UMask=0077 下
 *   新建文件仍由 umask 决定）。
 * - sha256 只对 ≤ MAX_EDITABLE_FILE_BYTES 的常规文件计算，避免大文件阻塞事件循环。
 * - watch 首版监听单个路径（文件或目录），150ms 防抖后推送 fs.changed。
 * - 基于 realpath 强制屏蔽 `<broker-root>/state`、`~/.local/share/starhive-net` 等敏感目录。
 */
export function createFsManager(options: FsManagerOptions): FsManager {
  const home = options.home
  const logger = options.logger ?? silentLogger
  const watchDebounceMs = Math.max(0, Math.trunc(options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS))
  const uploadTtlMs = Math.max(1, Math.trunc(options.uploadTtlMs ?? DEFAULT_UPLOAD_TTL_MS))
  const maxUploads = Math.max(1, Math.trunc(options.maxUploads ?? DEFAULT_MAX_UPLOADS))
  const maxWatches = Math.max(1, Math.trunc(options.maxWatches ?? MAX_FS_WATCHES_PER_DEVICE))
  const binaryProbeBytes = Math.max(1, Math.trunc(options.binaryProbeBytes ?? DEFAULT_BINARY_PROBE_BYTES))
  const deniedRoots = defaultSensitiveRoots(home, options.deniedRoots)

  function resolvePath(input: string): string {
    const expanded = expandHome(input, home)
    return isAbsolute(expanded) ? resolve(expanded) : resolve(home, expanded)
  }

  async function assertPathAllowed(
    target: string,
    opts?: { forbidAncestors?: boolean },
  ): Promise<void> {
    const lexical = resolve(target)
    const canonical = await resolveWithNearestExistingRealpath(lexical)
    const forbidAncestors = opts?.forbidAncestors === true
    for (const root of deniedRoots) {
      if (isInsideDeniedRoot(root, lexical) || isInsideDeniedRoot(root, canonical)) {
        throw new FsError('UNAUTHORIZED', '禁止访问受保护的系统敏感目录')
      }
      const rootReal = await resolveWithNearestExistingRealpath(root)
      if (
        rootReal !== root &&
        (isInsideDeniedRoot(rootReal, lexical) || isInsideDeniedRoot(rootReal, canonical))
      ) {
        throw new FsError('UNAUTHORIZED', '禁止访问受保护的系统敏感目录')
      }
      if (
        forbidAncestors &&
        (isInsideDeniedRoot(lexical, root) ||
          isInsideDeniedRoot(canonical, root) ||
          isInsideDeniedRoot(lexical, rootReal) ||
          isInsideDeniedRoot(canonical, rootReal))
      ) {
        throw new FsError('UNAUTHORIZED', '禁止移动或删除包含受保护系统敏感目录的祖先目录')
      }
    }
  }

  const uploadCtrl = createFsUploadController({
    resolvePath,
    assertPathAllowed,
    uploadTtlMs,
    maxUploads,
    logger,
  })
  const watchCtrl = createFsWatchController({
    resolvePath,
    assertPathAllowed,
    send: options.send,
    watchDebounceMs,
    maxWatches,
    logger,
  })

  async function list(input: BrokerReqBody<'fs.list'>): Promise<BrokerResBody<'fs.list'>> {
    const target = resolvePath(input.path)
    await assertPathAllowed(target)
    let dirents
    try {
      dirents = await readdir(target, { withFileTypes: true })
    } catch (error) {
      throw mapFsError(error, target)
    }

    const entries: BrokerResBody<'fs.list'>['entries'] = []
    for (const dirent of dirents) {
      const full = join(target, dirent.name)
      let stats: Stats
      try {
        stats = await lstat(full)
      } catch (error) {
        if (isMissing(error)) continue
        throw mapFsError(error, full)
      }
      const type = entryType(stats)
      if (type === null) continue
      entries.push({
        name: dirent.name,
        type,
        size: stats.size,
        mtimeMs: truncMtime(stats.mtimeMs),
      })
    }
    entries.sort(compareEntries)
    return { entries }
  }

  async function statPath(input: BrokerReqBody<'fs.stat'>): Promise<BrokerResBody<'fs.stat'>> {
    const target = resolvePath(input.path)
    await assertPathAllowed(target)
    let stats: Stats
    try {
      stats = await lstat(target)
    } catch (error) {
      throw mapFsError(error, target)
    }
    const type = entryType(stats)
    if (type === null) throw new FsError('BAD_REQUEST', `不支持的文件类型：${target}`)

    let isBinary = false
    let sha256: string | undefined
    if (type === 'file') {
      try {
        isBinary = await containsNul(target, stats.size, binaryProbeBytes)
        if (stats.size <= MAX_EDITABLE_FILE_BYTES) sha256 = await hashFile(target)
      } catch (error) {
        throw mapFsError(error, target)
      }
    }

    return {
      type,
      size: stats.size,
      mtimeMs: truncMtime(stats.mtimeMs),
      mode: stats.mode & 0o7777,
      isBinary,
      ...(sha256 !== undefined ? { sha256 } : {}),
    }
  }

  async function readFileChunk(input: BrokerReqBody<'fs.read'>): Promise<BrokerResBody<'fs.read'>> {
    const target = resolvePath(input.path)
    await assertPathAllowed(target)
    let stats: Stats
    try {
      stats = await stat(target)
    } catch (error) {
      throw mapFsError(error, target)
    }
    if (!stats.isFile()) throw new FsError('BAD_REQUEST', `不是常规文件：${target}`)

    const totalSize = stats.size
    const start = Math.min(input.offset ?? 0, totalSize)
    const requested = Math.min(input.length ?? FS_CHUNK_BYTES, FS_CHUNK_BYTES)
    const length = Math.max(0, Math.min(requested, totalSize - start))
    const buffer = Buffer.alloc(length)
    let bytesRead = 0
    if (length > 0) {
      let handle: FileHandle
      try {
        handle = await open(target, 'r')
      } catch (error) {
        throw mapFsError(error, target)
      }
      try {
        bytesRead = await readFully(handle, buffer, start)
      } catch (error) {
        throw mapFsError(error, target)
      } finally {
        await handle.close().catch(() => undefined)
      }
    }

    return {
      data: buffer.subarray(0, bytesRead).toString('base64'),
      eof: start + bytesRead >= totalSize,
      totalSize,
    }
  }

  async function makeDir(input: BrokerReqBody<'fs.mkdir'>): Promise<void> {
    const target = resolvePath(input.path)
    await assertPathAllowed(target)
    try {
      await mkdir(target, { recursive: input.recursive === true })
    } catch (error) {
      throw mapFsError(error, target)
    }
  }

  async function renamePath(input: BrokerReqBody<'fs.rename'>): Promise<void> {
    const from = resolvePath(input.from)
    const to = resolvePath(input.to)
    await assertPathAllowed(from, { forbidAncestors: true })
    await assertPathAllowed(to)
    try {
      await rename(from, to)
    } catch (error) {
      throw mapFsError(error, from)
    }
  }

  async function deletePath(input: BrokerReqBody<'fs.delete'>): Promise<void> {
    const target = resolvePath(input.path)
    await assertPathAllowed(target, { forbidAncestors: true })
    let stats: Stats
    try {
      stats = await lstat(target)
    } catch (error) {
      throw mapFsError(error, target)
    }
    try {
      if (stats.isDirectory() && input.recursive !== true) {
        await rmdir(target)
      } else {
        await rm(target, { recursive: input.recursive === true, force: false })
      }
    } catch (error) {
      throw mapFsError(error, target)
    }
  }

  async function reset(): Promise<void> {
    watchCtrl.reset()
    await uploadCtrl.reset()
  }

  return {
    list,
    stat: statPath,
    read: readFileChunk,
    writeBegin: uploadCtrl.writeBegin,
    writeChunk: uploadCtrl.writeChunk,
    writeCommit: uploadCtrl.writeCommit,
    writeAbort: uploadCtrl.writeAbort,
    mkdir: makeDir,
    rename: renamePath,
    delete: deletePath,
    watch: watchCtrl.watch,
    unwatch: watchCtrl.unwatch,
    reset,
    activeWatches: watchCtrl.activeCount,
    activeUploads: uploadCtrl.activeCount,
  }
}
