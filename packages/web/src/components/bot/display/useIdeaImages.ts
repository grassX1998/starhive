import {
  BOT_IDEA_IMAGE_DIR,
  BOT_IDEA_MAX_ATTACHMENTS,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS_TOTAL_BYTES,
  isValidMimeType,
  safeBotIdeaDirName,
  type BotIdeaAttachment,
  type BotIdeaImage,
  type ChatImageMimeType,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { UiConnection } from '../../../conn/UiConnection'
import { CHAT_UI } from '../../../copy'
import {
  downloadRemoteAttachment,
  isSafeRasterImageFile,
  sanitizeAttachmentFilename,
} from '../../chat/chatAttachments'
import {
  ChatImageError,
  loadChatImagePreview,
  prepareChatImage,
  rememberChatImagePreview,
} from '../../chat/chatImages'
import type { FileAttachmentCardTarget } from '../../chat/FileAttachmentCard'

const IDEA_IMAGE_EXTENSIONS: Record<ChatImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

const MAX_ATTACHMENT_MIB = Math.round(MAX_CHAT_ATTACHMENT_BYTES / (1024 * 1024))
const MAX_TOTAL_MIB = Math.round(MAX_CHAT_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024))

export interface IdeaImageBridge {
  uploadImage: (file: File) => Promise<BotIdeaImage>
  uploadAttachment?: (
    file: File,
    onProgress?: (loaded: number, total: number) => void,
  ) => Promise<BotIdeaAttachment>
  loadImage: (path: string, mimeType: ChatImageMimeType) => Promise<string>
  downloadAttachment?: (target: FileAttachmentCardTarget) => Promise<void>
  openFile?: (path: string) => void
}

export function ideaImageDir(home: string | undefined, botId: string): string {
  const base = home === undefined || home === '' ? '~' : home.replace(/\/+$/, '')
  return `${base}/${BOT_IDEA_IMAGE_DIR}/${safeBotIdeaDirName(botId)}`
}

export function ideaImagePath(
  home: string | undefined,
  botId: string,
  mimeType: ChatImageMimeType,
  now: number = Date.now(),
  random: string = Math.random().toString(36).slice(2, 10),
): string {
  return `${ideaImageDir(home, botId)}/${now.toString(36)}-${random}.${IDEA_IMAGE_EXTENSIONS[mimeType]}`
}

export function ideaAttachmentPath(
  home: string | undefined,
  botId: string,
  rawName: string,
  now: number = Date.now(),
  random: string = Math.random().toString(36).slice(2, 10),
): string {
  return `${ideaImageDir(home, botId)}/${now.toString(36)}-${random}-${sanitizeAttachmentFilename(rawName)}`
}

/** 纯附件录入时自动生成的可读默认标题，维持协议层 `title` 非空契约。 */
export function defaultTitleForIdeaImages(
  images: readonly BotIdeaImage[],
  attachments: readonly BotIdeaAttachment[] = [],
): string {
  if (attachments.length > 0 && images.length === 0) {
    return `附件想法（${attachments.length} 个文件）`
  }
  if (attachments.length > 0 && images.length > 0) {
    return `附件想法（${images.length + attachments.length} 个附件）`
  }
  const count = Math.max(1, images.length)
  return `图片想法（${count} 张截图）`
}

function createLocalObjectUrl(blob: Blob): string | null {
  if (typeof URL.createObjectURL !== 'function') return null
  return URL.createObjectURL(blob)
}

