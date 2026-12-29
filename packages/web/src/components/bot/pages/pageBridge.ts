import type {
  BotUiBundleFile,
  BotUiListProjectFilesResponse,
  BotUiPageBundle,
  BotUiReadDataResponse,
  BotUiReadProjectFileResponse,
} from '@starhive/protocol'

import type { ResolvedScheme } from '../../../state/persistence'
import { themeToCssVars, type StarhiveTheme } from '../../../theme'
import { sanitizeDownloadFilename } from '../../editor/fileDownload'
import { resolveBundleRelative } from './moduleSpecifierRewriter'

/** 4A 交互回流限频：单页 10 秒内最多 10 次请求，防止弹窗或预填轰炸。 */
export const BOT_PAGE_INTERACTION_LIMIT = 10
export const BOT_PAGE_INTERACTION_WINDOW_MS = 10_000
const MAX_PREFILL_CHARS = 16_000
const BOT_PAGE_SWIPE_MAX_DX = 2_000

export type BotPageSwipePhase = 'start' | 'move' | 'end' | 'cancel'

export type BotPageAssetMode = 'preview' | 'download'
export type BotPageAssetPreviewKind = 'pdf' | 'image' | 'download'

export interface BotPageOpenAssetRequest {
  file?: BotUiBundleFile
  path: string
  mode: BotPageAssetMode
  filename: string
}

export interface BotPageOpenAssetResult {
  opened: boolean
  mode: BotPageAssetMode
  path: string
  filename: string
}

const SAFE_PREVIEW_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/x-icon',
  'image/bmp',
  'image/avif',
])

const ACTIVE_CONTENT_EXTS = new Set(['html', 'htm', 'svg', 'xml', 'xhtml', 'js', 'mjs', 'cjs'])

/** 解析并校验页面静态资源路径，强制命中当前 `bundle.files` 白名单。 */
export function resolveBundleAssetFile(
  bundle: Pick<BotUiPageBundle, 'entry' | 'files'>,
  rawPath: string,
): BotUiBundleFile {
  const idx = bundle.entry.lastIndexOf('/')
  const entryDir = idx === -1 ? '' : bundle.entry.slice(0, idx)
  const resolved = resolveBundleRelative(entryDir, rawPath)
  if (resolved === null || resolved.length === 0) {
    throw new Error('资源路径非法或超出当前页面目录')
  }
  const matched = bundle.files.find(file => file.path === resolved)
  if (matched === undefined) {
    throw new Error(`页面 Bundle 中不存在资源：${resolved}`)
  }
  return matched
}

/** 按需将 `BotUiBundleFile` 解码为二进制字节数组。 */
export function decodeBundleFileBytes(file: BotUiBundleFile): Uint8Array<ArrayBuffer> {
  if (file.encoding === 'base64') {
    const binary = atob(file.content)
    const buffer = new ArrayBuffer(binary.length)
    const bytes = new Uint8Array(buffer)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  }
  const encoded = new TextEncoder().encode(file.content)
  const buffer = new ArrayBuffer(encoded.byteLength)
  const copy = new Uint8Array(buffer)
  copy.set(encoded)
  return copy
}

/**
 * 判定 Bundle 静态资源的宿主呈现方式（反 XSS 严格白名单）：
 * - 仅 `.pdf` (`application/pdf`) 与安全位图图片允许内联预览；
 * - HTML / SVG / XML / JS 等主动可执行内容及所有其他类型强制降级为安全下载（`application/octet-stream`）。
 */
export function classifyAssetPreviewKind(file: BotUiBundleFile): BotPageAssetPreviewKind {
  const mime = file.mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  const dotIdx = file.path.lastIndexOf('.')
  const ext = dotIdx === -1 ? '' : file.path.slice(dotIdx + 1).toLowerCase()
  if (ACTIVE_CONTENT_EXTS.has(ext)) {
    return 'download'
  }
  if (mime === 'application/pdf' && ext === 'pdf') {
    return 'pdf'
  }
  if (SAFE_PREVIEW_IMAGE_MIMES.has(mime)) {
    return 'image'
  }
  return 'download'
}

