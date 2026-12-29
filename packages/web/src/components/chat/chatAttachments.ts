import {
  CHAT_ATTACHMENT_DIR,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  MAX_CHAT_ATTACHMENTS_TOTAL_BYTES,
  isValidMimeType,
  type ChatAttachment,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI, FILE_TREE_UI, formatMegabytes } from '../../copy'
import { humanError } from '../../lib/errors'
import {
  DirectoryDownloadUnsupportedError,
  FileTooLargeToDownloadError,
  downloadRemoteFile,
} from '../editor/fileDownload'
import {
  ChatImageError,
  chatImageDir,
  chatImagePath,
  createChatImageObjectUrl,
  isChatImageMimeType,
  prepareChatImage,
  rememberChatImagePreview,
  revokeChatImageObjectUrl,
} from './chatImages'

const MAX_ATTACHMENT_MIB = Math.round(MAX_CHAT_ATTACHMENT_BYTES / (1024 * 1024))
const MAX_TOTAL_MIB = Math.round(MAX_CHAT_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024))

const TEXT_PREVIEWABLE_EXTS = new Set([
  'svg', 'html', 'htm', 'xml', 'xhtml',
  'md', 'markdown', 'mdx', 'txt', 'log', 'csv', 'tsv',
  'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'py', 'go', 'rs', 'java', 'kt', 'kts', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'rb', 'php', 'swift',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'sql', 'graphql', 'gql',
  'css', 'scss', 'less', 'vue', 'svelte', 'diff', 'patch', 'mmd', 'mermaid',
])

const TEXT_PREVIEWABLE_MIMES = new Set([
  'image/svg+xml',
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/sql',
])

/** 仅安全位图格式（PNG/JPEG/GIF/WebP）走图片压缩与缩略图链路；SVG 及其他任意文件走通用附件链路。 */
export function isSafeRasterImageFile(file: Pick<Blob, 'type'>): boolean {
  return isChatImageMimeType(file.type)
}

/** 清理文件名用于远端缓存路径：去除路径分隔符、控制字符与危险穿越段，保留扩展名。 */
export function sanitizeAttachmentFilename(rawName: string): string {
  const base = rawName.split(/[\\/]/).pop() ?? ''
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_')
    .replace(/^[-._]+/, '')
    .replace(/_+/g, '_')
  if (cleaned === '') return 'attachment'
  if (cleaned.length <= 120) return cleaned
  const dot = cleaned.lastIndexOf('.')
  if (dot > 0 && cleaned.length - dot <= 16) {
    const ext = cleaned.slice(dot)
    return `${cleaned.slice(0, 120 - ext.length)}${ext}`
  }
  return cleaned.slice(0, 120)
}

/** 通用附件目录：`~/.cache/starhive/chat-attachments/<scopeId>`。 */
export function chatAttachmentDir(home: string | undefined, scopeId: string): string {
  const base = home === undefined || home === '' ? '~' : home.replace(/\/+$/, '')
  return `${base}/${CHAT_ATTACHMENT_DIR}/${scopeId}`
}

/** 通用附件落盘路径：`~/.cache/starhive/chat-attachments/<scopeId>/<ts36>-<rand>-<safeName>`。 */
export function chatAttachmentPath(
  home: string | undefined,
  scopeId: string,
  rawName: string,
  now: number = Date.now(),
  random: string = Math.random().toString(36).slice(2, 10),
): string {
  return `${chatAttachmentDir(home, scopeId)}/${now.toString(36)}-${random}-${sanitizeAttachmentFilename(rawName)}`
}

/** 从剪贴板提取文件（图片与通用文件）；剪贴板含非空纯文本时放行默认文本粘贴。 */
export function filesFromClipboard(data: DataTransfer | null): File[] {
  if (data === null) return []
  if (data.getData('text/plain') !== '') return []
  const files: File[] = []
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file !== null) files.push(file)
  }
  if (files.length === 0) {
    for (const file of Array.from(data.files ?? [])) {
      files.push(file)
    }
  }
  return files
}

