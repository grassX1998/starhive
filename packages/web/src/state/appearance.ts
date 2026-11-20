import {
  readSchemePref,
  resolveScheme,
  writeSchemePref,
  type ResolvedScheme,
  type SchemePref,
} from './persistence'

/**
 * 外观（配色）状态的单一来源：
 * - 启动时尽早把 `data-scheme` 写到 `<html>`，避免先闪一帧错误配色；
 * - 「跟随系统」时监听 `prefers-color-scheme`；
 * - React 组件通过 `subscribeScheme` 订阅变化（见 hooks/useScheme.ts）。
 */
const listeners = new Set<() => void>()

let pref: SchemePref = 'light'
let systemPrefersDark = false
let mediaQuery: MediaQueryList | undefined
let initialized = false

function prefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false
}

function apply(): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.scheme = resolveScheme(pref, systemPrefersDark)
  }
}

function emit(): void {
  for (const listener of listeners) listener()
}

function onMediaChange(event: MediaQueryListEvent): void {
  systemPrefersDark = event.matches
  apply()
  emit()
}

/** 幂等：main.tsx 在首次渲染前调用一次。 */
export function initAppearance(): void {
  if (initialized) return
  initialized = true
  pref = readSchemePref()
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
    systemPrefersDark = mediaQuery.matches
    mediaQuery.addEventListener('change', onMediaChange)
  } else {
    systemPrefersDark = prefersDark()
  }
  apply()
}

export function getSchemePref(): SchemePref {
  return pref
}

export function getResolvedScheme(): ResolvedScheme {
  return resolveScheme(pref, systemPrefersDark)
}

export function setSchemePref(next: SchemePref): void {
  pref = next
  writeSchemePref(next)
  apply()
  emit()
}

export function subscribeScheme(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 仅供测试重置模块状态；生产代码不调用。 */
export function resetAppearanceForTests(): void {
  mediaQuery?.removeEventListener('change', onMediaChange)
  mediaQuery = undefined
  initialized = false
  pref = 'light'
  systemPrefersDark = false
  listeners.clear()
}
