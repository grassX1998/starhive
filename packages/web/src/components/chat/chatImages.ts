import {
  CHAT_IMAGE_MIME_TYPES,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  type ChatAttachment,
  type ChatImageMimeType,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import { CHAT_UI } from '../../copy'
import type { UiConnection } from '../../conn/UiConnection'

/**
 * 对话图片（粘贴上传）。
 *
 * 图片不内联进 chat.send：先经 fs.mkdir + fs.write* 上传到设备
 * `~/.cache/starhive/chat-images/<chatId>/`，再以 `{kind:'image', path, mimeType}` 引用。
 * agent-host 按路径读取并交给引擎（Claude 内联 base64、Codex localImage、OpenCode file://）。
 */

export const CHAT_IMAGE_DIR = '.cache/starhive/chat-images'

/** 超过此边长的图片在上传前缩放（Claude 会把长边 >1568 的图再缩小，留余量）。 */
const MAX_IMAGE_EDGE = 2000

const EXTENSIONS: Record<ChatImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

export function isChatImageMimeType(value: string): value is ChatImageMimeType {
  return (CHAT_IMAGE_MIME_TYPES as readonly string[]).includes(value)
}

/** 设备上的图片目录；home 已知时用绝对路径（便于本地预览缓存与回放路径一致），否则用 `~/`。 */
export function chatImageDir(home: string | undefined, chatId: string): string {
  const base = home === undefined || home === '' ? '~' : home.replace(/\/+$/, '')
  return `${base}/${CHAT_IMAGE_DIR}/${chatId}`
}

export function chatImagePath(
  home: string | undefined,
  chatId: string,
  mimeType: ChatImageMimeType,
  now: number = Date.now(),
  random: string = Math.random().toString(36).slice(2, 10),
): string {
  return `${chatImageDir(home, chatId)}/${now.toString(36)}-${random}.${EXTENSIONS[mimeType]}`
}

/** 从剪贴板取图片文件；剪贴板里有纯文本时让默认粘贴生效（如从 Excel 复制会同时带图片）。 */
export function imagesFromClipboard(data: DataTransfer | null): File[] {
  if (data === null) return []
  if (data.getData('text/plain') !== '') return []
  const files: File[] = []
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
    const file = item.getAsFile()
    if (file !== null) files.push(file)
  }
  if (files.length === 0) {
    for (const file of Array.from(data.files ?? [])) {
      if (file.type.startsWith('image/')) files.push(file)
    }
  }
  return files
}

async function blobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer())
  // jsdom 旧版 Blob 无 arrayBuffer。
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsArrayBuffer(blob)
  })
}

async function imageSize(blob: Blob): Promise<{ width: number; height: number } | null> {
  if (typeof createImageBitmap !== 'function') return null
  try {
    const bitmap = await createImageBitmap(blob)
    const size = { width: bitmap.width, height: bitmap.height }
    bitmap.close()
    return size
  } catch {
    return null
  }
}

/** 用 canvas 缩放并重编码为 JPEG，直到不超过上限；浏览器不支持时返回 null。 */
async function reencode(blob: Blob, maxBytes: number): Promise<Blob | null> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(blob)
  } catch {
    return null
  }
  try {
    let scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height))
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      const context = canvas.getContext('2d')
      if (context === null) return null
      // JPEG 无透明通道：先铺白底，避免透明截图变黑。
      context.fillStyle = '#fff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      const encoded = await new Promise<Blob | null>(resolve =>
        canvas.toBlob(resolve, 'image/jpeg', 0.88),
      )
      if (encoded === null) return null
      if (encoded.size <= maxBytes) return encoded
      scale *= 0.75
    }
    return null
  } finally {
    bitmap.close()
  }
}

export class ChatImageError extends Error {}

/**
 * 上传前规整：格式受支持、不超过 MAX_CHAT_IMAGE_BYTES 且边长不过大时原样上传；
 * 否则缩放并重编码为 JPEG。无法处理时抛 ChatImageError（文案可直接展示）。
 */