/** 格式化附件体积（B / KB / MB）。 */
export function formatAttachmentSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 判断附件是否适合在受控纯文本预览器中查看源码（含 SVG / HTML / XML / 代码 / 日志 / Markdown）。 */
export function isTextPreviewableAttachment(path: string, mimeType?: string): boolean {
  const normalizedMime = mimeType?.split(';')[0]?.trim().toLowerCase()
  if (normalizedMime !== undefined && normalizedMime !== '') {
    if (normalizedMime.startsWith('text/')) return true
    if (TEXT_PREVIEWABLE_MIMES.has(normalizedMime)) return true
  }
  const clean = path.split(/[?#]/)[0] ?? path
  const name = clean.split(/[\\/]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return false
  return TEXT_PREVIEWABLE_EXTS.has(name.slice(dot + 1).toLowerCase())
}

/** 判断路径是否位于对话/Idea 附件缓存目录（用于 HTML 预览器默认以纯文本源码打开防 XSS）。 */
export function isUploadedAttachmentStoragePath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/')
  return (
    normalized.includes('/.cache/starhive/chat-attachments/') ||
    normalized.includes('/.cache/starhive/bot-ideas/') ||
    normalized.startsWith('.cache/starhive/chat-attachments/') ||
    normalized.startsWith('.cache/starhive/bot-ideas/')
  )
}

/** 复用 downloadRemoteFile 安全下载远端附件（强制 application/octet-stream + 清理文件名），并统一弹出提示。 */
export async function downloadRemoteAttachment(
  connection: UiConnection | null,
  deviceId: string,
  target: { path: string; name?: string; mimeType?: string },
  onNotice?: (message: string) => void,
): Promise<void> {
  if (connection === null) return
  try {
    const filename = await downloadRemoteFile(
      connection,
      deviceId,
      target.path,
      undefined,
      target.name,
      target.mimeType,
    )
    onNotice?.(FILE_TREE_UI.downloadStarted(filename))
  } catch (error) {
    if (error instanceof FileTooLargeToDownloadError) {
      onNotice?.(FILE_TREE_UI.downloadTooLarge(formatMegabytes(error.limitBytes)))
    } else if (error instanceof DirectoryDownloadUnsupportedError) {
      onNotice?.(FILE_TREE_UI.downloadDirUnsupported)
    } else {
      onNotice?.(humanError(error))
    }
  }
}

export interface PendingChatAttachment {
  id: string
  kind?: 'image' | 'attachment'
  name: string
  sizeBytes?: number
  mimeType?: string
  /** 流式上传进度 0..1。 */
  progress?: number
  /** 本地预览（仅安全图片生成 object URL；非图片严格缺省防 XSS）。 */
  previewUrl?: string
  status: 'uploading' | 'ready' | 'error'
  attachment?: ChatAttachment
  error?: string
}

export interface ChatAttachmentsController {
  /** 待发送列表（兼容旧名 `images`）。 */
  images: readonly PendingChatAttachment[]
  /** 待发送列表别名。 */
  items: readonly PendingChatAttachment[]
  /** 有附件仍在上传，发送需等待。 */
  uploading: boolean
  /** 已上传成功、可随消息发送的附件。 */
  attachments: ChatAttachment[]
  add: (files: readonly File[]) => void
  remove: (id: string) => void
  clear: () => void
}

let attachmentCounter = 0

function normalizedOptionalMime(raw: string): string | undefined {
  const trimmed = raw.split(';')[0]?.trim().toLowerCase() ?? ''
  return trimmed.length >= 3 && isValidMimeType(trimmed) ? trimmed : undefined
}

/** 通用拖拽文件区 Hook：仅在拖拽包含文件且未禁用时激活，放手后将全部文件交给回调。 */
export function useFileDropZone(options: {
  disabled: boolean
  onDropFiles?: (files: File[]) => void
}): {
  dragging: boolean
  bind: {
    onDragOver: (event: DragEvent<HTMLElement>) => void
    onDragLeave: (event: DragEvent<HTMLElement>) => void
    onDrop: (event: DragEvent<HTMLElement>) => void
  }
} {
  const [dragging, setDragging] = useState(false)
  const { disabled, onDropFiles } = options
  return {
    dragging,
    bind: {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (disabled || onDropFiles === undefined) return
        if (!Array.from(event.dataTransfer.types).includes('Files')) return
        event.preventDefault()
        setDragging(true)
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragging(false)
        }
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        setDragging(false)
        if (disabled || onDropFiles === undefined) return
        const files = Array.from(event.dataTransfer.files)
        if (files.length === 0) return
        event.preventDefault()
        onDropFiles(files)
      },
    },
  }
}

