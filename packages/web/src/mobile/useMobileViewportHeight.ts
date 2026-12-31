import { useEffect, useState } from 'react'

const APPBAR_HEIGHT_PX = 52
const DEFAULT_TEXTAREA_MAX_HEIGHT = 112
const COMPACT_USABLE_THRESHOLD = 460
const COMPACT_TEXTAREA_CAP = 84
const COMPACT_TEXTAREA_MIN = 44

export interface MobileViewportMetrics {
  /** 当前可见视口高度（px）。 */
  viewportHeight: number
  /** 合并 visualViewport 缩进与 Android `--ime-inset-bottom` 后的有效键盘底部占位（px），避免双算。 */
  imeEffective: number
  /** 扣除顶栏与软键盘后的聊天区可用高度（px）。 */
  usableHeight: number
}

function readAndroidImeInsetPx(): number {
  if (typeof document === 'undefined' || typeof window === 'undefined') return 0
  const raw =
    document.documentElement.style.getPropertyValue('--ime-inset-bottom') ||
    window.getComputedStyle(document.documentElement).getPropertyValue('--ime-inset-bottom')
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/** 计算移动端当前有效视口、软键盘底部缩进与聊天可用高度（兼容浏览器 visualViewport 与 Android WebView）。 */
export function computeMobileViewportMetrics(): MobileViewportMetrics {
  if (typeof window === 'undefined') {
    return { viewportHeight: 844, imeEffective: 0, usableHeight: 844 - APPBAR_HEIGHT_PX }
  }
  const layoutH = window.innerHeight || 844
  const vv = window.visualViewport
  const vvHeight = vv !== null && vv !== undefined ? vv.height : layoutH
  const vvGap =
    vv !== null && vv !== undefined ? Math.max(0, layoutH - vv.height - vv.offsetTop) : 0
  const androidIme = readAndroidImeInsetPx()
  const imeEffective = Math.round(Math.max(androidIme, vvGap))
  const usableHeight = Math.max(180, Math.round(layoutH - imeEffective - APPBAR_HEIGHT_PX))
  return {
    viewportHeight: Math.round(vvHeight),
    imeEffective,
    usableHeight,
  }
}

/** 按当前聊天区可用高度计算移动端输入框 textarea 的最大高度（软键盘弹起态自动收紧至 ≤84px）。 */
export function resolveMobileTextareaMaxHeight(usableHeight: number): number {
  if (usableHeight >= COMPACT_USABLE_THRESHOLD) return DEFAULT_TEXTAREA_MAX_HEIGHT
  return Math.min(
    COMPACT_TEXTAREA_CAP,
    Math.max(COMPACT_TEXTAREA_MIN, Math.floor(usableHeight * 0.22)),
  )
}

function subscribeViewportChanges(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  const vv = window.visualViewport
  window.addEventListener('resize', onChange)
  vv?.addEventListener('resize', onChange)
  vv?.addEventListener('scroll', onChange)

  let observer: MutationObserver | null = null
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    observer = new MutationObserver(onChange)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style'],
    })
  }

  return () => {
    window.removeEventListener('resize', onChange)
    vv?.removeEventListener('resize', onChange)
    vv?.removeEventListener('scroll', onChange)
    observer?.disconnect()
  }
}

/** 在移动端根壳层同步 `--m-vv-height` / `--m-ime-effective` / `--m-usable-h` CSS 变量。 */
export function useMobileViewportSync(): void {
  useEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    let lastVv = ''
    let lastIme = ''
    let lastUsable = ''

    const sync = (): void => {
      const m = computeMobileViewportMetrics()
      const nextVv = `${m.viewportHeight}px`
      const nextIme = `${m.imeEffective}px`
      const nextUsable = `${m.usableHeight}px`
      if (nextVv !== lastVv) {
        lastVv = nextVv
        root.style.setProperty('--m-vv-height', nextVv)
      }
      if (nextIme !== lastIme) {
        lastIme = nextIme
        root.style.setProperty('--m-ime-effective', nextIme)
      }
      if (nextUsable !== lastUsable) {
        lastUsable = nextUsable
        root.style.setProperty('--m-usable-h', nextUsable)
      }
    }

    sync()
    const unsubscribe = subscribeViewportChanges(sync)
    return () => {
      unsubscribe()
      root.style.removeProperty('--m-vv-height')
      root.style.removeProperty('--m-ime-effective')
      root.style.removeProperty('--m-usable-h')
    }
  }, [])
}

/** 返回响应软键盘与视口高度变化的移动端 textarea 最大高度（px）。 */
export function useMobileTextareaMaxHeight(): number {
  const [maxHeight, setMaxHeight] = useState<number>(() =>
    resolveMobileTextareaMaxHeight(computeMobileViewportMetrics().usableHeight),
  )

  useEffect(() => {
    const sync = (): void => {
      const next = resolveMobileTextareaMaxHeight(computeMobileViewportMetrics().usableHeight)
      setMaxHeight(prev => (prev === next ? prev : next))
    }
    sync()
    return subscribeViewportChanges(sync)
  }, [])

  return maxHeight
}
