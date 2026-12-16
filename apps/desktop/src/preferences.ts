import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { DesktopWindowBounds } from './types.js'

const PREFS_FILENAME = 'desktop-prefs.json'
const DEFAULT_WIN_WIDTH = 1280
const DEFAULT_WIN_HEIGHT = 840
const MIN_WIN_WIDTH = 900
const MIN_WIN_HEIGHT = 620

export type DesktopPreferredMode = 'attached' | 'paired'

export interface DesktopPreferences {
  /** 启动时检测到本机常驻 broker 时是否自动免密挂载（默认 true）。 */
  autoAttachLocalBroker: boolean
  /** 上次挂载成功的本机 broker 根目录（未指定时回落平台默认目录）。 */
  localBrokerRoot?: string
  /** 上次成功接入的模式，用于在内置已配对身份与本机常驻 broker 之间决定启动优先级。 */
  preferredMode?: DesktopPreferredMode
  /** 上次主窗口几何尺寸与最大化状态。 */
  windowBounds?: DesktopWindowBounds
  /** Windows 点击关闭按钮时是否最小化到系统托盘（默认 true）。 */
  minimizeToTrayOnClose?: boolean
}

export function sanitizeWindowBounds(raw: unknown): DesktopWindowBounds | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const obj = raw as Record<string, unknown>
  const width =
    typeof obj['width'] === 'number' && Number.isFinite(obj['width'])
      ? Math.max(MIN_WIN_WIDTH, Math.min(7680, Math.round(obj['width'])))
      : undefined
  const height =
    typeof obj['height'] === 'number' && Number.isFinite(obj['height'])
      ? Math.max(MIN_WIN_HEIGHT, Math.min(4320, Math.round(obj['height'])))
      : undefined
  if (width === undefined || height === undefined) return undefined
  const x =
    typeof obj['x'] === 'number' && Number.isFinite(obj['x']) ? Math.round(obj['x']) : undefined
  const y =
    typeof obj['y'] === 'number' && Number.isFinite(obj['y']) ? Math.round(obj['y']) : undefined
  const isMaximized = typeof obj['isMaximized'] === 'boolean' ? obj['isMaximized'] : undefined
  return {
    width,
    height,
    ...(x !== undefined && y !== undefined ? { x, y } : {}),
    ...(isMaximized !== undefined ? { isMaximized } : {}),
  }
}

export function resolveInitialWindowBounds(
  saved: DesktopWindowBounds | undefined,
  displays: ReadonlyArray<{ workArea: { x: number; y: number; width: number; height: number } }>,
): { x?: number; y?: number; width: number; height: number; isMaximized: boolean } {
  const width = saved?.width ?? DEFAULT_WIN_WIDTH
  const height = saved?.height ?? DEFAULT_WIN_HEIGHT
  const isMaximized = saved?.isMaximized === true
  if (saved?.x === undefined || saved.y === undefined || displays.length === 0) {
    return { width, height, isMaximized }
  }
  const visible = displays.some(({ workArea }) => {
    const overlapX = Math.min(saved.x! + width, workArea.x + workArea.width) - Math.max(saved.x!, workArea.x)
    const overlapY = Math.min(saved.y! + height, workArea.y + workArea.height) - Math.max(saved.y!, workArea.y)
    return overlapX >= 120 && overlapY >= 80
  })
  return visible ? { x: saved.x, y: saved.y, width, height, isMaximized } : { width, height, isMaximized }
}

export interface WindowBoundsTrackable {
  isDestroyed(): boolean
  isMaximized(): boolean
  isMinimized(): boolean
  getBounds(): { x: number; y: number; width: number; height: number }
  on(event: string, listener: (...args: unknown[]) => void): void
}

/** 监听主窗口几何变化并防抖持久化到 `desktop-prefs.json`，返回立即落盘的 flush 回调。 */
export function attachWindowBoundsPersistence(
  win: WindowBoundsTrackable,
  prefsStore: DesktopPreferencesStore,
  fallbackSize: { width: number; height: number },
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  const persist = (): void => {
    if (win.isDestroyed()) return
    const isMaximized = win.isMaximized()
    const current = prefsStore.load().windowBounds
    if (isMaximized) {
      prefsStore.update({
        windowBounds: {
          width: current?.width ?? fallbackSize.width,
          height: current?.height ?? fallbackSize.height,
          ...(current?.x !== undefined && current.y !== undefined ? { x: current.x, y: current.y } : {}),
          isMaximized: true,
        },
      })
      return
    }
    if (!win.isMinimized()) {
      const b = win.getBounds()
      prefsStore.update({ windowBounds: { x: b.x, y: b.y, width: b.width, height: b.height, isMaximized: false } })
    }
  }
  const schedule = (): void => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      persist()
    }, 300)
  }
  win.on('resize', schedule)
  win.on('move', schedule)
  win.on('maximize', schedule)
  win.on('unmaximize', schedule)
  return () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    persist()
  }
}

