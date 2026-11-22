import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

import {
  MAX_CHAT_IMAGE_BYTES,
  type ChatAttachment,
  type ChatImageMimeType,
} from '@starhive/protocol'

import { ChatOpError } from './errors.js'

/** 按文件头识别图片格式；不认识返回 null。 */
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

/** `~/` 展开为 home；相对路径不允许（schema 已拒绝，这里兜底）。 */
export function resolveImagePath(path: string, home: string = homedir()): string {
  if (path.startsWith('~/')) return resolve(home, path.slice(2))
  if (!isAbsolute(path)) throw new ChatOpError('BAD_REQUEST', `图片路径必须是绝对路径：${path}`)
  return resolve(path)
}

/**
 * 发送前校验图片附件：展开路径、确认是常规文件且不超过 MAX_CHAT_IMAGE_BYTES，
 * 并按文件头纠正 mimeType（引擎会拒绝 MIME 与内容不符的图片）。
 * 非图片附件原样返回。
 */
export async function prepareImageAttachments(
  attachments: readonly ChatAttachment[],
  home: string = homedir(),
): Promise<ChatAttachment[]> {
  const result: ChatAttachment[] = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'image') {
      result.push(attachment)
      continue
    }
    const path = resolveImagePath(attachment.path, home)
    let handle
    try {
      handle = await open(path, 'r')
    } catch {
      throw new ChatOpError('BAD_REQUEST', `图片不存在或不可读：${attachment.path}`)
    }
    try {
      const stats = await handle.stat()
      if (!stats.isFile()) throw new ChatOpError('BAD_REQUEST', `图片不是常规文件：${attachment.path}`)
      if (stats.size === 0) throw new ChatOpError('BAD_REQUEST', `图片为空：${attachment.path}`)
      if (stats.size > MAX_CHAT_IMAGE_BYTES) {
        throw new ChatOpError('BAD_REQUEST', `图片过大（上限 ${Math.floor(MAX_CHAT_IMAGE_BYTES / 1024)} KiB）`)
      }
      const head = new Uint8Array(16)
      const { bytesRead } = await handle.read(head, 0, head.length, 0)
      const mimeType = sniffImageMimeType(head.subarray(0, bytesRead))
      if (mimeType === null) {
        throw new ChatOpError('BAD_REQUEST', '不支持的图片格式（仅支持 PNG/JPEG/GIF/WebP）')
      }
      result.push({ kind: 'image', path, mimeType })
    } finally {
      await handle.close()
    }
  }
  return result
}
