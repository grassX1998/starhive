import {
  FS_CHUNK_BYTES,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  type UiReqBody,
  type UiResBody,
} from '@starhive/protocol'

import { base64ToBytes, bytesToBase64, concatBytes } from './helpers'
import {
  ConnectionError,
  type ConnChannelHost,
  type FsEntry,
  type FsStat,
  type GitDiffBranchResult,
  type GitMergeCheckResult,
  type GitStatusResult,
  type GitWorktreeCreateResult,
} from './types'

interface WatchEntry {
  deviceId: string
  path: string
  /** 断线期间为 null；resume 成功后由 gateway 重新分配。 */
  watchId: string | null
  /** 消费者引用计数；末个消费者离开才向 gateway 释放。 */
  refs: number
  /** 正在等待同一条在途 fs.watch 的调用数（失败时按此回退 refs）。 */
  pending: number
  /** 在途 fs.watch；同一路径的并发订阅合并到这里。 */
  opening: Promise<string> | null
  /** 当前 watchId 所属的连接代次。 */
  connGen: number
}

function watchKey(deviceId: string, path: string): string {
  return `${deviceId}\u0000${path}`
}

async function readBlobSliceBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer())
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsArrayBuffer(blob)
  })
}

/** `fs.*` 与 `git.*` 分块读写、引用计数监听与重连恢复。 */
export class FsGitClient {
  private readonly watches = new Map<string, WatchEntry>()

  constructor(private readonly host: ConnChannelHost) {}

  async listDirectory(deviceId: string, path: string): Promise<FsEntry[]> {
    const body = await this.host.request('fs.list', { deviceId, path })
    return [...body.entries].sort((left, right) => {
      if (left.type !== right.type) {
        if (left.type === 'dir') return -1
        if (right.type === 'dir') return 1
      }
      return left.name.localeCompare(right.name, 'zh-CN')
    })
  }

  async statFile(deviceId: string, path: string): Promise<FsStat> {
    return this.host.request('fs.stat', { deviceId, path })
  }

  /** 按 512 KiB 分块拉取后一次性按 UTF-8 解码，跨块的多字节字符保持完整。 */
  async readFile(deviceId: string, path: string): Promise<{ content: string; totalSize: number }> {
    const merged = await this.readFileBytes(deviceId, path)
    return { content: new TextDecoder().decode(merged), totalSize: merged.byteLength }
  }

  /**
   * 按 512 KiB 分块拉取原始字节切片列表，避免下载大文件时再次合并拷贝。
   * maxBytes 给出时，首块 totalSize 或累计字节超过上限即抛 BAD_REQUEST。
   */
  async readFileChunks(
    deviceId: string,
    path: string,
    maxBytes?: number,
  ): Promise<Uint8Array<ArrayBuffer>[]> {
    const parts: Uint8Array<ArrayBuffer>[] = []
    let offset = 0
    for (;;) {
      const chunk = await this.host.request('fs.read', { deviceId, path, offset })
      if (maxBytes !== undefined && chunk.totalSize > maxBytes) {
        throw new ConnectionError('BAD_REQUEST', 'file is too large to read')
      }
      const bytes = base64ToBytes(chunk.data)
      parts.push(bytes)
      offset += bytes.byteLength
      if (maxBytes !== undefined && offset > maxBytes) {
        throw new ConnectionError('BAD_REQUEST', 'file is too large to read')
      }
      if (chunk.eof) break
      if (bytes.byteLength === 0) break
    }
    return parts
  }

  /**
   * 按 512 KiB 分块拉取原始字节。maxBytes 给出时读到超过上限即抛 BAD_REQUEST，
   * 避免把意外的大文件整个拉进内存（如对话图片缩略图）。
   */
  async readFileBytes(deviceId: string, path: string, maxBytes?: number): Promise<Uint8Array<ArrayBuffer>> {
    const parts = await this.readFileChunks(deviceId, path, maxBytes)
    return concatBytes(parts)
  }

