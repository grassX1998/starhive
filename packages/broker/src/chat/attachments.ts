import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, resolve } from 'node:path'

import {
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  MAX_CHAT_ATTACHMENTS_TOTAL_BYTES,
  MAX_CHAT_IMAGE_BYTES,
  isValidMimeType,
  type ChatAttachment,
  type ChatImageMimeType,
} from '@starhive/protocol'

import {
  assertPathAllowed,
  defaultSensitiveRoots,
} from '../shared/sensitivePaths.js'
import { ChatOpError } from './errors.js'

/** 按文件头识别原生图片格式（仅 PNG/JPEG/GIF/WebP，绝不包含 SVG）；不认识返回 null。 */
export function sniffImageMimeType(head: Uint8Array): ChatImageMimeType | null {
  const at = (index: number): number => head[index] ?? -1
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png'
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg'
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return 'image/gif'
  const ascii = (start: number, end: number): string =>
    String.fromCharCode(...head.subarray(start, end))
  if (head.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  return null
}

const EXT_MIME_MAP: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.jsx': 'text/jsx',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java',
  '.sh': 'application/x-sh',
  '.sql': 'application/sql',
  '.log': 'text/plain',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.tgz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

const OFFICE_ZIP_EXTS = new Set(['.docx', '.xlsx', '.pptx'])

export interface PrepareChatAttachmentsOptions {
  home?: string
  deniedRoots?: readonly string[]
}

/** 展开 `~/` 并要求绝对路径。 */
export function resolveAttachmentPath(path: string, home: string = homedir()): string {
  if (path.startsWith('~/') || path.startsWith('~\\')) return resolve(home, path.slice(2))
  if (!isAbsolute(path)) throw new ChatOpError('BAD_REQUEST', `附件路径必须是绝对路径：${path}`)
  return resolve(path)
}

function sniffSvgHead(head: Uint8Array): boolean {
  if (head.length === 0) return false
  // 跳过 UTF-8 BOM 与前导空白
  let offset = 0
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    offset = 3
  }
  const text = Buffer.from(head.subarray(offset)).toString('utf8').trimStart().toLowerCase()
  if (text.startsWith('<svg')) return true
  if (text.startsWith('<?xml') && text.includes('<svg')) return true
  return false
}

/**
 * 结合文件头魔数与扩展名安全推断通用附件 MIME。
 * 注意：SVG 始终识别为 `image/svg+xml`，但绝不会由调用方提升为 `kind === 'image'`。
 */
export function detectAttachmentMimeType(
  head: Uint8Array,
  filePath: string,
  declaredMimeType?: string,
): string {
  const ext = extname(filePath).toLowerCase()
  const at = (index: number): number => head[index] ?? -1

  // 1. 强魔数识别
  const rasterImage = sniffImageMimeType(head)
  if (rasterImage !== null) return rasterImage

  // PDF: %PDF-
  if (
    head.length >= 5 &&
    at(0) === 0x25 &&
    at(1) === 0x50 &&
    at(2) === 0x44 &&
    at(3) === 0x46 &&
    at(4) === 0x2d
  ) {
    return 'application/pdf'
  }

  // ZIP / OOXML 容器: PK\x03\x04 或空归档 PK\x05\x06
  if (
    head.length >= 4 &&
    at(0) === 0x50 &&
    at(1) === 0x4b &&
    ((at(2) === 0x03 && at(3) === 0x04) || (at(2) === 0x05 && at(3) === 0x06))
  ) {
    if (OFFICE_ZIP_EXTS.has(ext) && EXT_MIME_MAP[ext] !== undefined) {
      return EXT_MIME_MAP[ext]
    }
    return 'application/zip'
  }

  // GZIP: \x1f\x8b
  if (head.length >= 2 && at(0) === 0x1f && at(1) === 0x8b) {
    return 'application/gzip'
  }

  // SVG 文本头（即使扩展名缺失也识别为 image/svg+xml，且绝不转为原生图片 kind）
  if (ext === '.svg' || sniffSvgHead(head)) {
    return 'image/svg+xml'
  }

  // 2. 扩展名映射
  const byExt = EXT_MIME_MAP[ext]
  if (byExt !== undefined) return byExt

  // 3. 合法声明 MIME 兜底
  if (declaredMimeType !== undefined && isValidMimeType(declaredMimeType)) {
    return declaredMimeType
  }

  // 4. 文本启发式（无 NUL 字节）
  if (head.length > 0 && !head.includes(0)) {
    return 'text/plain'
  }

  return 'application/octet-stream'
}

/**
 * 发送前统一校验图片与通用文件附件：
 * - 严格拦截 `<root>/state/` 等系统敏感路径（含 symlink 逃逸）；
 * - `kind === 'image'` 沿用 4 种原生图片魔数嗅探与 3.75 MiB 校验（绝不接受 SVG）；
 * - `kind === 'attachment'` 校验常规文件、非空、单文件 ≤ 25 MiB、总字节 ≤ 50 MiB、最多 8 个，
 *   安全推断 `mimeType`（`image/svg+xml` 保持 `kind: 'attachment'`），补齐 `sizeBytes` 与 `name`。
 * - `file` / `selection` 原样透传。
 */
