import { ConnectionError } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { getClientBridge } from '../../lib/clientBridge'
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

const DOWNLOAD_MIME_BY_EXT: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** 按显式 MIME 或文件扩展名推断下载 MIME，默认回退 `application/octet-stream`。 */
export function inferDownloadMimeType(filename: string, explicitMimeType?: string): string {
  const explicit = explicitMimeType?.split(';', 1)[0]?.trim().toLowerCase()
  if (explicit && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(explicit)) {
    return explicit
  }
  const dotIdx = filename.lastIndexOf('.')
  if (dotIdx !== -1 && dotIdx < filename.length - 1) {
    const ext = filename.slice(dotIdx + 1).toLowerCase()
    const mapped = DOWNLOAD_MIME_BY_EXT[ext]
    if (mapped !== undefined) return mapped
  }
  return 'application/octet-stream'
}

/** 分块将字节数组编码为标准 Base64，避免大数组 `String.fromCharCode(...bytes)` 栈溢出。 */
export function encodeBytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + CHUNK_SIZE)
    let str = ''
    for (let i = 0; i < slice.length; i += 1) {
      str += String.fromCharCode(slice[i] ?? 0)
    }
    chunks.push(str)
  }
  return btoa(chunks.join(''))
}

function concatUint8Arrays(arrays: readonly Uint8Array[]): Uint8Array {
  if (arrays.length === 0) return new Uint8Array(0)
  if (arrays.length === 1) return arrays[0]!
  let total = 0
  for (const arr of arrays) total += arr.byteLength
  const merged = new Uint8Array(total)
  let offset = 0
  for (const arr of arrays) {
    merged.set(arr, offset)
    offset += arr.byteLength
  }
  return merged
}

function trySyncBlobPartsToBytes(parts: readonly BlobPart[]): Uint8Array | null {
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  for (const part of parts) {
    if (typeof part === 'string') {
      chunks.push(encoder.encode(part))
    } else if (part instanceof Uint8Array) {
      chunks.push(part)
    } else if (part instanceof ArrayBuffer) {
      chunks.push(new Uint8Array(part))
    } else if (ArrayBuffer.isView(part)) {
      chunks.push(new Uint8Array(part.buffer, part.byteOffset, part.byteLength))
    } else {
      return null
    }
  }
  return concatUint8Arrays(chunks)
}

async function blobPartsToBytes(parts: readonly BlobPart[]): Promise<Uint8Array> {
  const syncBytes = trySyncBlobPartsToBytes(parts)
  if (syncBytes !== null) return syncBytes
  const blob = new Blob([...parts], { type: 'application/octet-stream' })
  return new Uint8Array(await blob.arrayBuffer())
}

/**
 * 触发附件下载：
 * - Android 原生壳层（支持 `saveLocalFile`）优先将字节编码为 Base64 经主帧原生桥接写入系统 Downloads，
 *   修复 Android WebView 无法落盘 `blob:` `<a download>` 的限制；
 * - 其他环境保持临时 Blob URL + `<a download>` 触发浏览器下载，延迟释放避免尚未启动即失效。
 */
export function triggerBrowserDownload(
  parts: readonly BlobPart[],
  filename: string,
  options?: { mimeType?: string },
): void {
  const safeName = sanitizeDownloadFilename(filename)
  const bridge = getClientBridge()
  if (bridge.kind === 'android' && bridge.supportsNativeFileSave) {
    const mimeType = inferDownloadMimeType(safeName, options?.mimeType)
    const syncBytes = trySyncBlobPartsToBytes(parts)
    if (syncBytes !== null) {
      void bridge
        .saveLocalFile({
          base64: encodeBytesToBase64(syncBytes),
          filename: safeName,
          mimeType,
        })
        .catch(() => undefined)
    } else {
      void blobPartsToBytes(parts)
        .then(bytes =>
          bridge.saveLocalFile({
            base64: encodeBytesToBase64(bytes),
            filename: safeName,
            mimeType,
          }),
        )
        .catch(() => undefined)
    }
    return
  }

  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return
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
  mimeType?: string,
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
  const bridge = getClientBridge()
  if (bridge.kind === 'android' && bridge.supportsNativeFileSave) {
    const bytes = await blobPartsToBytes(parts)
    const res = await bridge.saveLocalFile({
      base64: encodeBytesToBase64(bytes),
      filename,
      mimeType: inferDownloadMimeType(filename, mimeType),
    })
    if (!res.saved) {
      throw new Error(res.reason || '保存文件失败')
    }
    return res.filename ?? filename
  }
  triggerBrowserDownload(parts, filename, mimeType !== undefined ? { mimeType } : undefined)
  return filename
}