export interface BotPageSwipeEvent {
  phase: BotPageSwipePhase
  dx?: number
}

/** L1 宿主只读投影快照。 */
export interface HostBridgeSnapshot {
  botId: string
  botKind: string
  botName: string
  pageId: string
  pageTitle: string
  scheme: ResolvedScheme
  themeId: string
  online: boolean
  hostDeviceId?: string
  activeTabId?: string
  updatedAt: number
  meta?: Record<string, unknown>
}

/** 沙箱页面运行期上报的错误结构。 */
export interface PageRuntimeError {
  message: string
  stack?: string
  filename?: string
  lineno?: number
  colno?: number
}

/** 需经宿主原生确认弹窗放行的确定性动作（Origin Gate）。 */
export type BotPageConfirmRequest =
  | {
      kind: 'runFlow'
      pageId: string
      pageTitle: string
      flowId: string
      flowName?: string
    }
  | {
      kind: 'openExternal'
      pageId: string
      pageTitle: string
      url: string
    }

export interface PageBridgeHandlers {
  getHostState: () => HostBridgeSnapshot
  readData: (key: string) => Promise<BotUiReadDataResponse>
  listProjectFiles: (projectPath: string, relDir?: string) => Promise<BotUiListProjectFilesResponse>
  readProjectFile: (projectPath: string, relPath: string) => Promise<BotUiReadProjectFileResponse>
  /** 仅预填聊天输入框，严禁静默发送。 */
  prefillChat: (text: string) => void
  openTab: (tabId: string) => void
  openTask: (chatId: string) => void
  /** 强制走宿主原生确认弹窗。 */
  confirmAction: (request: BotPageConfirmRequest) => Promise<boolean>
  runFlow: (flowId: string) => Promise<unknown>
  resolveFlowName?: (flowId: string) => string | undefined
  openExternal?: (url: string) => void
  openAsset?: (
    request: BotPageOpenAssetRequest,
  ) => Promise<BotPageOpenAssetResult> | BotPageOpenAssetResult
  onReady?: () => void
  onRuntimeError?: (error: PageRuntimeError) => void
  /** 移动端沙箱内右滑返回宿主轨道的桥接回调（独立于 4A 限频）。 */
  onSwipe?: (event: BotPageSwipeEvent) => void
}

export interface CreateBotPageBridgeOptions {
  getIframe: () => HTMLIFrameElement | null
  channelToken: string
  pageId: string
  pageTitle: string
  bundle?: Pick<BotUiPageBundle, 'entry' | 'files'>
  handlers: PageBridgeHandlers
  /** 测试可注入时钟函数，默认 Date.now。 */
  now?: () => number
  /** 测试可注入监听宿主窗口，默认 window。 */
  hostWindow?: Window
}

export interface BotPageBridge {
  pushTheme: (theme: StarhiveTheme, scheme: ResolvedScheme) => void
  pushHostState: (snapshot: HostBridgeSnapshot) => void
  pushDataChange: (key: string, data: BotUiReadDataResponse) => void
  dispose: () => void
}

/** 生成单次挂载随机通道令牌。 */
export function createChannelToken(): string {
  const bytes = new Uint8Array(18)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/** 严格校验外部链接仅放行 `https://`。 */
export function validateExternalHttpsUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('外部链接必须为非空 https:// URL')
  }
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new Error('外部链接格式无效')
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`仅允许打开 https:// 外部链接（已拦截 ${parsed.protocol}）`)
  }
  return parsed.href
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireNonEmptyString(value: unknown, field: string, maxLength = 512): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`参数 ${field} 必须为非空字符串`)
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) {
    throw new Error(`参数 ${field} 超过最大长度限制（${maxLength}）`)
  }
  return trimmed
}