export async function prepareChatAttachments(
  attachments: readonly ChatAttachment[],
  homeOrOptions?: string | PrepareChatAttachmentsOptions,
): Promise<ChatAttachment[]> {
  const opts: PrepareChatAttachmentsOptions =
    typeof homeOrOptions === 'string' ? { home: homeOrOptions } : (homeOrOptions ?? {})
  const home = opts.home ?? homedir()
  const deniedRoots = defaultSensitiveRoots(home, opts.deniedRoots)

  const uploadedCount = attachments.filter(
    item => item.kind === 'image' || item.kind === 'attachment',
  ).length
  if (uploadedCount > MAX_CHAT_ATTACHMENTS_PER_MESSAGE) {
    throw new ChatOpError(
      'BAD_REQUEST',
      `单条消息最多携带 ${MAX_CHAT_ATTACHMENTS_PER_MESSAGE} 个上传附件`,
    )
  }

  let totalUploadedBytes = 0
  const result: ChatAttachment[] = []

  for (const attachment of attachments) {
    if (attachment.kind !== 'image' && attachment.kind !== 'attachment') {
      result.push(attachment)
      continue
    }

    const resolvedPath = resolveAttachmentPath(attachment.path, home)
    await assertPathAllowed(resolvedPath, deniedRoots, {
      createError: message => new ChatOpError('UNAUTHORIZED', message),
      insideMessage: '禁止将受保护的系统敏感目录文件作为附件发送',
    })

    let handle
    try {
      handle = await open(resolvedPath, 'r')
    } catch {
      throw new ChatOpError(
        'BAD_REQUEST',
        `${attachment.kind === 'image' ? '图片' : '附件'}不存在或不可读：${attachment.path}`,
      )
    }

    try {
      const stats = await handle.stat()
      if (!stats.isFile()) {
        throw new ChatOpError(
          'BAD_REQUEST',
          `${attachment.kind === 'image' ? '图片' : '附件'}不是常规文件：${attachment.path}`,
        )
      }
      if (stats.size === 0) {
        throw new ChatOpError(
          'BAD_REQUEST',
          `${attachment.kind === 'image' ? '图片' : '附件'}为空：${attachment.path}`,
        )
      }

      if (attachment.kind === 'image') {
        if (stats.size > MAX_CHAT_IMAGE_BYTES) {
          throw new ChatOpError(
            'BAD_REQUEST',
            `图片过大（上限 ${Math.floor(MAX_CHAT_IMAGE_BYTES / 1024)} KiB）`,
          )
        }
        totalUploadedBytes += stats.size
        if (totalUploadedBytes > MAX_CHAT_ATTACHMENTS_TOTAL_BYTES) {
          throw new ChatOpError(
            'BAD_REQUEST',
            `单条消息附件总大小超限（上限 ${Math.floor(MAX_CHAT_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024))} MiB）`,
          )
        }
        const head = new Uint8Array(16)
        const { bytesRead } = await handle.read(head, 0, head.length, 0)
        const mimeType = sniffImageMimeType(head.subarray(0, bytesRead))
        if (mimeType === null) {
          throw new ChatOpError('BAD_REQUEST', '不支持的图片格式（仅支持 PNG/JPEG/GIF/WebP）')
        }
        result.push({
          kind: 'image',
          path: resolvedPath,
          mimeType,
          ...(attachment.name !== undefined ? { name: attachment.name } : {}),
          sizeBytes: stats.size,
        })
      } else {
        if (stats.size > MAX_CHAT_ATTACHMENT_BYTES) {
          throw new ChatOpError(
            'BAD_REQUEST',
            `附件过大（上限 ${Math.floor(MAX_CHAT_ATTACHMENT_BYTES / (1024 * 1024))} MiB）`,
          )
        }
        totalUploadedBytes += stats.size
        if (totalUploadedBytes > MAX_CHAT_ATTACHMENTS_TOTAL_BYTES) {
          throw new ChatOpError(
            'BAD_REQUEST',
            `单条消息附件总大小超限（上限 ${Math.floor(MAX_CHAT_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024))} MiB）`,
          )
        }
        const head = new Uint8Array(512)
        const { bytesRead } = await handle.read(head, 0, head.length, 0)
        const mimeType = detectAttachmentMimeType(
          head.subarray(0, bytesRead),
          resolvedPath,
          attachment.mimeType,
        )
        const rawName = attachment.name?.trim()
        const name = (rawName && rawName.length > 0 ? rawName : basename(resolvedPath)).slice(
          0,
          255,
        )
        result.push({
          kind: 'attachment',
          path: resolvedPath,
          mimeType,
          name,
          sizeBytes: stats.size,
        })
      }
    } finally {
      await handle.close()
    }
  }

  return result
}
