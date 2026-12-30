import { randomUUID } from 'node:crypto'
import { open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, resolve } from 'node:path'

import {
  BOT_IDEA_IMAGE_DIR,
  CHAT_ATTACHMENT_DIR,
  FS_CHUNK_BYTES,
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  MAX_CHAT_IMAGE_BYTES,
  chatAttachmentSchema,
  isValidMimeType,
  type ChatAttachment,
} from '@starhive/protocol'

import {
  prepareChatAttachments,
  resolveAttachmentPath,
  sniffImageMimeType,
} from '../chat/attachments.js'
import { ChatOpError } from '../chat/errors.js'
import { isInsideSensitiveRoot } from '../shared/sensitivePaths.js'
import type { HostRemotePeerPool } from './remoteClusterTypes.js'

const LEGACY_CHAT_IMAGE_DIR = '.cache/starhive/chat-images'
const REMOTE_FS_TIMEOUT_MS = 30_000

/** Bot 工具入参中可选 attachments 字段的紧凑 JSON Schema（运行时同时兼容路径字符串与对象）。 */
export const TOOL_ATTACHMENTS_SCHEMA: Record<string, unknown> = {
  type: 'array',
  items: { type: 'string' },
  description: 'attachment paths',
}

/** 解析 Bot 工具传入的 attachments 参数；未传返回 undefined，非法返回错误消息。 */
export function parseToolAttachmentsInput(
  raw: unknown,
): { ok: true; value: ChatAttachment[] | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'attachments 参数必须为数组' }
  }
  if (raw.length === 0) return { ok: true, value: undefined }
  if (raw.length > MAX_CHAT_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      error: `attachments 最多支持 ${MAX_CHAT_ATTACHMENTS_PER_MESSAGE} 个附件`,
    }
  }
  const out: ChatAttachment[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const path = item.trim()
      if (path.length === 0) return { ok: false, error: 'attachments 路径不能为空' }
      out.push({ kind: 'attachment', path })
      continue
    }
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>
      const path = typeof obj.path === 'string' ? obj.path.trim() : ''
      if (path.length === 0) return { ok: false, error: 'attachments 项缺少有效 path' }
      const kind = obj.kind === 'image' ? 'image' : 'attachment'
      const name = typeof obj.name === 'string' && obj.name.trim().length > 0 ? obj.name.trim().slice(0, 255) : undefined
      const mimeType =
        typeof obj.mimeType === 'string' && isValidMimeType(obj.mimeType.trim())
          ? obj.mimeType.trim()
          : undefined
      if (kind === 'image') {
        const candidate = {
          kind: 'image' as const,
          path,
          mimeType: (mimeType ?? 'image/png') as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp',
          ...(name !== undefined ? { name } : {}),
        }
        const parsed = chatAttachmentSchema.safeParse(candidate)
        if (!parsed.success) {
          // 若声明为 image 但 mimeType 不是栅格图片格式，则降级为通用 attachment 交给魔数校验
          out.push({
            kind: 'attachment',
            path,
            ...(mimeType !== undefined ? { mimeType } : {}),
            ...(name !== undefined ? { name } : {}),
          })
        } else {
          out.push(parsed.data)
        }
      } else {
        out.push({
          kind: 'attachment',
          path,
          ...(mimeType !== undefined ? { mimeType } : {}),
          ...(name !== undefined ? { name } : {}),
        })
      }
      continue
    }
    return { ok: false, error: 'attachments 元素必须为路径字符串或包含 path 的对象' }
  }
  return { ok: true, value: out }
}

/** 校验远程 RPC 入参中的 attachments（严格走协议 chatAttachmentSchema）。 */
export function parseRemoteRpcAttachments(raw: unknown): ChatAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ChatAttachment[] = []
  for (const item of raw.slice(0, MAX_CHAT_ATTACHMENTS_PER_MESSAGE)) {
    const parsed = chatAttachmentSchema.safeParse(item)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `远端附件参数不合法：${parsed.error.message}`)
    }
    out.push(parsed.data)
  }
  return out.length > 0 ? out : undefined
}

function allowedAttachmentRootsFor(home: string): string[] {
  return [
    resolve(home, CHAT_ATTACHMENT_DIR),
    resolve(home, BOT_IDEA_IMAGE_DIR),
    resolve(home, LEGACY_CHAT_IMAGE_DIR),
  ]
}

async function assertInsideAllowedAttachmentDir(
  resolvedPath: string,
  home: string,
): Promise<void> {
  const roots = allowedAttachmentRootsFor(home)
  const lexicalAllowed = roots.some(root => isInsideSensitiveRoot(root, resolvedPath))
  if (!lexicalAllowed) {
    throw new ChatOpError(
      'UNAUTHORIZED',
      `拒绝透传非法附件路径：仅允许透传本机受控附件缓存目录内的文件（${resolvedPath}）`,
    )
  }
  let realFile: string
  try {
    realFile = await realpath(resolvedPath)
  } catch {
    throw new ChatOpError('BAD_REQUEST', `附件不存在或不可读：${resolvedPath}`)
  }
  for (const root of roots) {
    let realRoot = root
    try {
      realRoot = await realpath(root)
    } catch {
      // 目录不存在则跳过
    }
    if (isInsideSensitiveRoot(realRoot, realFile)) {
      return
    }
  }
  throw new ChatOpError(
    'UNAUTHORIZED',
    `拒绝透传越界符号链接附件：目标不在本机受控附件缓存目录内（${resolvedPath}）`,
  )
}

