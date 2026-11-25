import { lazy, type ComponentType, type LazyExoticComponent } from 'react'

const RELOAD_GUARD_KEY = 'starhive.chunkReloadAt'
const RELOAD_COOLDOWN_MS = 15_000

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /unable to preload css/i,
  /loading chunk \S+ failed/i,
  /loading css chunk \S+ failed/i,
  /chunkloaderror/i,
]

/** 判断异常是否属于前端代码拆分 chunk 加载失败（常见于服务升级后旧页请求旧 hash）。 */
export function isChunkLoadError(error: unknown): boolean {
  if (error === null || error === undefined) return false
  const name =
    typeof error === 'object' && 'name' in error && typeof (error as { name?: unknown }).name === 'string'
      ? (error as { name: string }).name
      : ''
  const message =
    typeof error === 'string'
      ? error
      : typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : ''
  const combined = `${name} ${message}`.trim()
  if (combined === '') return false
  return CHUNK_ERROR_PATTERNS.some(pattern => pattern.test(combined))
}

function defaultReload(): void {
  window.location.reload()
}

export interface ChunkRecoveryOptions {
  now?: () => number
  reload?: () => void
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
}

/**
 * 遇到动态 chunk 失效时尝试自动刷新一次页面以获取最新前端资源；
 * 通过 sessionStorage 冷却窗口防止离线或真缺包时陷入无限刷新循环。
 */
export function tryRecoverFromChunkError(options?: ChunkRecoveryOptions): boolean {
  if (typeof window === 'undefined') return false
  const now = options?.now ?? (() => Date.now())
  const reload = options?.reload ?? defaultReload
  let store: Pick<Storage, 'getItem' | 'setItem'> | null = null
  if (options?.storage !== undefined) {
    store = options.storage
  } else {
    try {
      store = window.sessionStorage
    } catch {
      store = null
    }
  }
  const current = now()
  try {
    const raw = store?.getItem(RELOAD_GUARD_KEY)
    const lastReloadAt = raw === null || raw === undefined ? NaN : Number(raw)
    if (Number.isFinite(lastReloadAt) && current - lastReloadAt < RELOAD_COOLDOWN_MS) {
      return false
    }
    store?.setItem(RELOAD_GUARD_KEY, String(current))
  } catch {
    // 存储不可用时不再自动 reload，避免无冷却保护导致循环刷新。
    return false
  }
  reload()
  return true
}

/** 监听 Vite 预加载失败事件，在服务升级导致旧资源 404 时平滑刷新页面。 */
export function installPreloadErrorRecovery(options?: ChunkRecoveryOptions): () => void {
  if (typeof window === 'undefined') return () => undefined
  const handler = (event: Event): void => {
    if (tryRecoverFromChunkError(options)) {
      event.preventDefault()
    }
  }
  window.addEventListener('vite:preloadError', handler)
  return () => window.removeEventListener('vite:preloadError', handler)
}

/**
 * 带旧版本 chunk 自愈能力的 React.lazy 封装：
 * 首次加载遇到动态模块 404 时自动刷新页面（有防循环冷却），若已刷新仍失败则交由 ErrorBoundary 展示兜底界面。
 */
export function lazyWithRecovery<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  options?: ChunkRecoveryOptions,
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await factory()
    } catch (error) {
      if (isChunkLoadError(error) && tryRecoverFromChunkError(options)) {
        // 浏览器即将刷新；返回一个永不 settle 的 Promise，避免在刷新前卸载当前界面闪烁报错。
        return await new Promise<{ default: T }>(() => undefined)
      }
      throw error
    }
  })
}