const DEFAULT_PREFERENCES: DesktopPreferences = {
  autoAttachLocalBroker: true,
}

function normalizePreferences(raw: unknown): DesktopPreferences {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_PREFERENCES }
  const obj = raw as Record<string, unknown>
  const autoAttachLocalBroker =
    typeof obj['autoAttachLocalBroker'] === 'boolean' ? obj['autoAttachLocalBroker'] : true
  const localBrokerRoot =
    typeof obj['localBrokerRoot'] === 'string' && obj['localBrokerRoot'].trim().length > 0
      ? obj['localBrokerRoot'].trim()
      : undefined
  const preferredMode: DesktopPreferredMode | undefined =
    obj['preferredMode'] === 'attached' || obj['preferredMode'] === 'paired'
      ? obj['preferredMode']
      : undefined
  const windowBounds = sanitizeWindowBounds(obj['windowBounds'])
  const minimizeToTrayOnClose =
    typeof obj['minimizeToTrayOnClose'] === 'boolean' ? obj['minimizeToTrayOnClose'] : undefined

  return {
    autoAttachLocalBroker,
    ...(localBrokerRoot !== undefined ? { localBrokerRoot } : {}),
    ...(preferredMode !== undefined ? { preferredMode } : {}),
    ...(windowBounds !== undefined ? { windowBounds } : {}),
    ...(minimizeToTrayOnClose !== undefined ? { minimizeToTrayOnClose } : {}),
  }
}

/**
 * 桌面端公开偏好持久化存储（位于 `userData/desktop-prefs.json`）：
 * - 覆盖安装或自动更新 `.app` 后路径保持不变，避免重装丢失「自动挂载本机节点」偏好；
 * - 仅保存非敏感配置，严禁写入任何密钥或会话凭据。
 */
export class DesktopPreferencesStore {
  readonly filePath: string

  constructor(userDataDir: string) {
    this.filePath = join(userDataDir, PREFS_FILENAME)
  }

  load(): DesktopPreferences {
    if (!existsSync(this.filePath)) return { ...DEFAULT_PREFERENCES }
    try {
      const text = readFileSync(this.filePath, 'utf8')
      if (text.trim().length === 0) return { ...DEFAULT_PREFERENCES }
      return normalizePreferences(JSON.parse(text) as unknown)
    } catch {
      return { ...DEFAULT_PREFERENCES }
    }
  }

  update(patch: Partial<DesktopPreferences>): DesktopPreferences {
    const current = this.load()
    const merged: DesktopPreferences = {
      autoAttachLocalBroker:
        patch.autoAttachLocalBroker !== undefined
          ? patch.autoAttachLocalBroker
          : current.autoAttachLocalBroker,
      ...(patch.localBrokerRoot !== undefined
        ? patch.localBrokerRoot.trim().length > 0
          ? { localBrokerRoot: patch.localBrokerRoot.trim() }
          : {}
        : current.localBrokerRoot !== undefined
          ? { localBrokerRoot: current.localBrokerRoot }
          : {}),
      ...(patch.preferredMode !== undefined
        ? { preferredMode: patch.preferredMode }
        : current.preferredMode !== undefined
          ? { preferredMode: current.preferredMode }
          : {}),
      ...(patch.windowBounds !== undefined
        ? { windowBounds: patch.windowBounds }
        : current.windowBounds !== undefined
          ? { windowBounds: current.windowBounds }
          : {}),
      ...(patch.minimizeToTrayOnClose !== undefined
        ? { minimizeToTrayOnClose: patch.minimizeToTrayOnClose }
        : current.minimizeToTrayOnClose !== undefined
          ? { minimizeToTrayOnClose: current.minimizeToTrayOnClose }
          : {}),
    }
    this.save(merged)
    return merged
  }

  save(prefs: DesktopPreferences): void {
    const normalized = normalizePreferences(prefs)
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`
    try {
      writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 })
      renameSync(tmpPath, this.filePath)
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // ignore cleanup error
      }
      throw error
    }
  }
}