export async function prepareChatImage(
  blob: Blob,
): Promise<{ bytes: Uint8Array; mimeType: ChatImageMimeType }> {
  if (isChatImageMimeType(blob.type) && blob.size <= MAX_CHAT_IMAGE_BYTES) {
    const size = await imageSize(blob)
    if (size === null || Math.max(size.width, size.height) <= MAX_IMAGE_EDGE) {
      return { bytes: await blobBytes(blob), mimeType: blob.type }
    }
  }
  const encoded = await reencode(blob, MAX_CHAT_IMAGE_BYTES)
  if (encoded === null) {
    throw new ChatImageError(
      isChatImageMimeType(blob.type) ? CHAT_UI.imageTooLarge : CHAT_UI.imageUnsupported,
    )
  }
  return { bytes: await blobBytes(encoded), mimeType: 'image/jpeg' }
}

// ---------------------------------------------------------------------------
// 预览缓存（有界 LRU + Blob URL 自动回收）：刚粘贴的图片直接复用本地 object URL；历史消息按需经 fs.read 拉取。
// ---------------------------------------------------------------------------

export const MAX_CHAT_IMAGE_PREVIEW_CACHE = 128

interface PreviewCacheEntry {
  promise: Promise<string>
  url?: string
}

const previews = new Map<string, PreviewCacheEntry>()
const previewEvictionListeners = new Set<(url: string) => void>()

export function onChatImagePreviewEvicted(listener: (url: string) => void): () => void {
  previewEvictionListeners.add(listener)
  return () => previewEvictionListeners.delete(listener)
}

function previewKey(deviceId: string, path: string): string {
  return `${deviceId}\n${path}`
}

function createObjectUrl(blob: Blob): string | null {
  if (typeof URL.createObjectURL !== 'function') return null
  return URL.createObjectURL(blob)
}

