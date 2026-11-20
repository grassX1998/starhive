import { createHash, randomUUID, type Hash } from 'node:crypto'
import { createReadStream, watch, type FSWatcher, type Stats } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import {
  FS_CHANGE_KINDS,
  FS_CHUNK_BYTES,
  FS_ENTRY_TYPES,
  MAX_EDITABLE_FILE_BYTES,
  MAX_FS_WATCHES_PER_DEVICE,
  type BrokerEvtBody,
  type BrokerReqBody,
  type BrokerResBody,
  type ErrorCode,
} from '@starhive/protocol'

import { silentLogger, type Logger } from './log.js'

type FsEntryType = (typeof FS_ENTRY_TYPES)[number]
type FsChangeKind = (typeof FS_CHANGE_KINDS)[number]

/** fs.* 操作失败：`code` 直接作为 res 帧 error.code。 */
export class FsError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'FsError'
    this.code = code
  }
}

export interface FsManagerOptions {
  /** 相对路径与 `~` 的展开目标（设备用户 home）。 */
  home: string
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

interface UploadRecord {
  id: string
  path: string
  baseSha256: string | null
  size: number
  written: number
  tempPath: string
  handle: FileHandle
  handleClosed: boolean
  hash: Hash
  timer: NodeJS.Timeout | null
}

interface WatchRecord {
  id: string
  targetPath: string
  isDirectory: boolean
  /** 文件监听时只接受该文件名的目录事件；目录监听为 null。 */
  fileName: string | null
  watcher: FSWatcher
  timer: NodeJS.Timeout | null
  /** path → 最近一次原生事件类型；同一防抖窗口内按路径合并。 */
  pending: Map<string, 'change' | 'rename'>
  /** 上次推送时已存在（且已被报告）的路径集合。 */
  known: Set<string>
}

function truncMtime(value: number): number {
  return Math.max(0, Math.trunc(value))
}

function entryType(stats: Stats): FsEntryType | null {
  if (stats.isSymbolicLink()) return 'symlink'
  if (stats.isDirectory()) return 'dir'
  if (stats.isFile()) return 'file'
  return null
}

function errorCodeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code
}

function isMissing(error: unknown): boolean {
  const code = errorCodeOf(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Node 错误 → 明确的协议错误；INTERNAL 只保留原始 message。 */
function mapFsError(error: unknown, target?: string): FsError {
  if (error instanceof FsError) return error
  const err = error as NodeJS.ErrnoException
  const suffix = target === undefined ? '' : `：${target}`
  switch (err.code) {
    case 'ENOENT':
      return new FsError('NOT_FOUND', `路径不存在${suffix}`)
    case 'ENOTDIR':
      return new FsError('BAD_REQUEST', `不是目录${suffix}`)
    case 'EISDIR':
      return new FsError('BAD_REQUEST', `目标是目录${suffix}`)
    case 'EEXIST':
      return new FsError('CONFLICT', `路径已存在${suffix}`)
    case 'ENOTEMPTY':
      return new FsError('CONFLICT', `目录非空${suffix}`)
    case 'EACCES':
    case 'EPERM':
      return new FsError('BAD_REQUEST', `权限不足${suffix}`)
    case 'ENOSPC':
      return new FsError('SERVICE_UNAVAILABLE', '磁盘空间不足')
    case 'ENAMETOOLONG':
      return new FsError('BAD_REQUEST', '路径过长')
    case 'ELOOP':
      return new FsError('BAD_REQUEST', `符号链接循环${suffix}`)
    default:
      return new FsError('INTERNAL', err.message !== undefined ? err.message : String(error))
  }
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolvePromise(hash.digest('hex')))
  })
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

async function writeFully(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    )
    if (bytesWritten <= 0) throw new FsError('INTERNAL', '写入临时文件失败')
    offset += bytesWritten
  }
}

function compareEntries(a: BrokerResBody<'fs.list'>['entries'][number], b: typeof a): number {
  const aDir = a.type === 'dir' ? 0 : 1
  const bDir = b.type === 'dir' ? 0 : 1
  if (aDir !== bDir) return aDir - bDir
  if (a.name < b.name) return -1
  if (a.name > b.name) return 1
  return 0
}

/**
 * broker 侧文件系统服务：以 broker 用户身份读写设备文件。
 *
 * - 写入采用同目录临时文件 + 原子 rename，保留已有文件的权限位（生产 UMask=0077 下
 *   新建文件仍由 umask 决定）。
 * - sha256 只对 ≤ MAX_EDITABLE_FILE_BYTES 的常规文件计算，避免大文件阻塞事件循环。
 * - watch 首版监听单个路径（文件或目录），150ms 防抖后推送 fs.changed。
 */