  /**
   * 三步写入：writeBegin(baseSha256) → writeChunk × N → writeCommit。
   * 任一步失败都会尽力 abort，绝不留下半截临时文件；CONFLICT 原样抛给调用方。
   */
  async writeFile(
    deviceId: string,
    path: string,
    content: string,
    baseSha256: string | null,
  ): Promise<{ sha256: string; mtimeMs: number }> {
    return this.writeFileBytes(deviceId, path, new TextEncoder().encode(content), baseSha256)
  }

  /** 同 writeFile，但直接写原始字节（对话图片上传）；baseSha256 为 null 表示新建、已存在即 CONFLICT。 */
  async writeFileBytes(
    deviceId: string,
    path: string,
    bytes: Uint8Array,
    baseSha256: string | null,
  ): Promise<{ sha256: string; mtimeMs: number }> {
    if (bytes.byteLength > MAX_EDITABLE_FILE_BYTES) {
      throw new ConnectionError('BAD_REQUEST', 'file is too large to save')
    }
    const begin = await this.host.request('fs.writeBegin', {
      deviceId,
      path,
      baseSha256,
      size: bytes.byteLength,
    })
    const uploadId = begin.uploadId
    try {
      let offset = 0
      while (offset < bytes.byteLength) {
        const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + FS_CHUNK_BYTES))
        await this.host.request('fs.writeChunk', {
          deviceId,
          uploadId,
          offset,
          data: bytesToBase64(slice),
        })
        offset += slice.byteLength
      }
      return await this.host.request('fs.writeCommit', { deviceId, uploadId })
    } catch (error) {
      void this.host.request('fs.writeAbort', { deviceId, uploadId }).catch(() => undefined)
      throw error
    }
  }

  /**
   * 通用附件流式分块上传（≤ 25 MiB）：
   * 使用 `file.slice(offset, offset + FS_CHUNK_BYTES)` 逐块读取并携带 `purpose: 'attachment'` 写入，
   * 严禁对大文件一次性调用整文件 `file.arrayBuffer()`，失败时自动 abort 清理半截临时文件。
   */
  async uploadAttachmentFile(
    deviceId: string,
    path: string,
    file: Blob,
    onProgress?: (uploadedBytes: number, totalBytes: number) => void,
  ): Promise<{ sha256: string; mtimeMs: number }> {
    const totalBytes = file.size
    if (totalBytes > MAX_CHAT_ATTACHMENT_BYTES) {
      throw new ConnectionError('BAD_REQUEST', 'file is too large to upload')
    }
    const begin = await this.host.request('fs.writeBegin', {
      deviceId,
      path,
      baseSha256: null,
      size: totalBytes,
      purpose: 'attachment',
    })
    const uploadId = begin.uploadId
    try {
      let offset = 0
      while (offset < totalBytes) {
        const end = Math.min(totalBytes, offset + FS_CHUNK_BYTES)
        const sliceBlob = file.slice(offset, end)
        const chunkBytes = await readBlobSliceBytes(sliceBlob)
        await this.host.request('fs.writeChunk', {
          deviceId,
          uploadId,
          offset,
          data: bytesToBase64(chunkBytes),
        })
        offset += chunkBytes.byteLength
        onProgress?.(offset, totalBytes)
        if (chunkBytes.byteLength === 0) break
      }
      if (totalBytes === 0) {
        onProgress?.(0, 0)
      }
      return await this.host.request('fs.writeCommit', { deviceId, uploadId })
    } catch (error) {
      void this.host.request('fs.writeAbort', { deviceId, uploadId }).catch(() => undefined)
      throw error
    }
  }

  async makeDirectory(deviceId: string, path: string, recursive = true): Promise<void> {
    await this.host.request('fs.mkdir', { deviceId, path, recursive })
  }

  async renamePath(deviceId: string, from: string, to: string): Promise<void> {
    await this.host.request('fs.rename', { deviceId, from, to })
  }

  async deletePath(deviceId: string, path: string, recursive = true): Promise<void> {
    await this.host.request('fs.delete', { deviceId, path, recursive })
  }

  /**
   * 监听已打开的文件；按 (deviceId, path) 引用计数，合并同路径的在途请求。
   * 返回 broker 分配的 watchId。
   */
  async watchFile(deviceId: string, path: string): Promise<string> {
    const key = watchKey(deviceId, path)
    let entry = this.watches.get(key)
    if (entry === undefined) {
      entry = {
        deviceId,
        path,
        watchId: null,
        refs: 0,
        pending: 0,
        opening: null,
        connGen: this.host.connGen(),
      }
      this.watches.set(key, entry)
    }
    entry.refs += 1
    if (entry.watchId !== null) return entry.watchId
    if (entry.opening !== null) {
      entry.pending += 1
      return entry.opening
    }
    if (!this.host.isOpen()) {
      entry.refs -= 1
      if (entry.refs <= 0) this.watches.delete(key)
      throw new ConnectionError('INTERNAL', 'connection is not open')
    }
    const target = entry
    const connGen = this.host.connGen()
    target.connGen = connGen
    target.pending += 1
    const promise = this.host
      .request('fs.watch', { deviceId, path })
      .then(body => {
        target.opening = null
        target.pending = 0
        target.watchId = body.watchId
        target.connGen = connGen
        if (target.refs <= 0) {
          this.releaseWatch(target)
        }
        return body.watchId
      })
      .catch(error => {
        target.opening = null
        target.refs = Math.max(0, target.refs - target.pending)
        target.pending = 0
        if (target.refs <= 0 && this.watches.get(key) === target) this.watches.delete(key)
        throw error
      })
    target.opening = promise
    return promise
  }

  /** 关闭文件或标签时取消监听；最后一个消费者离开才真正释放。 */
  async unwatchFile(deviceId: string, path: string): Promise<void> {
    const key = watchKey(deviceId, path)
    const entry = this.watches.get(key)
    if (entry === undefined) return
    entry.refs = Math.max(0, entry.refs - 1)
    if (entry.refs > 0) return
    if (entry.opening !== null) return
    this.releaseWatch(entry)
  }

  collectForResume(): { requestedWatches: Set<string>; watches: Array<{ deviceId: string; path: string }> } {
    const requestedWatches = new Set<string>()
    for (const [key, watch] of this.watches) {
      if (watch.refs <= 0 && watch.opening === null) {
        this.watches.delete(key)
        continue
      }
      watch.watchId = null
      if (watch.refs > 0) requestedWatches.add(key)
    }
    const watches = [...requestedWatches].map(key => {
      const watch = this.watches.get(key)
      return { deviceId: watch?.deviceId ?? '', path: watch?.path ?? '' }
    })
    return { requestedWatches, watches }
  }

  applyResume(
    body: UiResBody<'resume'>,
    requestedWatches: Set<string>,
    connGen: number,
  ): void {
    for (const watch of body.watches ?? []) {
      const key = watchKey(watch.deviceId, watch.path)
      const entry = this.watches.get(key)
      if (entry === undefined || entry.refs <= 0 || entry.opening !== null) {
        this.closeStaleWatch(watch.deviceId, watch.watchId, connGen)
        continue
      }
      entry.watchId = watch.watchId
      entry.connGen = connGen
    }

    for (const failed of body.failedWatches ?? []) {
      const key = watchKey(failed.deviceId, failed.path)
      if (!requestedWatches.has(key)) continue
      const entry = this.watches.get(key)
      if (entry === undefined) continue
      this.watches.delete(key)
      this.host.emit({
        type: 'fs-watch-failed',
        deviceId: entry.deviceId,
        path: entry.path,
        error: failed.error,
      })
    }
  }

  resetOnClose(): void {
    for (const watch of this.watches.values()) watch.watchId = null
  }

  private releaseWatch(entry: WatchEntry): void {
    const key = watchKey(entry.deviceId, entry.path)
    if (this.watches.get(key) === entry) this.watches.delete(key)
    const watchId = entry.watchId
    entry.watchId = null
    if (watchId === null) return
    if (!this.host.isOpen() || this.host.connGen() !== entry.connGen) return
    void this.host
      .request('fs.unwatch', { deviceId: entry.deviceId, watchId })
      .catch(() => undefined)
  }

  private closeStaleWatch(deviceId: string, watchId: string, connGen: number): void {
    if (!this.host.isOpen() || this.host.connGen() !== connGen) return
    void this.host.request('fs.unwatch', { deviceId, watchId }).catch(() => undefined)
  }

  // -------------------------------------------------------------------------
  // git.*：状态、分块 diff、暂存与提交
  // -------------------------------------------------------------------------

  async gitStatus(deviceId: string, root: string): Promise<GitStatusResult> {
    return this.host.request('git.status', { deviceId, root })
  }

  async gitBranches(deviceId: string, root: string): Promise<UiResBody<'git.branches'>> {
    return this.host.request('git.branches', { deviceId, root })
  }

  async gitCheckout(deviceId: string, root: string, branch: string): Promise<void> {
    await this.host.request('git.checkout', { deviceId, root, branch })
  }

  async gitStage(deviceId: string, root: string, paths: string[]): Promise<void> {
    await this.host.request('git.stage', { deviceId, root, paths })
  }

  async gitUnstage(deviceId: string, root: string, paths: string[]): Promise<void> {
    await this.host.request('git.unstage', { deviceId, root, paths })
  }

  async gitDiscard(deviceId: string, root: string, paths: string[]): Promise<void> {
    await this.host.request('git.discard', { deviceId, root, paths })
  }

  async gitCommit(deviceId: string, root: string, message: string): Promise<void> {
    await this.host.request('git.commit', { deviceId, root, message })
  }

  /** git.diffBase 与 fs.read 一样分块拉取；ref 为 HEAD / INDEX / MERGE_BASE。 */
  async gitDiffBase(
    deviceId: string,
    root: string,
    path: string,
    ref: 'HEAD' | 'INDEX' | 'MERGE_BASE',
    baseRef?: string,
  ): Promise<string> {
    const parts: Uint8Array[] = []
    let offset = 0
    for (;;) {
      const chunk = await this.host.request('git.diffBase', {
        deviceId,
        root,
        path,
        ref,
        ...(baseRef === undefined ? {} : { baseRef }),
        offset,
      })
      const bytes = base64ToBytes(chunk.data)
      parts.push(bytes)
      offset += bytes.byteLength
      if (chunk.eof) break
      if (bytes.byteLength === 0) break
    }
    return new TextDecoder().decode(concatBytes(parts))
  }

  async gitWorktreeList(deviceId: string, root: string): Promise<UiResBody<'git.worktreeList'>> {
    return this.host.request('git.worktreeList', { deviceId, root })
  }

  async gitWorktreeCreate(
    deviceId: string,
    body: Omit<UiReqBody<'git.worktreeCreate'>, 'deviceId'>,
  ): Promise<GitWorktreeCreateResult> {
    return this.host.request('git.worktreeCreate', { deviceId, ...body })
  }

  async gitWorktreeRemove(
    deviceId: string,
    root: string,
    path: string,
    force?: boolean,
  ): Promise<void> {
    await this.host.request('git.worktreeRemove', {
      deviceId,
      root,
      path,
      ...(force === undefined ? {} : { force }),
    })
  }

  async gitBranchRename(
    deviceId: string,
    root: string,
    oldName: string,
    newName: string,
  ): Promise<void> {
    await this.host.request('git.branchRename', {
      deviceId,
      root,
      oldBranch: oldName,
      newBranch: newName,
    })
  }

  async gitBranchDelete(
    deviceId: string,
    root: string,
    branch: string,
    force?: boolean,
  ): Promise<void> {
    await this.host.request('git.branchDelete', {
      deviceId,
      root,
      branch,
      ...(force === undefined ? {} : { force }),
    })
  }

  async gitDiffBranch(
    deviceId: string,
    root: string,
    baseRef: string,
  ): Promise<GitDiffBranchResult> {
    return this.host.request('git.diffBranch', { deviceId, root, baseRef })
  }

  async gitMergeCheck(
    deviceId: string,
    root: string,
    branch: string,
    baseRef: string,
  ): Promise<GitMergeCheckResult> {
    return this.host.request('git.mergeCheck', { deviceId, root, branch, baseRef })
  }
}
