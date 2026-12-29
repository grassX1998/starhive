import { ConnectionError } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { remoteBasename } from './editorTypes'

/** 浏览器通过分块读取 + Blob 触发下载的单文件大小上限（100 MiB），防止 OOM。 */
export const MAX_DOWNLOAD_FILE_BYTES = 100 * 1024 * 1024

const OBJECT_URL_REVOKE_DELAY_MS = 30_000

export class FileTooLargeToDownloadError extends Error {
  readonly limitBytes: number
  readonly actualBytes: number | undefined

  constructor(limitBytes: number, actualBytes?: number) {
    super('file is too large to download')
    this.name = 'FileTooLargeToDownloadError'
    this.limitBytes = limitBytes
    this.actualBytes = actualBytes
  }
}

export class DirectoryDownloadUnsupportedError extends Error {
  constructor() {
    super('downloading directories is not supported')
    this.name = 'DirectoryDownloadUnsupportedError'
  }
}

export interface RemoteFileDownloadClient {
  statFile: Pick<UiConnection, 'statFile'>['statFile']
  readFileChunks?: Pick<UiConnection, 'readFileChunks'>['readFileChunks']
  readFileBytes?: Pick<UiConnection, 'readFileBytes'>['readFileBytes']
}

/** 清理浏览器下载文件名，去除路径分隔符、控制字符与危险穿越段。 */
export function sanitizeDownloadFilename(rawName: string): string {
  const base = rawName.split(/[\\/]/).pop() ?? rawName
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 200)
  return cleaned.length > 0 ? cleaned : 'download'
}

/** 通过临时 Blob URL 触发浏览器附件下载，延迟释放避免部分浏览器尚未启动下载即失效。 */
export function triggerBrowserDownload(parts: readonly BlobPart[], filename: string): void {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const safeName = sanitizeDownloadFilename(filename)
  const blob = new Blob([...parts], { type: 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = safeName
    link.rel = 'noopener'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    const timer = setTimeout(() => {
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
    }, OBJECT_URL_REVOKE_DELAY_MS)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      ;(timer as { unref?: () => void }).unref?.()
    }
  }
}

function toBlobPart(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

/**
 * 从远端设备分块拉取文件原始字节并触发浏览器下载。
 * - 先经 statFile 预检目录与常规文件大小；
 * - 对符号链接放行到分块读取阶段，由 broker 解析目标后的 totalSize 与 maxBytes 兜底；
 * - 优先走 readFileChunks 避免大文件二次合并拷贝。
 */
export async function downloadRemoteFile(
  connection: RemoteFileDownloadClient,
  deviceId: string,
  path: string,
  maxBytes: number = MAX_DOWNLOAD_FILE_BYTES,
  preferredFilename?: string,
): Promise<string> {
  const stat = await connection.statFile(deviceId, path)
  if (stat.type === 'dir') {
    throw new DirectoryDownloadUnsupportedError()
  }
  if (stat.type === 'file' && stat.size > maxBytes) {
    throw new FileTooLargeToDownloadError(maxBytes, stat.size)
  }

  let parts: BlobPart[]
  try {
    if (typeof connection.readFileChunks === 'function') {
      parts = await connection.readFileChunks(deviceId, path, maxBytes)
    } else if (typeof connection.readFileBytes === 'function') {
      const bytes = await connection.readFileBytes(deviceId, path, maxBytes)
      parts = [toBlobPart(bytes)]
    } else {
      throw new ConnectionError('INTERNAL', 'file download is not supported by connection')
    }
  } catch (error) {
    if (
      error instanceof ConnectionError &&
      error.code === 'BAD_REQUEST' &&
      error.message === 'file is too large to read'
    ) {
      throw new FileTooLargeToDownloadError(maxBytes)
    }
    throw error
  }

  const filename = sanitizeDownloadFilename(preferredFilename?.trim() || remoteBasename(path))
  triggerBrowserDownload(parts, filename)
  return filename
}
