import { useEffect, useState } from 'react'

import { detectHostKind } from '../lib/clientBridge'

export type ViewportMode = 'desktop' | 'mobile'

const MOBILE_MAX_WIDTH_PX = 767

function computeViewportMode(): ViewportMode {
  if (typeof window === 'undefined') return 'desktop'
  const query = new URLSearchParams(window.location.search).get('viewport')
  if (query === 'mobile') return 'mobile'
  if (query === 'desktop') return 'desktop'
  if (detectHostKind() === 'android') return 'mobile'
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(max-width: ${MOBILE_MAX_WIDTH_PX}px)`).matches ? 'mobile' : 'desktop'
  }
  return window.innerWidth > 0 && window.innerWidth <= MOBILE_MAX_WIDTH_PX ? 'mobile' : 'desktop'
}

/**
 * 视口与宿主模式探测 Hook：
 * - Android Capacitor 宿主或宽度 ≤ 767px 自动切入专用移动端壳层（零 Monaco 加载）；
 * - macOS / Windows 桌面端与宽屏浏览器保持标准三栏工作台；
 * - 支持 `?viewport=mobile|desktop` 调试强制覆盖。
 */
export function useViewportMode(): ViewportMode {
  const [mode, setMode] = useState<ViewportMode>(computeViewportMode)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(`(max-width: ${MOBILE_MAX_WIDTH_PX}px)`)
    const update = (): void => setMode(computeViewportMode())
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])

  return mode
}