export function useChatAttachments(options: {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  home: string | undefined
  onNotice: (message: string) => void
}): ChatAttachmentsController {
  const [items, setItems] = useState<PendingChatAttachment[]>([])
  const optionsRef = useRef(options)
  optionsRef.current = options
  const itemsRef = useRef<readonly PendingChatAttachment[]>(items)
  itemsRef.current = items
  const ownedPreviewUrlsRef = useRef(new Set<string>())
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    const owned = ownedPreviewUrlsRef.current
    return () => {
      mounted.current = false
      for (const url of owned) revokeChatImageObjectUrl(url)
      owned.clear()
    }
  }, [])

  const patch = useCallback((id: string, update: Partial<PendingChatAttachment>) => {
    if (!mounted.current) return
    setItems(current => current.map(item => (item.id === id ? { ...item, ...update } : item)))
  }, [])

  const upload = useCallback(
    async (id: string, file: File, kind: 'image' | 'attachment') => {
      const { connection, deviceId, chatId, home } = optionsRef.current
      if (connection === null) {
        patch(id, {
          status: 'error',
          error: kind === 'image' ? CHAT_UI.imageUploadFailed : CHAT_UI.fileUploadFailed,
        })
        return
      }
      try {
        if (kind === 'image') {
          const prepared = await prepareChatImage(file)
          const path = chatImagePath(home, chatId, prepared.mimeType)
          await connection.makeDirectory(deviceId, chatImageDir(home, chatId))
          await connection.writeFileBytes(deviceId, path, prepared.bytes, null)
          const url = createChatImageObjectUrl(
            new Blob([prepared.bytes as BlobPart], { type: prepared.mimeType }),
          )
          if (url !== null) rememberChatImagePreview(deviceId, path, url)
          patch(id, {
            status: 'ready',
            progress: 1,
            sizeBytes: prepared.bytes.byteLength,
            mimeType: prepared.mimeType,
            attachment: { kind: 'image', path, mimeType: prepared.mimeType },
          })
          return
        }

        const dir = chatAttachmentDir(home, chatId)
        const displayName = file.name.trim() !== '' ? file.name.trim().slice(0, 255) : 'attachment'
        const path = chatAttachmentPath(home, chatId, displayName)
        await connection.makeDirectory(deviceId, dir)
        await connection.uploadAttachmentFile(deviceId, path, file, (loaded, total) => {
          const ratio = total > 0 ? Math.min(1, loaded / total) : 1
          patch(id, { progress: ratio })
        })
        const mimeType = normalizedOptionalMime(file.type)
        patch(id, {
          status: 'ready',
          progress: 1,
          sizeBytes: file.size,
          ...(mimeType !== undefined ? { mimeType } : {}),
          attachment: {
            kind: 'attachment',
            path,
            name: displayName,
            sizeBytes: file.size,
            ...(mimeType !== undefined ? { mimeType } : {}),
          },
        })
      } catch (error) {
        patch(id, {
          status: 'error',
          error:
            error instanceof ChatImageError
              ? error.message
              : kind === 'image'
                ? CHAT_UI.imageUploadFailed
                : CHAT_UI.fileUploadFailed,
        })
      }
    },
    [patch],
  )

  const add = useCallback(
    (files: readonly File[]) => {
      if (files.length === 0) return
      const current = itemsRef.current
      const room = MAX_CHAT_ATTACHMENTS_PER_MESSAGE - current.length
      if (room <= 0) {
        optionsRef.current.onNotice(CHAT_UI.attachmentLimit(MAX_CHAT_ATTACHMENTS_PER_MESSAGE))
        return
      }
      if (files.length > room) {
        optionsRef.current.onNotice(CHAT_UI.attachmentLimit(MAX_CHAT_ATTACHMENTS_PER_MESSAGE))
      }

      let runningTotalBytes = current.reduce(
        (sum, item) => (item.status === 'error' ? sum : sum + (item.sizeBytes ?? 0)),
        0,
      )
      const candidates = files.slice(0, room)
      const accepted: Array<{ entry: PendingChatAttachment; file: File; kind: 'image' | 'attachment' }> = []

      for (const file of candidates) {
        const displayName = file.name.trim() !== '' ? file.name.trim() : CHAT_UI.pastedImage
        if (file.size > MAX_CHAT_ATTACHMENT_BYTES) {
          optionsRef.current.onNotice(CHAT_UI.fileTooLarge(displayName, MAX_ATTACHMENT_MIB))
          continue
        }
        if (runningTotalBytes + file.size > MAX_CHAT_ATTACHMENTS_TOTAL_BYTES) {
          optionsRef.current.onNotice(CHAT_UI.filesTotalTooLarge(MAX_TOTAL_MIB))
          break
        }
        runningTotalBytes += file.size
        attachmentCounter += 1
        const kind: 'image' | 'attachment' = isSafeRasterImageFile(file) ? 'image' : 'attachment'
        const previewUrl = kind === 'image' ? createChatImageObjectUrl(file) : null
        if (previewUrl !== null) ownedPreviewUrlsRef.current.add(previewUrl)
        const mimeType = normalizedOptionalMime(file.type)
        const entry: PendingChatAttachment = {
          id: `${kind === 'image' ? 'img' : 'att'}-${attachmentCounter}`,
          kind,
          name: displayName,
          sizeBytes: file.size,
          ...(mimeType !== undefined ? { mimeType } : {}),
          progress: 0,
          status: 'uploading',
          ...(previewUrl === null ? {} : { previewUrl }),
        }
        accepted.push({ entry, file, kind })
      }

      if (accepted.length === 0) return
      const nextList = [...current, ...accepted.map(item => item.entry)]
      itemsRef.current = nextList
      setItems(nextList)
      for (const { entry, file, kind } of accepted) {
        void upload(entry.id, file, kind)
      }
    },
    [upload],
  )

  const remove = useCallback((id: string) => {
    setItems(current => {
      const target = current.find(item => item.id === id)
      if (target?.previewUrl !== undefined) {
        ownedPreviewUrlsRef.current.delete(target.previewUrl)
        revokeChatImageObjectUrl(target.previewUrl)
      }
      const next = current.filter(item => item.id !== id)
      itemsRef.current = next
      return next
    })
  }, [])

  const clear = useCallback(() => {
    for (const url of ownedPreviewUrlsRef.current) revokeChatImageObjectUrl(url)
    ownedPreviewUrlsRef.current.clear()
    itemsRef.current = []
    setItems([])
  }, [])

  return {
    images: items,
    items,
    uploading: items.some(item => item.status === 'uploading'),
    attachments: items.flatMap(item =>
      item.status === 'ready' && item.attachment !== undefined ? [item.attachment] : [],
    ),
    add,
    remove,
    clear,
  }
}