/** 创建宿主侧 `postMessage` Bridge，负责源与令牌校验、L1+L2+4A 调度与 10 req/10s 限频。 */
export function createBotPageBridge(options: CreateBotPageBridgeOptions): BotPageBridge {
  const { getIframe, channelToken, pageId, pageTitle, bundle, handlers } = options
  const now = options.now ?? Date.now
  const hostWindow = options.hostWindow ?? window
  const interactionTimestamps: number[] = []
  let disposed = false
  let swipeActive = false

  const postToIframe = (payload: Record<string, unknown>): void => {
    if (disposed) return
    const target = getIframe()?.contentWindow
    if (target === null || target === undefined) return
    target.postMessage({ ...payload, channelToken }, '*')
  }

  const enforceInteractionRateLimit = (): void => {
    const current = now()
    while (
      interactionTimestamps.length > 0 &&
      current - (interactionTimestamps[0] ?? 0) >= BOT_PAGE_INTERACTION_WINDOW_MS
    ) {
      interactionTimestamps.shift()
    }
    if (interactionTimestamps.length >= BOT_PAGE_INTERACTION_LIMIT) {
      throw new Error('请求过于频繁：单页 10 秒内最多触发 10 次交互操作')
    }
    interactionTimestamps.push(current)
  }

  const dispatchRpc = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case 'host.getState':
        return handlers.getHostState()

      case 'data.read': {
        const key = requireNonEmptyString(params.key, 'key', 128)
        return handlers.readData(key)
      }

      case 'data.listProjectFiles': {
        const projectPath = requireNonEmptyString(params.projectPath, 'projectPath', 1024)
        const relDir =
          params.relDir !== undefined ? requireNonEmptyString(params.relDir, 'relDir', 512) : undefined
        return handlers.listProjectFiles(projectPath, relDir)
      }

      case 'data.readProjectFile': {
        const projectPath = requireNonEmptyString(params.projectPath, 'projectPath', 1024)
        const relPath = requireNonEmptyString(params.relPath, 'relPath', 512)
        return handlers.readProjectFile(projectPath, relPath)
      }

      case 'ui.prefillChat': {
        enforceInteractionRateLimit()
        if (typeof params.text !== 'string') {
          throw new Error('参数 text 必须为字符串')
        }
        handlers.prefillChat(params.text.slice(0, MAX_PREFILL_CHARS))
        return { prefilled: true }
      }

      case 'ui.openTab': {
        enforceInteractionRateLimit()
        const tabId = requireNonEmptyString(params.tabId, 'tabId', 64)
        handlers.openTab(tabId)
        return { ok: true }
      }

      case 'ui.openTask': {
        enforceInteractionRateLimit()
        const chatId = requireNonEmptyString(params.chatId, 'chatId', 128)
        handlers.openTask(chatId)
        return { ok: true }
      }

      case 'ui.requestRunFlow': {
        enforceInteractionRateLimit()
        const flowId = requireNonEmptyString(params.flowId, 'flowId', 128)
        const flowName = handlers.resolveFlowName?.(flowId)
        const confirmed = await handlers.confirmAction({
          kind: 'runFlow',
          pageId,
          pageTitle,
          flowId,
          ...(flowName !== undefined ? { flowName } : {}),
        })
        if (!confirmed) {
          return { executed: false, cancelled: true }
        }
        const result = await handlers.runFlow(flowId)
        return { executed: true, result }
      }

      case 'ui.openExternal': {
        enforceInteractionRateLimit()
        const url = validateExternalHttpsUrl(params.url)
        const confirmed = await handlers.confirmAction({
          kind: 'openExternal',
          pageId,
          pageTitle,
          url,
        })
        if (!confirmed) {
          return { opened: false, cancelled: true }
        }
        if (handlers.openExternal !== undefined) {
          handlers.openExternal(url)
        } else {
          hostWindow.open(url, '_blank', 'noopener,noreferrer')
        }
        return { opened: true }
      }

      case 'ui.openAsset': {
        enforceInteractionRateLimit()
        if (handlers.openAsset === undefined) {
          throw new Error('当前宿主未启用页面资源打开能力')
        }
        const rawPath = requireNonEmptyString(params.path, 'path', 512)
        const mode: BotPageAssetMode = params.mode === 'download' ? 'download' : 'preview'
        const rawFilename =
          params.filename !== undefined ? requireNonEmptyString(params.filename, 'filename', 256) : undefined
        if (bundle !== undefined) {
          const file = resolveBundleAssetFile(bundle, rawPath)
          const safeFilename = sanitizeDownloadFilename(
            rawFilename ?? file.path.split('/').pop() ?? file.path,
          )
          const effectiveMode: BotPageAssetMode =
            mode === 'preview' && classifyAssetPreviewKind(file) === 'download' ? 'download' : mode
          return handlers.openAsset({
            file,
            path: file.path,
            mode: effectiveMode,
            filename: safeFilename,
          })
        }
        const resolved = resolveBundleRelative('', rawPath)
        if (resolved === null || resolved.length === 0) {
          throw new Error('资源路径非法或超出当前页面目录')
        }
        const safeFilename = sanitizeDownloadFilename(
          rawFilename ?? resolved.split('/').pop() ?? resolved,
        )
        return handlers.openAsset({
          path: resolved,
          mode,
          filename: safeFilename,
        })
      }

      default:
        throw new Error(`不支持的 Bridge 方法：${method}`)
    }
  }

  const handleMessage = (event: MessageEvent): void => {
    if (disposed) return
    const iframeWindow = getIframe()?.contentWindow
    if (iframeWindow === null || iframeWindow === undefined || event.source !== iframeWindow) {
      return
    }
    if (!isRecord(event.data) || event.data.channelToken !== channelToken) {
      return
    }

    const msgType = event.data.type
    if (msgType === 'starhive:ready') {
      handlers.onReady?.()
      return
    }

    if (msgType === 'starhive:error') {
      handlers.onRuntimeError?.({
        message: typeof event.data.message === 'string' ? event.data.message : '页面运行时出错',
        ...(typeof event.data.stack === 'string' ? { stack: event.data.stack } : {}),
        ...(typeof event.data.filename === 'string' ? { filename: event.data.filename } : {}),
        ...(typeof event.data.lineno === 'number' ? { lineno: event.data.lineno } : {}),
        ...(typeof event.data.colno === 'number' ? { colno: event.data.colno } : {}),
      })
      return
    }

    if (msgType === 'starhive:swipe') {
      if (handlers.onSwipe === undefined) return
      const phase = event.data.phase
      if (phase === 'start') {
        swipeActive = true
        handlers.onSwipe({ phase: 'start' })
        return
      }
      if (!swipeActive) return
      if (phase === 'cancel') {
        swipeActive = false
        handlers.onSwipe({ phase: 'cancel' })
        return
      }
      if (phase === 'move' || phase === 'end') {
        const rawDx = event.data.dx
        if (typeof rawDx !== 'number' || !Number.isFinite(rawDx)) {
          if (phase === 'end') {
            swipeActive = false
            handlers.onSwipe({ phase: 'cancel' })
          }
          return
        }
        const clampedDx = Math.max(-BOT_PAGE_SWIPE_MAX_DX, Math.min(BOT_PAGE_SWIPE_MAX_DX, rawDx))
        if (phase === 'end') swipeActive = false
        handlers.onSwipe({ phase, dx: clampedDx })
      }
      return
    }

    if (msgType === 'starhive:rpc') {
      const reqId = event.data.reqId
      const method = event.data.method
      if (typeof reqId !== 'string' || typeof method !== 'string') return
      const params = isRecord(event.data.params) ? event.data.params : {}
      void dispatchRpc(method, params)
        .then(result => {
          postToIframe({ type: 'starhive:response', reqId, ok: true, result })
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          postToIframe({ type: 'starhive:response', reqId, ok: false, error: message })
        })
    }
  }

  hostWindow.addEventListener('message', handleMessage)

  return {
    pushTheme: (theme, scheme) => {
      postToIframe({
        type: 'starhive:theme',
        scheme,
        themeId: theme.meta.id,
        cssVars: themeToCssVars(theme),
      })
    },
    pushHostState: snapshot => {
      postToIframe({
        type: 'starhive:hostState',
        state: snapshot,
      })
    },
    pushDataChange: (key, data) => {
      postToIframe({
        type: 'starhive:data',
        key,
        data,
      })
    },
    dispose: () => {
      disposed = true
      if (swipeActive) {
        swipeActive = false
        handlers.onSwipe?.({ phase: 'cancel' })
      }
      hostWindow.removeEventListener('message', handleMessage)
    },
  }
}
