import { createHash, randomUUID, type Hash } from 'node:crypto'
import { constants as fsConstants, watch, type FSWatcher, type Stats } from 'node:fs'
import {
  chmod,
  lstat,
  open,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import {
  FS_CHANGE_KINDS,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  type BrokerEvtBody,
  type BrokerReqBody,
  type BrokerResBody,
  type ErrorCode,
  type FsWritePurpose,
} from '@starhive/protocol'

import type { Logger } from './log.js'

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

export function truncMtime(value: number): number {
  return Math.max(0, Math.trunc(value))
}

export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Node 错误 → 明确的协议错误；INTERNAL 只保留原始 message。 */
export function mapFsError(error: unknown, target?: string): FsError {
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

const HASH_OPEN_FLAGS: number | string =
  typeof fsConstants.O_NOFOLLOW === 'number' && fsConstants.O_NOFOLLOW !== 0
    ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    : 'r'

export async function hashFile(path: string): Promise<string> {
  const handle = await open(path, HASH_OPEN_FLAGS)
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
    return hash.digest('hex')
  } finally {
    await handle.close().catch(() => undefined)
  }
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

interface UploadRecord {
  id: string
  path: string
  dirRealpath: string
  baseSha256: string | null
  size: number
  purpose: FsWritePurpose
  maxBytes: number
  written: number
  inFlight: boolean
  tempPath: string
  handle: FileHandle
  handleClosed: boolean
  hash: Hash
  timer: NodeJS.Timeout | null
}

/** 分块上传管理器（fs.writeBegin / writeChunk / writeCommit / writeAbort）。 */
export function createFsUploadController(deps: {
  resolvePath: (input: string) => string
  assertPathAllowed: (target: string) => Promise<void>
  assertAttachmentUploadPath?: (target: string) => Promise<void>
  uploadTtlMs: number
  maxUploads: number
  logger: Logger
}) {
  const {
    resolvePath,
    assertPathAllowed,
    assertAttachmentUploadPath = async () => {
      throw new FsError('UNAUTHORIZED', '附件上传仅允许写入受控附件缓存目录')
    },
    uploadTtlMs,
    maxUploads,
    logger,
  } = deps
  const uploads = new Map<string, UploadRecord>()
  let reservedUploads = 0
  let resetEpoch = 0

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
    const epoch = resetEpoch
    if (uploads.size + reservedUploads >= maxUploads) {
      throw new FsError('SERVICE_UNAVAILABLE', '同时进行的保存过多，请稍后重试')
    }
    reservedUploads += 1
    let committed = false
    try {
      const purpose: FsWritePurpose = input.purpose ?? 'editor'
      const maxBytes =
        purpose === 'attachment' ? MAX_CHAT_ATTACHMENT_BYTES : MAX_EDITABLE_FILE_BYTES
      if (input.size > maxBytes) {
        throw new FsError('BAD_REQUEST', `文件过大（上限 ${maxBytes} 字节）`)
      }

      const requested = resolvePath(input.path)
      await assertPathAllowed(requested)
      if (purpose === 'attachment') {
        await assertAttachmentUploadPath(requested)
      }
      if (epoch !== resetEpoch) throw new FsError('SERVICE_UNAVAILABLE', '会话已关闭')
      const target = await resolveWriteTarget(requested)
      await assertPathAllowed(target.path)
      if (purpose === 'attachment') {
        await assertAttachmentUploadPath(target.path)
      }
      if (epoch !== resetEpoch) throw new FsError('SERVICE_UNAVAILABLE', '会话已关闭')
      if (target.stats !== null && target.stats.isDirectory()) {
        throw new FsError('BAD_REQUEST', `目标是目录：${requested}`)
      }
      let dirRealpath: string
      try {
        dirRealpath = await realpath(dirname(target.path))
      } catch (error) {
        throw mapFsError(error, dirname(target.path))
      }
      if (epoch !== resetEpoch) throw new FsError('SERVICE_UNAVAILABLE', '会话已关闭')

      const uploadId = `u-${randomUUID()}`
      const tempPath = join(dirname(target.path), `.starhive-upload-${uploadId}.tmp`)
      let handle: FileHandle
      try {
        handle = await open(tempPath, 'wx', 0o600)
      } catch (error) {
        throw mapFsError(error, dirname(target.path))
      }

      if (epoch !== resetEpoch) {
        await handle.close().catch(() => undefined)
        await unlink(tempPath).catch(() => undefined)
        throw new FsError('SERVICE_UNAVAILABLE', '会话已关闭')
      }

      const record: UploadRecord = {
        id: uploadId,
        path: target.path,
        dirRealpath,
        baseSha256: input.baseSha256,
        size: input.size,
        purpose,
        maxBytes,
        written: 0,
        inFlight: false,
        tempPath,
        handle,
        handleClosed: false,
        hash: createHash('sha256'),
        timer: null,
      }
      uploads.set(uploadId, record)
      reservedUploads = Math.max(0, reservedUploads - 1)
      committed = true
      touchUpload(record)
      return { uploadId }
    } finally {
      if (!committed && epoch === resetEpoch) {
        reservedUploads = Math.max(0, reservedUploads - 1)
      }
    }
  }

  async function writeChunk(input: BrokerReqBody<'fs.writeChunk'>): Promise<void> {
    const record = uploads.get(input.uploadId)
    if (record === undefined) throw new FsError('NOT_FOUND', `上传已失效：${input.uploadId}`)
    if (record.inFlight) {
      throw new FsError('CONFLICT', '上传分块正在写入，请勿并发调用')
    }
    if (input.offset !== record.written) {
      throw new FsError('BAD_REQUEST', '分块顺序错误（offset 必须等于已写入字节数）')
    }
    const data = Buffer.from(input.data, 'base64')
    if (record.written + data.byteLength > record.size) {
      throw new FsError('BAD_REQUEST', '写入超过声明的大小')
    }
    record.inFlight = true
    try {
      try {
        await writeFully(record.handle, data, record.written)
      } catch (error) {
        await discardUpload(record)
        throw mapFsError(error, record.tempPath)
      }
      if (uploads.get(record.id) !== record) {
        throw new FsError('NOT_FOUND', `上传已失效：${input.uploadId}`)
      }
      record.written += data.byteLength
      record.hash.update(data)
      touchUpload(record)
    } finally {
      record.inFlight = false
    }
  }

  async function lstatNonSymlink(target: string): Promise<Stats | null> {
    let stats: Stats
    try {
      stats = await lstat(target)
    } catch (error) {
      if (isMissing(error)) return null
      throw mapFsError(error, target)
    }
    if (stats.isSymbolicLink()) {
      throw new FsError('CONFLICT', '目标路径已变为符号链接，请刷新后重试')
    }
    return stats
  }

  async function assertDirRealpathUnchanged(record: UploadRecord): Promise<void> {
    let currentDirRealpath: string
    try {
      currentDirRealpath = await realpath(dirname(record.path))
    } catch (error) {
      throw mapFsError(error, dirname(record.path))
    }
    if (currentDirRealpath !== record.dirRealpath) {
      throw new FsError('CONFLICT', '目标目录已变更，请刷新后重试')
    }
  }

  async function writeCommit(
    input: BrokerReqBody<'fs.writeCommit'>,
  ): Promise<BrokerResBody<'fs.writeCommit'>> {
    const record = uploads.get(input.uploadId)
    if (record === undefined) throw new FsError('NOT_FOUND', `上传已失效：${input.uploadId}`)
    if (record.inFlight) {
      throw new FsError('CONFLICT', '上传正在进行中，请勿并发调用')
    }
    if (record.written !== record.size) {
      throw new FsError('BAD_REQUEST', `上传不完整：${record.written}/${record.size} 字节`)
    }
    // 首个 await 前独占移出 uploads 并清除 TTL，防止并发 commit / abort / TTL 竞态导致重复 digest 或误删临时文件。
    uploads.delete(record.id)
    clearUploadTimer(record)
    record.inFlight = true
    try {
      let existing: Stats | null
      try {
        existing = await lstatNonSymlink(record.path)
        await assertPathAllowed(record.path)
        await assertDirRealpathUnchanged(record)
      } catch (error) {
        await discardUpload(record)
        throw mapFsError(error, record.path)
      }

      if (record.baseSha256 === null) {
        if (existing !== null) {
          await discardUpload(record)
          throw new FsError('CONFLICT', '目标文件已存在，请刷新后重试')
        }
      } else {
        if (existing === null || !existing.isFile() || existing.size > record.maxBytes) {
          await discardUpload(record)
          throw new FsError('CONFLICT', '目标文件已被修改，请刷新后重试')
        }
        let currentSha: string
        try {
          currentSha = await hashFile(record.path)
        } catch (error) {
          await discardUpload(record)
          if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
            throw new FsError('CONFLICT', '目标路径已变为符号链接，请刷新后重试')
          }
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
        await lstatNonSymlink(record.path)
        await assertDirRealpathUnchanged(record)
        await rename(record.tempPath, record.path)
      } catch (error) {
        await discardUpload(record)
        throw mapFsError(error, record.path)
      }

      let stats: Stats
      try {
        stats = await stat(record.path)
      } catch (error) {
        throw mapFsError(error, record.path)
      }
      return { sha256, mtimeMs: truncMtime(stats.mtimeMs) }
    } finally {
      record.inFlight = false
    }
  }

  async function writeAbort(input: BrokerReqBody<'fs.writeAbort'>): Promise<void> {
    const record = uploads.get(input.uploadId)
    if (record === undefined) throw new FsError('NOT_FOUND', `上传已失效：${input.uploadId}`)
    await discardUpload(record)
  }

  async function reset(): Promise<void> {
    resetEpoch += 1
    reservedUploads = 0
    await Promise.all(
      [...uploads.values()].map(record =>
        discardUpload(record).catch(error => {
          logger.warn(`fs upload reset cleanup failed: ${(error as Error).message}`)
        }),
      ),
    )
  }

  return {
    writeBegin,
    writeChunk,
    writeCommit,
    writeAbort,
    reset,
    activeCount: () => uploads.size,
  }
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

/** 单路径防抖文件监听控制器（fs.watch / unwatch）。 */
export function createFsWatchController(deps: {
  resolvePath: (input: string) => string
  assertPathAllowed: (target: string) => Promise<void>
  send: (body: BrokerEvtBody<'fs.changed'>) => void
  watchDebounceMs: number
  maxWatches: number
  logger: Logger
}) {
  const { resolvePath, assertPathAllowed, send, watchDebounceMs, maxWatches, logger } = deps
  const watches = new Map<string, WatchRecord>()
  let resetEpoch = 0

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

  function queueChange(record: WatchRecord, eventType: string, filename: string | null): void {
    if (!watches.has(record.id)) return
    let pathKey: string
    if (record.isDirectory) {
      if (filename === null) return
      pathKey = join(record.targetPath, filename)
    } else {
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

  async function watchPath(input: BrokerReqBody<'fs.watch'>): Promise<BrokerResBody<'fs.watch'>> {
    const epoch = resetEpoch
    if (watches.size >= maxWatches) {
      throw new FsError('BAD_REQUEST', `监听数量已达上限（${maxWatches}）`)
    }
    const target = resolvePath(input.path)
    await assertPathAllowed(target)
    if (epoch !== resetEpoch) throw new FsError('SERVICE_UNAVAILABLE', '会话已关闭')
    let stats: Stats
    try {
      stats = await lstat(target)
    } catch (error) {
      throw mapFsError(error, target)
    }
    if (epoch !== resetEpoch) throw new FsError('SERVICE_UNAVAILABLE', '会话已关闭')

    const isDirectory = stats.isDirectory()
    const known = new Set<string>()
    if (isDirectory) {
      try {
        for (const name of await readdir(target)) known.add(join(target, name))
      } catch (error) {
        throw mapFsError(error, target)
      }
      if (epoch !== resetEpoch) throw new FsError('SERVICE_UNAVAILABLE', '会话已关闭')
    } else {
      known.add(target)
    }
    if (watches.size >= maxWatches) {
      throw new FsError('BAD_REQUEST', `监听数量已达上限（${maxWatches}）`)
    }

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
      known,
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

  function reset(): void {
    resetEpoch += 1
    for (const record of [...watches.values()]) closeWatch(record)
    watches.clear()
  }

  return {
    watch: watchPath,
    unwatch,
    reset,
    activeCount: () => watches.size,
  }
}