function revokeObjectUrl(url: string | undefined): void {
  if (url === undefined || !url.startsWith('blob:')) return
  if (typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
  for (const listener of previewEvictionListeners) {
    listener(url)
  }
}

function touchPreviewLru(key: string, entry: PreviewCacheEntry): void {
  previews.delete(key)
  previews.set(key, entry)
  while (previews.size > MAX_CHAT_IMAGE_PREVIEW_CACHE) {
    const oldestKey = previews.keys().next().value
    if (oldestKey === undefined) break
    const oldest = previews.get(oldestKey)
    previews.delete(oldestKey)
    if (oldest?.url !== undefined) revokeObjectUrl(oldest.url)
  }
}

export function rememberChatImagePreview(deviceId: string, path: string, url: string): void {
  const key = previewKey(deviceId, path)
  const existing = previews.get(key)
  if (existing?.url !== undefined && existing.url !== url) {
    revokeObjectUrl(existing.url)
  }
  touchPreviewLru(key, { promise: Promise.resolve(url), url })
}

/** 读取设备上的图片并生成 object URL；同一路径命中 LRU 缓存，淘汰时自动 revokeObjectURL，失败后允许重试。 */
export function loadChatImagePreview(
  connection: UiConnection,
  deviceId: string,
  path: string,
  mimeType: string,
  maxBytes = MAX_CHAT_IMAGE_BYTES,
): Promise<string> {
  const key = previewKey(deviceId, path)
  const cached = previews.get(key)
  if (cached !== undefined) {
    touchPreviewLru(key, cached)
    return cached.promise
  }
  const entry: PreviewCacheEntry = {
    promise: Promise.resolve(''),
  }
  const loading = connection
    .readFileBytes(deviceId, path, maxBytes)
    .then(bytes => {
      const url = createObjectUrl(new Blob([bytes as BlobPart], { type: mimeType }))
      if (url === null) throw new Error('object URL unsupported')
      if (previews.get(key) === entry) {
        entry.url = url
      } else {
        // 加载期间已被淘汰或重置，直接回收避免孤儿 Blob URL 泄漏。
        revokeObjectUrl(url)
      }
      return url
    })
  entry.promise = loading
  touchPreviewLru(key, entry)
  loading.catch(() => {
    if (previews.get(key) === entry) previews.delete(key)
  })
  return loading
}

/** 测试用：清空预览缓存并回收已创建的 Blob URL。 */
export function resetChatImagePreviews(): void {
  for (const entry of previews.values()) {
    if (entry.url !== undefined) revokeObjectUrl(entry.url)
  }
  previews.clear()
}

// ---------------------------------------------------------------------------
// 输入区待发送图片
// ---------------------------------------------------------------------------

export interface PendingChatImage {
  id: string
  name: string
  /** 本地预览（object URL）；环境不支持时缺省。 */
  previewUrl?: string
  status: 'uploading' | 'ready' | 'error'
  attachment?: ChatAttachment
  error?: string
}

export interface ChatImagesController {
  images: readonly PendingChatImage[]
  /** 有图片仍在上传，发送需等待。 */
  uploading: boolean
  /** 已上传成功、可随消息发送的附件。 */
  attachments: ChatAttachment[]
  add: (files: readonly File[]) => void
  remove: (id: string) => void
  clear: () => void
}

let imageCounter = 0

export function useChatImages(options: {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  home: string | undefined
  onNotice: (message: string) => void
}): ChatImagesController {
  const [images, setImages] = useState<PendingChatImage[]>([])
  const optionsRef = useRef(options)
  optionsRef.current = options
  const countRef = useRef(0)
  countRef.current = images.length
  const ownedPreviewUrlsRef = useRef(new Set<string>())
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    const owned = ownedPreviewUrlsRef.current
    return () => {
      mounted.current = false
      for (const url of owned) revokeObjectUrl(url)
      owned.clear()
    }
  }, [])

  const patch = useCallback((id: string, update: Partial<PendingChatImage>) => {
    if (!mounted.current) return
    setImages(current => current.map(image => (image.id === id ? { ...image, ...update } : image)))
  }, [])

  const upload = useCallback(
    async (id: string, file: File) => {
      const { connection, deviceId, chatId, home } = optionsRef.current
      if (connection === null) {
        patch(id, { status: 'error', error: CHAT_UI.imageUploadFailed })
        return
      }
      try {
        const prepared = await prepareChatImage(file)
        const path = chatImagePath(home, chatId, prepared.mimeType)
        await connection.makeDirectory(deviceId, chatImageDir(home, chatId))
        await connection.writeFileBytes(deviceId, path, prepared.bytes, null)
        const url = createObjectUrl(new Blob([prepared.bytes as BlobPart], { type: prepared.mimeType }))
        if (url !== null) rememberChatImagePreview(deviceId, path, url)
        patch(id, {
          status: 'ready',
          attachment: { kind: 'image', path, mimeType: prepared.mimeType },
        })
      } catch (error) {
        patch(id, {
          status: 'error',
          error: error instanceof ChatImageError ? error.message : CHAT_UI.imageUploadFailed,
        })
      }
    },
    [patch],
  )

  const add = useCallback(
    (files: readonly File[]) => {
      const room = MAX_CHAT_IMAGES_PER_MESSAGE - countRef.current
      if (room <= 0) {
        optionsRef.current.onNotice(CHAT_UI.imageLimit(MAX_CHAT_IMAGES_PER_MESSAGE))
        return
      }
      if (files.length > room) {
        optionsRef.current.onNotice(CHAT_UI.imageLimit(MAX_CHAT_IMAGES_PER_MESSAGE))
      }
      const accepted = files.slice(0, room)
      countRef.current += accepted.length
      const entries = accepted.map(file => {
        imageCounter += 1
        const previewUrl = createObjectUrl(file)
        if (previewUrl !== null) ownedPreviewUrlsRef.current.add(previewUrl)
        const entry: PendingChatImage = {
          id: `img-${imageCounter}`,
          name: file.name !== '' ? file.name : CHAT_UI.pastedImage,
          status: 'uploading',
          ...(previewUrl === null ? {} : { previewUrl }),
        }
        return { entry, file }
      })
      setImages(current => [...current, ...entries.map(item => item.entry)])
      for (const { entry, file } of entries) void upload(entry.id, file)
    },
    [upload],
  )

  const remove = useCallback((id: string) => {
    setImages(current => {
      const target = current.find(image => image.id === id)
      if (target?.previewUrl !== undefined) {
        ownedPreviewUrlsRef.current.delete(target.previewUrl)
        revokeObjectUrl(target.previewUrl)
      }
      return current.filter(image => image.id !== id)
    })
  }, [])

  const clear = useCallback(() => {
    for (const url of ownedPreviewUrlsRef.current) revokeObjectUrl(url)
    ownedPreviewUrlsRef.current.clear()
    setImages([])
  }, [])

  return {
    images,
    uploading: images.some(image => image.status === 'uploading'),
    attachments: images.flatMap(image =>
      image.status === 'ready' && image.attachment !== undefined ? [image.attachment] : [],
    ),
    add,
    remove,
    clear,
  }
}
