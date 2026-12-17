import {
  BOT_IDEA_IMAGE_DIR,
  BOT_IDEA_MAX_IMAGES,
  safeBotIdeaDirName,
  type BotIdeaImage,
  type ChatImageMimeType,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { UiConnection } from '../../../conn/UiConnection'
import { CHAT_UI } from '../../../copy'
import {
  ChatImageError,
  loadChatImagePreview,
  prepareChatImage,
  rememberChatImagePreview,
} from '../../chat/chatImages'

const IDEA_IMAGE_EXTENSIONS: Record<ChatImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

export interface IdeaImageBridge {
  uploadImage: (file: File) => Promise<BotIdeaImage>
  loadImage: (path: string, mimeType: ChatImageMimeType) => Promise<string>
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

/** 纯图片录入时自动生成的可读默认标题，维持协议层 `title` 非空契约。 */
export function defaultTitleForIdeaImages(images: readonly BotIdeaImage[]): string {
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

/** 基于 UiConnection 构造 Idea List 专属宿主机图片上传与预览加载桥接。 */
export function createIdeaImageBridge(options: {
  connection: UiConnection | null | undefined
  hostDeviceId: string
  botId: string
  hostHome?: string
}): IdeaImageBridge | undefined {
  const { connection, hostDeviceId, botId, hostHome } = options
  if (connection === null || connection === undefined) return undefined
  return {
    uploadImage: async (file: File): Promise<BotIdeaImage> => {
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
    },
    loadImage: (path: string, mimeType: ChatImageMimeType): Promise<string> =>
      loadChatImagePreview(connection, hostDeviceId, path, mimeType),
  }
}

export interface DraftIdeaImage {
  id: string
  name: string
  status: 'uploading' | 'ready' | 'error'
  previewUrl?: string
  image?: BotIdeaImage
  error?: string
}

export interface IdeaImageDraftController {
  items: readonly DraftIdeaImage[]
  uploading: boolean
  readyImages: BotIdeaImage[]
  notice: string | null
  clearNotice: () => void
  addFiles: (files: readonly File[]) => void
  remove: (id: string) => void
  reset: (initialImages?: readonly BotIdeaImage[]) => void
}

let draftImageCounter = 0

function makeInitialDraftItems(initialImages?: readonly BotIdeaImage[]): DraftIdeaImage[] {
  if (initialImages === undefined || initialImages.length === 0) return []
  return initialImages.map(img => {
    draftImageCounter += 1
    return {
      id: `idea-img-${draftImageCounter}`,
      name: img.name ?? img.path.split('/').pop() ?? CHAT_UI.pastedImage,
      status: 'ready',
      image: img,
    }
  })
}

export function useIdeaImageDraft(options: {
  imageBridge?: IdeaImageBridge
  initialImages?: readonly BotIdeaImage[]
}): IdeaImageDraftController {
  const [items, setItems] = useState<DraftIdeaImage[]>(() =>
    makeInitialDraftItems(options.initialImages),
  )
  const [notice, setNotice] = useState<string | null>(null)
  const bridgeRef = useRef(options.imageBridge)
  bridgeRef.current = options.imageBridge
  const countRef = useRef(items.length)
  countRef.current = items.length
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
    setItems(current => current.map(item => (item.id === id ? { ...item, ...update } : item)))
  }, [])

  const upload = useCallback(
    async (id: string, file: File) => {
      const bridge = bridgeRef.current
      if (bridge === undefined) {
        patch(id, { status: 'error', error: '当前环境暂不支持上传图片' })
        return
      }
      try {
        const uploaded = await bridge.uploadImage(file)
        patch(id, { status: 'ready', image: uploaded })
      } catch (err) {
        const msg =
          err instanceof ChatImageError
            ? err.message
            : err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : CHAT_UI.imageUploadFailed
        patch(id, { status: 'error', error: msg })
        if (mountedRef.current) setNotice(`图片上传失败：${msg}`)
      }
    },
    [patch],
  )

  const addFiles = useCallback(
    (files: readonly File[]) => {
      const imageFiles = files.filter(f => f.type === '' || f.type.startsWith('image/'))
      if (imageFiles.length === 0) return
      const room = BOT_IDEA_MAX_IMAGES - countRef.current
      if (room <= 0) {
        setNotice(`单条 Idea 最多附带 ${BOT_IDEA_MAX_IMAGES} 张图片`)
        return
      }
      if (imageFiles.length > room) {
        setNotice(`单条 Idea 最多附带 ${BOT_IDEA_MAX_IMAGES} 张图片，已自动截取前 ${room} 张`)
      } else {
        setNotice(null)
      }
      const accepted = imageFiles.slice(0, room)
      countRef.current += accepted.length
      const nextEntries = accepted.map(file => {
        draftImageCounter += 1
        const previewUrl = createLocalObjectUrl(file)
        if (previewUrl !== null) ownedUrlsRef.current.add(previewUrl)
        const entry: DraftIdeaImage = {
          id: `idea-img-${draftImageCounter}`,
          name: file.name.trim() !== '' ? file.name.trim() : CHAT_UI.pastedImage,
          status: 'uploading',
          ...(previewUrl !== null ? { previewUrl } : {}),
        }
        return { entry, file }
      })
      setItems(current => [...current, ...nextEntries.map(x => x.entry)])
      for (const { entry, file } of nextEntries) void upload(entry.id, file)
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
      countRef.current = next.length
      return next
    })
  }, [])

  const reset = useCallback((initialImages?: readonly BotIdeaImage[]) => {
    for (const url of ownedUrlsRef.current) revokeLocalObjectUrl(url)
    ownedUrlsRef.current.clear()
    const next = makeInitialDraftItems(initialImages)
    countRef.current = next.length
    setItems(next)
    setNotice(null)
  }, [])

  const clearNotice = useCallback(() => setNotice(null), [])

  return {
    items,
    uploading: items.some(item => item.status === 'uploading'),
    readyImages: items.flatMap(item =>
      item.status === 'ready' && item.image !== undefined ? [item.image] : [],
    ),
    notice,
    clearNotice,
    addFiles,
    remove,
    reset,
  }
}