function revokeLocalObjectUrl(url: string | undefined): void {
  if (url === undefined || !url.startsWith('blob:')) return
  if (typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

function normalizedOptionalMime(raw: string): string | undefined {
  const trimmed = raw.split(';')[0]?.trim().toLowerCase() ?? ''
  return trimmed.length >= 3 && isValidMimeType(trimmed) ? trimmed : undefined
}

/** 基于 UiConnection 构造 Idea List 专属宿主机图片/通用附件上传、预览与安全下载桥接。 */
export function createIdeaImageBridge(options: {
  connection: UiConnection | null | undefined
  hostDeviceId: string
  botId: string
  hostHome?: string
  onNotice?: (message: string) => void
  onOpenFile?: (path: string) => void
}): IdeaImageBridge | undefined {
  const { connection, hostDeviceId, botId, hostHome, onNotice, onOpenFile } = options
  if (connection === null || connection === undefined) return undefined

  const uploadImage = async (file: File): Promise<BotIdeaImage> => {
    const prepared = await prepareChatImage(file)
    const dir = ideaImageDir(hostHome, botId)
    const path = ideaImagePath(hostHome, botId, prepared.mimeType)
    await connection.makeDirectory(hostDeviceId, dir)
    await connection.writeFileBytes(hostDeviceId, path, prepared.bytes, null)
    const previewUrl = createLocalObjectUrl(
      new Blob([prepared.bytes as BlobPart], { type: prepared.mimeType }),
    )
    if (previewUrl !== null) {
      rememberChatImagePreview(hostDeviceId, path, previewUrl)
    }
    const cleanName = file.name.trim().slice(0, 200)
    return {
      path,
      mimeType: prepared.mimeType,
      ...(cleanName.length > 0 ? { name: cleanName } : {}),
    }
  }

  return {
    uploadImage,
    uploadAttachment: async (
      file: File,
      onProgress?: (loaded: number, total: number) => void,
    ): Promise<BotIdeaAttachment> => {
      if (isSafeRasterImageFile(file)) {
        const img = await uploadImage(file)
        onProgress?.(file.size, file.size)
        return {
          kind: 'image',
          path: img.path,
          mimeType: img.mimeType,
          ...(img.name !== undefined ? { name: img.name } : {}),
          sizeBytes: file.size,
        }
      }
      const dir = ideaImageDir(hostHome, botId)
      const displayName = file.name.trim() !== '' ? file.name.trim().slice(0, 255) : 'attachment'
      const path = ideaAttachmentPath(hostHome, botId, displayName)
      await connection.makeDirectory(hostDeviceId, dir)
      await connection.uploadAttachmentFile(hostDeviceId, path, file, onProgress)
      const mimeType = normalizedOptionalMime(file.type)
      return {
        kind: 'attachment',
        path,
        name: displayName,
        sizeBytes: file.size,
        ...(mimeType !== undefined ? { mimeType } : {}),
      }
    },
    loadImage: (path: string, mimeType: ChatImageMimeType): Promise<string> =>
      loadChatImagePreview(connection, hostDeviceId, path, mimeType),
    downloadAttachment: (target: FileAttachmentCardTarget): Promise<void> =>
      downloadRemoteAttachment(connection, hostDeviceId, target, onNotice),
    ...(onOpenFile !== undefined ? { openFile: onOpenFile } : {}),
  }
}

export interface DraftIdeaImage {
  id: string
  kind?: 'image' | 'attachment'
  name: string
  sizeBytes?: number
  mimeType?: string
  progress?: number
  status: 'uploading' | 'ready' | 'error'
  previewUrl?: string
  image?: BotIdeaImage
  attachment?: BotIdeaAttachment
  error?: string
}

export interface IdeaImageDraftController {
  items: readonly DraftIdeaImage[]
  uploading: boolean
  readyImages: BotIdeaImage[]
  readyAttachments: BotIdeaAttachment[]
  notice: string | null
  clearNotice: () => void
  addFiles: (files: readonly File[]) => void
  remove: (id: string) => void
  reset: (
    initialImages?: readonly BotIdeaImage[],
    initialAttachments?: readonly BotIdeaAttachment[],
  ) => void
}

let draftImageCounter = 0

function makeInitialDraftItems(
  initialImages?: readonly BotIdeaImage[],
  initialAttachments?: readonly BotIdeaAttachment[],
): DraftIdeaImage[] {
  const out: DraftIdeaImage[] = []
  const seen = new Set<string>()
  for (const img of initialImages ?? []) {
    seen.add(img.path)
    draftImageCounter += 1
    out.push({
      id: `idea-img-${draftImageCounter}`,
      kind: 'image',
      name: img.name ?? img.path.split('/').pop() ?? CHAT_UI.pastedImage,
      mimeType: img.mimeType,
      status: 'ready',
      image: img,
    })
  }
  for (const att of initialAttachments ?? []) {
    if (seen.has(att.path)) continue
    seen.add(att.path)
    draftImageCounter += 1
    out.push({
      id: `idea-att-${draftImageCounter}`,
      kind: att.kind,
      name: att.name ?? att.path.split('/').pop() ?? 'attachment',
      ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
      ...(att.mimeType !== undefined ? { mimeType: att.mimeType } : {}),
      status: 'ready',
      ...(att.kind === 'image' && att.mimeType !== undefined
        ? {
            image: {
              path: att.path,
              mimeType: att.mimeType as ChatImageMimeType,
              ...(att.name !== undefined ? { name: att.name } : {}),
            },
          }
        : { attachment: att }),
    })
  }
  return out
}

export function useIdeaImageDraft(options: {
  imageBridge?: IdeaImageBridge
  initialImages?: readonly BotIdeaImage[]
  initialAttachments?: readonly BotIdeaAttachment[]
}): IdeaImageDraftController {
  const [items, setItems] = useState<DraftIdeaImage[]>(() =>
    makeInitialDraftItems(options.initialImages, options.initialAttachments),
  )
  const [notice, setNotice] = useState<string | null>(null)
  const bridgeRef = useRef(options.imageBridge)
  bridgeRef.current = options.imageBridge
  const itemsRef = useRef<readonly DraftIdeaImage[]>(items)
  itemsRef.current = items
  const ownedUrlsRef = useRef(new Set<string>())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    const owned = ownedUrlsRef.current
    return () => {
      mountedRef.current = false
      for (const url of owned) revokeLocalObjectUrl(url)
      owned.clear()
    }
  }, [])

  const patch = useCallback((id: string, update: Partial<DraftIdeaImage>) => {
    if (!mountedRef.current) return
    setItems(current => {
      const next = current.map(item => (item.id === id ? { ...item, ...update } : item))
      itemsRef.current = next
      return next
    })
  }, [])

  const upload = useCallback(
    async (id: string, file: File, kind: 'image' | 'attachment') => {
      const bridge = bridgeRef.current
      if (bridge === undefined) {
        patch(id, { status: 'error', error: '当前环境暂不支持上传附件' })
        return
      }
      try {
        if (kind === 'image') {
          const uploaded = await bridge.uploadImage(file)
          patch(id, { status: 'ready', progress: 1, image: uploaded })
          return
        }
        if (bridge.uploadAttachment === undefined) {
          patch(id, { status: 'error', error: '当前环境暂不支持上传非图片文件' })
          return
        }
        const uploaded = await bridge.uploadAttachment(file, (loaded, total) => {
          patch(id, { progress: total > 0 ? Math.min(1, loaded / total) : 1 })
        })
        patch(id, { status: 'ready', progress: 1, attachment: uploaded })
      } catch (err) {
        const msg =
          err instanceof ChatImageError
            ? err.message
            : err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : kind === 'image'
                ? CHAT_UI.imageUploadFailed
                : CHAT_UI.fileUploadFailed
        patch(id, { status: 'error', error: msg })
        if (mountedRef.current) setNotice(`附件上传失败：${msg}`)
      }
    },
    [patch],
  )

  const addFiles = useCallback(
    (files: readonly File[]) => {
      if (files.length === 0) return
      const current = itemsRef.current
      const room = BOT_IDEA_MAX_ATTACHMENTS - current.length
      if (room <= 0) {
        setNotice(`单条 Idea 最多附带 ${BOT_IDEA_MAX_ATTACHMENTS} 个附件`)
        return
      }
      if (files.length > room) {
        setNotice(`单条 Idea 最多附带 ${BOT_IDEA_MAX_ATTACHMENTS} 个附件，已自动截取前 ${room} 个`)
      } else {
        setNotice(null)
      }
      let runningTotalBytes = current.reduce(
        (sum, item) => (item.status === 'error' ? sum : sum + (item.sizeBytes ?? 0)),
        0,
      )
      const candidates = files.slice(0, room)
      const nextEntries: Array<{ entry: DraftIdeaImage; file: File; kind: 'image' | 'attachment' }> = []
      for (const file of candidates) {
        const displayName = file.name.trim() !== '' ? file.name.trim() : CHAT_UI.pastedImage
        if (file.size > MAX_CHAT_ATTACHMENT_BYTES) {
          setNotice(CHAT_UI.fileTooLarge(displayName, MAX_ATTACHMENT_MIB))
          continue
        }
        if (runningTotalBytes + file.size > MAX_CHAT_ATTACHMENTS_TOTAL_BYTES) {
          setNotice(CHAT_UI.filesTotalTooLarge(MAX_TOTAL_MIB))
          break
        }
        runningTotalBytes += file.size
        draftImageCounter += 1
        const kind: 'image' | 'attachment' = isSafeRasterImageFile(file) ? 'image' : 'attachment'
        const previewUrl = kind === 'image' ? createLocalObjectUrl(file) : null
        if (previewUrl !== null) ownedUrlsRef.current.add(previewUrl)
        const mimeType = normalizedOptionalMime(file.type)
        const entry: DraftIdeaImage = {
          id: `idea-${kind === 'image' ? 'img' : 'att'}-${draftImageCounter}`,
          kind,
          name: displayName,
          sizeBytes: file.size,
          ...(mimeType !== undefined ? { mimeType } : {}),
          progress: 0,
          status: 'uploading',
          ...(previewUrl !== null ? { previewUrl } : {}),
        }
        nextEntries.push({ entry, file, kind })
      }
      if (nextEntries.length === 0) return
      const nextList = [...current, ...nextEntries.map(x => x.entry)]
      itemsRef.current = nextList
      setItems(nextList)
      for (const { entry, file, kind } of nextEntries) void upload(entry.id, file, kind)
    },
    [upload],
  )

  const remove = useCallback((id: string) => {
    setItems(current => {
      const target = current.find(item => item.id === id)
      if (target?.previewUrl !== undefined) {
        ownedUrlsRef.current.delete(target.previewUrl)
        revokeLocalObjectUrl(target.previewUrl)
      }
      const next = current.filter(item => item.id !== id)
      itemsRef.current = next
      return next
    })
  }, [])

  const reset = useCallback(
    (initialImages?: readonly BotIdeaImage[], initialAttachments?: readonly BotIdeaAttachment[]) => {
      for (const url of ownedUrlsRef.current) revokeLocalObjectUrl(url)
      ownedUrlsRef.current.clear()
      const next = makeInitialDraftItems(initialImages, initialAttachments)
      itemsRef.current = next
      setItems(next)
      setNotice(null)
    },
    [],
  )

  const clearNotice = useCallback(() => setNotice(null), [])

  return {
    items,
    uploading: items.some(item => item.status === 'uploading'),
    readyImages: items.flatMap(item =>
      item.status === 'ready' && item.kind !== 'attachment' && item.image !== undefined
        ? [item.image]
        : [],
    ),
    readyAttachments: items.flatMap(item =>
      item.status === 'ready' && item.kind === 'attachment' && item.attachment !== undefined
        ? [item.attachment]
        : [],
    ),
    notice,
    clearNotice,
    addFiles,
    remove,
    reset,
  }
}