export function createFsManager(options: FsManagerOptions): FsManager {
  const home = options.home
  const send = options.send
  const logger = options.logger ?? silentLogger
  const watchDebounceMs = Math.max(0, Math.trunc(options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS))
  const uploadTtlMs = Math.max(1, Math.trunc(options.uploadTtlMs ?? DEFAULT_UPLOAD_TTL_MS))
  const maxUploads = Math.max(1, Math.trunc(options.maxUploads ?? DEFAULT_MAX_UPLOADS))
  const maxWatches = Math.max(1, Math.trunc(options.maxWatches ?? MAX_FS_WATCHES_PER_DEVICE))
  const binaryProbeBytes = Math.max(1, Math.trunc(options.binaryProbeBytes ?? DEFAULT_BINARY_PROBE_BYTES))

  const uploads = new Map<string, UploadRecord>()
  const watches = new Map<string, WatchRecord>()

  function resolvePath(input: string): string {
    if (input === '~') return home
    if (input.startsWith('~/')) return resolve(home, input.slice(2))
    return isAbsolute(input) ? input : resolve(home, input)
  }

  // -------------------------------------------------------------------------
  // 上传（fs.writeBegin/writeChunk/writeCommit/writeAbort）
  // -------------------------------------------------------------------------

  function clearUploadTimer(record: UploadRecord): void {
    if (record.timer !== null) {
      clearTimeout(record.timer)
      record.timer = null
    }
  }

  async function discardUpload(record: UploadRecord): Promise<void> {
    uploads.delete(record.id)
    clearUploadTimer(record)
    if (!record.handleClosed) {
      record.handleClosed = true
      try {
        await record.handle.close()
      } catch (error) {
        logger.debug(`fs upload close failed: ${(error as Error).message}`)
      }
    }
    try {
      await unlink(record.tempPath)
    } catch (error) {
      if (!isMissing(error)) logger.warn(`fs upload temp cleanup failed: ${(error as Error).message}`)
    }
  }

  function touchUpload(record: UploadRecord): void {
    clearUploadTimer(record)
    record.timer = setTimeout(() => {
      record.timer = null
      void discardUpload(record).catch(error => {
        logger.warn(`fs upload ttl cleanup failed: ${(error as Error).message}`)
      })
    }, uploadTtlMs)
    record.timer.unref?.()
  }

  async function resolveWriteTarget(
    target: string,
  ): Promise<{ path: string; stats: Stats | null }> {
    let first: Stats
    try {
      first = await lstat(target)
    } catch (error) {
      if (isMissing(error)) return { path: target, stats: null }
      throw mapFsError(error, target)
    }
    if (!first.isSymbolicLink()) return { path: target, stats: first }
    try {
      const real = await realpath(target)
      return { path: real, stats: await stat(real) }
    } catch (error) {
      if (isMissing(error)) return { path: target, stats: first }
      throw mapFsError(error, target)
    }
  }

  async function writeBegin(
    input: BrokerReqBody<'fs.writeBegin'>,
  ): Promise<BrokerResBody<'fs.writeBegin'>> {
    if (uploads.size >= maxUploads) {
      throw new FsError('SERVICE_UNAVAILABLE', '同时进行的保存过多，请稍后重试')
    }
    const requested = resolvePath(input.path)
    const target = await resolveWriteTarget(requested)
    if (target.stats !== null && target.stats.isDirectory()) {
      throw new FsError('BAD_REQUEST', `目标是目录：${requested}`)
    }

    const uploadId = `u-${randomUUID()}`
    const tempPath = join(dirname(target.path), `.starhive-upload-${uploadId}.tmp`)
    let handle: FileHandle
    try {
      handle = await open(tempPath, 'wx', 0o600)
    } catch (error) {
      throw mapFsError(error, dirname(target.path))
    }

    const record: UploadRecord = {
      id: uploadId,
      path: target.path,
      baseSha256: input.baseSha256,
      size: input.size,
      written: 0,
      tempPath,
      handle,
      handleClosed: false,
      hash: createHash('sha256'),
      timer: null,
    }
    uploads.set(uploadId, record)
    touchUpload(record)
    return { uploadId }
  }

  async function writeChunk(input: BrokerReqBody<'fs.writeChunk'>): Promise<void> {
    const record = uploads.get(input.uploadId)
    if (record === undefined) throw new FsError('NOT_FOUND', `上传已失效：${input.uploadId}`)
    if (input.offset !== record.written) {
      throw new FsError('BAD_REQUEST', '分块顺序错误（offset 必须等于已写入字节数）')
    }
    const data = Buffer.from(input.data, 'base64')
    if (record.written + data.byteLength > record.size) {
      throw new FsError('BAD_REQUEST', '写入超过声明的大小')
    }
    try {
      await writeFully(record.handle, data, record.written)
    } catch (error) {
      await discardUpload(record)
      throw mapFsError(error, record.tempPath)
    }
    record.written += data.byteLength
    record.hash.update(data)
    touchUpload(record)
  }

  async function writeCommit(
    input: BrokerReqBody<'fs.writeCommit'>,
  ): Promise<BrokerResBody<'fs.writeCommit'>> {
    const record = uploads.get(input.uploadId)
    if (record === undefined) throw new FsError('NOT_FOUND', `上传已失效：${input.uploadId}`)
    if (record.written !== record.size) {
      throw new FsError('BAD_REQUEST', `上传不完整：${record.written}/${record.size} 字节`)
    }

    let existing: Stats | null
    try {
      existing = await stat(record.path)
    } catch (error) {
      if (isMissing(error)) existing = null
      else {
        await discardUpload(record)
        throw mapFsError(error, record.path)
      }
    }

    if (record.baseSha256 === null) {
      if (existing !== null) {
        await discardUpload(record)
        throw new FsError('CONFLICT', '目标文件已存在，请刷新后重试')
      }
    } else {
      if (existing === null || !existing.isFile() || existing.size > MAX_EDITABLE_FILE_BYTES) {
        await discardUpload(record)
        throw new FsError('CONFLICT', '目标文件已被修改，请刷新后重试')
      }
      let currentSha: string
      try {
        currentSha = await hashFile(record.path)
      } catch (error) {
        await discardUpload(record)
        throw mapFsError(error, record.path)
      }
      if (currentSha !== record.baseSha256) {
        await discardUpload(record)
        throw new FsError('CONFLICT', '目标文件已被修改，请刷新后重试')
      }
    }

    const mode = existing !== null ? existing.mode & 0o7777 : 0o666 & ~process.umask()
    const sha256 = record.hash.digest('hex')
    try {
      await chmod(record.tempPath, mode)
      await record.handle.sync()
      await record.handle.close()
      record.handleClosed = true
      await rename(record.tempPath, record.path)
    } catch (error) {
      await discardUpload(record)
      throw mapFsError(error, record.path)
    }

    uploads.delete(record.id)
    clearUploadTimer(record)

    let stats: Stats
    try {
      stats = await stat(record.path)
    } catch (error) {
      throw mapFsError(error, record.path)
    }
    return { sha256, mtimeMs: truncMtime(stats.mtimeMs) }
  }

  async function writeAbort(input: BrokerReqBody<'fs.writeAbort'>): Promise<void> {
    const record = uploads.get(input.uploadId)
    if (record === undefined) throw new FsError('NOT_FOUND', `上传已失效：${input.uploadId}`)
    await discardUpload(record)
  }

  // -------------------------------------------------------------------------
  // 读取/元信息/目录操作
  // -------------------------------------------------------------------------

  async function list(input: BrokerReqBody<'fs.list'>): Promise<BrokerResBody<'fs.list'>> {
    const target = resolvePath(input.path)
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
        // 列目录期间被删除的条目直接跳过。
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
    try {
      await mkdir(target, { recursive: input.recursive === true })
    } catch (error) {
      throw mapFsError(error, target)
    }
  }

  async function renamePath(input: BrokerReqBody<'fs.rename'>): Promise<void> {
    const from = resolvePath(input.from)
    const to = resolvePath(input.to)
    try {
      await rename(from, to)
    } catch (error) {
      throw mapFsError(error, from)
    }
  }

  async function deletePath(input: BrokerReqBody<'fs.delete'>): Promise<void> {
    const target = resolvePath(input.path)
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

  // -------------------------------------------------------------------------
  // watch
  // -------------------------------------------------------------------------

  function closeWatch(record: WatchRecord): void {
    if (record.timer !== null) {
      clearTimeout(record.timer)
      record.timer = null
    }
    record.pending.clear()
    watches.delete(record.id)
    try {
      record.watcher.close()
    } catch (error) {
      logger.debug(`fs watch close failed: ${(error as Error).message}`)
    }
  }

  function queueChange(record: WatchRecord, eventType: string, filename: string | null): void {
    if (!watches.has(record.id)) return
    let pathKey: string
    if (record.isDirectory) {
      if (filename === null) return
      pathKey = join(record.targetPath, filename)
    } else {
      // 文件监听挂在父目录上（见 watchPath）；只要目标文件名的事件。
      if (filename !== null && filename !== record.fileName) return
      pathKey = record.targetPath
    }
    const normalized: 'change' | 'rename' = eventType === 'rename' ? 'rename' : 'change'
    const previous = record.pending.get(pathKey)
    if (previous !== 'rename') record.pending.set(pathKey, normalized)

    if (record.timer !== null) clearTimeout(record.timer)
    record.timer = setTimeout(() => {
      record.timer = null
      void flushWatch(record).catch(error => {
        logger.warn(`fs watch flush failed: ${(error as Error).message}`)
      })
    }, watchDebounceMs)
    record.timer.unref?.()
  }

  async function flushWatch(record: WatchRecord): Promise<void> {
    if (!watches.has(record.id)) return
    const pending = [...record.pending.entries()]
    record.pending.clear()

    for (const [pathKey, eventType] of pending) {
      if (!watches.has(record.id)) return
      let exists = true
      try {
        await lstat(pathKey)
      } catch (error) {
        if (isMissing(error)) exists = false
        else throw mapFsError(error, pathKey)
      }

      let kind: FsChangeKind
      if (!exists) {
        record.known.delete(pathKey)
        kind = 'deleted'
      } else if (!record.known.has(pathKey)) {
        record.known.add(pathKey)
        kind = 'created'
      } else {
        kind = eventType === 'rename' ? 'renamed' : 'modified'
      }
      send({ watchId: record.id, path: pathKey, kind })
    }
  }

  async function watchPath(input: BrokerReqBody<'fs.watch'>): Promise<BrokerResBody<'fs.watch'>> {
    if (watches.size >= maxWatches) {
      throw new FsError('BAD_REQUEST', `监听数量已达上限（${maxWatches}）`)
    }
    const target = resolvePath(input.path)
    let stats: Stats
    try {
      stats = await lstat(target)
    } catch (error) {
      throw mapFsError(error, target)
    }

    const isDirectory = stats.isDirectory()
    // 文件监听挂在父目录上：写入采用临时文件 + rename，直接 watch 文件会随 inode
    // 被替换而失联，之后再被外部修改就收不到事件。父目录监听按文件名过滤即可。
    const watchTarget = isDirectory ? target : dirname(target)
    let watcher: FSWatcher
    try {
      watcher = watch(watchTarget, { persistent: false })
    } catch (error) {
      throw mapFsError(error, target)
    }

    const record: WatchRecord = {
      id: `w-${randomUUID()}`,
      targetPath: target,
      isDirectory,
      fileName: isDirectory ? null : basename(target),
      watcher,
      timer: null,
      pending: new Map(),
      known: new Set(),
    }
    if (isDirectory) {
      try {
        for (const name of await readdir(target)) record.known.add(join(target, name))
      } catch (error) {
        watcher.close()
        throw mapFsError(error, target)
      }
    } else {
      record.known.add(target)
    }

    watcher.on('change', (eventType, filename) => {
      queueChange(record, eventType, filename === null ? null : filename.toString())
    })
    watcher.on('error', error => {
      logger.warn(`fs watch error (${target}): ${error.message}`)
      closeWatch(record)
    })

    watches.set(record.id, record)
    return { watchId: record.id }
  }

  function unwatch(watchId: string): boolean {
    const record = watches.get(watchId)
    if (record === undefined) return false
    closeWatch(record)
    return true
  }

  async function reset(): Promise<void> {
    for (const record of [...watches.values()]) closeWatch(record)
    watches.clear()
    await Promise.all(
      [...uploads.values()].map(record =>
        discardUpload(record).catch(error => {
          logger.warn(`fs upload reset cleanup failed: ${(error as Error).message}`)
        }),
      ),
    )
  }

  return {
    list,
    stat: statPath,
    read: readFileChunk,
    writeBegin,
    writeChunk,
    writeCommit,
    writeAbort,
    mkdir: makeDir,
    rename: renamePath,
    delete: deletePath,
    watch: watchPath,
    unwatch,
    reset,
    activeWatches: () => watches.size,
    activeUploads: () => uploads.size,
  }
}