/**
 * 强校验 Bot 透传给下游 Task 的附件列表：
 * - 严禁透传 `<root>/state/` 或任意系统文件（强限制于本机受控附件缓存目录，含 realpath 防 symlink 逃逸）；
 * - 若调用方以 `kind: 'attachment'` 传入小体积原生图片，自动按魔数提升为 `kind: 'image'`；
 * - 最终复用 `prepareChatAttachments` 完成体积、数量与 MIME 校验。
 */
export async function validateHostForwardedAttachments(
  attachments: readonly ChatAttachment[] | undefined,
  options?: { home?: string; deniedRoots?: readonly string[] },
): Promise<ChatAttachment[] | undefined> {
  if (attachments === undefined || attachments.length === 0) return undefined
  const home = options?.home ?? homedir()
  const normalized: ChatAttachment[] = []

  for (const item of attachments) {
    if (item.kind !== 'image' && item.kind !== 'attachment') {
      throw new ChatOpError('BAD_REQUEST', 'Task 附件透传仅支持 image 与 attachment 类型')
    }
    const resolvedPath = resolveAttachmentPath(item.path, home)
    await assertInsideAllowedAttachmentDir(resolvedPath, home)

    if (item.kind === 'attachment') {
      try {
        const handle = await open(resolvedPath, 'r')
        try {
          const stats = await handle.stat()
          if (stats.isFile() && stats.size > 0 && stats.size <= MAX_CHAT_IMAGE_BYTES) {
            const head = new Uint8Array(16)
            const { bytesRead } = await handle.read(head, 0, head.length, 0)
            const imgMime = sniffImageMimeType(head.subarray(0, bytesRead))
            if (imgMime !== null) {
              normalized.push({
                kind: 'image',
                path: resolvedPath,
                mimeType: imgMime,
                ...(item.name !== undefined ? { name: item.name } : {}),
                sizeBytes: stats.size,
              })
              continue
            }
          }
        } finally {
          await handle.close()
        }
      } catch {
        // 交给 prepareChatAttachments 统一报错
      }
    }
    normalized.push({ ...item, path: resolvedPath })
  }

  return prepareChatAttachments(normalized, {
    home,
    ...(options?.deniedRoots !== undefined ? { deniedRoots: options.deniedRoots } : {}),
  })
}

function sanitizeForwardedFileName(rawName: string): string {
  const base = basename(rawName).replace(/[/\\]/g, '_').replace(/[^a-zA-Z0-9._-]/g, '_')
  const cleaned = base.replace(/^\.+/, '_').slice(0, 120)
  return cleaned.length > 0 ? cleaned : 'attachment.bin'
}

/**
 * 跨设备流式同步附件至目标设备 `~/.cache/starhive/chat-attachments/forwarded/<uuid>/<safeName>`：
 * - 先经 `validateHostForwardedAttachments` 校验本机路径白名单与体积上限；
 * - 经 `/ws/peer` 复用 `fs.mkdir` + `fs.writeBegin(purpose='attachment')` + `fs.writeChunk`(512 KiB) + `fs.writeCommit` 流式写入；
 * - 返回已替换为目标设备路径的 `ChatAttachment[]`。
 */
export async function forwardAttachmentsToRemoteDevice(
  pool: HostRemotePeerPool,
  deviceId: string,
  attachments: readonly ChatAttachment[],
  options?: { home?: string; deniedRoots?: readonly string[]; batchId?: string },
): Promise<ChatAttachment[]> {
  const validated = await validateHostForwardedAttachments(attachments, options)
  if (validated === undefined || validated.length === 0) return []

  const batchId = options?.batchId ?? randomUUID().replaceAll('-', '').slice(0, 16)
  const remoteDir = `~/${CHAT_ATTACHMENT_DIR}/forwarded/${batchId}`
  await pool.request(deviceId, 'fs.mkdir', { path: remoteDir }, REMOTE_FS_TIMEOUT_MS)

  const forwarded: ChatAttachment[] = []
  for (let i = 0; i < validated.length; i += 1) {
    const item = validated[i]!
    const safeName = sanitizeForwardedFileName(item.name ?? basename(item.path))
    const remotePath = `${remoteDir}/${i + 1}-${safeName}`

    const handle = await open(item.path, 'r')
    let uploadId: string | null = null
    try {
      const stats = await handle.stat()
      const beginRes = await pool.request(
        deviceId,
        'fs.writeBegin',
        {
          path: remotePath,
          size: stats.size,
          baseSha256: null,
          purpose: 'attachment',
        },
        REMOTE_FS_TIMEOUT_MS,
      )
      uploadId = beginRes.uploadId

      const chunkBuf = Buffer.allocUnsafe(Math.min(FS_CHUNK_BYTES, Math.max(1, stats.size)))
      let offset = 0
      while (offset < stats.size) {
        const toRead = Math.min(chunkBuf.length, stats.size - offset)
        const { bytesRead } = await handle.read(chunkBuf, 0, toRead, offset)
        if (bytesRead <= 0) break
        await pool.request(
          deviceId,
          'fs.writeChunk',
          {
            uploadId,
            offset,
            data: chunkBuf.subarray(0, bytesRead).toString('base64'),
          },
          REMOTE_FS_TIMEOUT_MS,
        )
        offset += bytesRead
      }

      await pool.request(deviceId, 'fs.writeCommit', { uploadId }, REMOTE_FS_TIMEOUT_MS)
      uploadId = null

      forwarded.push({
        ...item,
        path: remotePath,
      })
    } catch (error) {
      if (uploadId !== null) {
        await pool
          .request(deviceId, 'fs.writeAbort', { uploadId }, REMOTE_FS_TIMEOUT_MS)
          .catch(() => undefined)
      }
      throw error
    } finally {
      await handle.close()
    }
  }

  return forwarded
}
