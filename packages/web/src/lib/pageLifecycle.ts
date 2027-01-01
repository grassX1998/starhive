/**
 * 全局页面可见性、后台冻结、内存压力（onTrimMemory）与低电量降级控制器：
 * - 统一聚合 `document.visibilityState` 与 Android 原生 `window.__starhiveAndroidOnBackground` /
 *   `window.__starhiveAndroidOnTrimMemory` 回调；
 * - 同步 `document.documentElement` 上的 `data-page-hidden` 与 `data-low-power` 属性，驱动 CSS 动画暂停与毛玻璃降级；
 * - 为全局定时器 Hook 与 `BotPageSandbox` iframe 回收提供零依赖订阅接口。
 */

import { getClientBridge } from './clientBridge'

interface BatteryManagerLike {
  charging: boolean
  level: number
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

interface LifecycleWindow extends Window {
  __starhiveAndroidOnBackground?: () => void
  __starhiveAndroidOnForeground?: () => void
  __starhiveAndroidOnTrimMemory?: (level: number) => void
  __starhiveSetLowPowerMode?: (enabled: boolean) => void
}

const LOW_BATTERY_THRESHOLD = 0.2

type VisibilityListener = (hidden: boolean) => void
type TrimMemoryListener = (level: number) => void

const visibilityListeners = new Set<VisibilityListener>()
const trimMemoryListeners = new Set<TrimMemoryListener>()

let initialized = false
let activeCleanup: (() => void) | null = null
let androidBackgroundForced = false
let manualLowPower: boolean | null = null
let batteryLowPower = false
let lastHidden = false

function computePageHidden(): boolean {
  if (androidBackgroundForced) return true
  if (typeof document === 'undefined') return false
  return document.visibilityState !== 'visible'
}

function syncDocumentAttrs(): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (lastHidden) root.setAttribute('data-page-hidden', 'true')
  else root.removeAttribute('data-page-hidden')

  const lowPower = isLowPowerMode()
  if (lowPower) root.setAttribute('data-low-power', 'true')
  else root.removeAttribute('data-low-power')
}

function updateHiddenState(nextHidden: boolean): void {
  const changed = nextHidden !== lastHidden
  lastHidden = nextHidden
  syncDocumentAttrs()
  if (!changed) return
  for (const listener of [...visibilityListeners]) {
    try {
      listener(nextHidden)
    } catch {
      // 单个监听者异常不阻断其他订阅者
    }
  }
}

export function isPageHidden(): boolean {
  if (!initialized) {
    lastHidden = computePageHidden()
  }
  return lastHidden
}

export function isLowPowerMode(): boolean {
  return manualLowPower !== null ? manualLowPower : batteryLowPower
}

export function setLowPowerMode(enabled: boolean): void {
  manualLowPower = enabled
  syncDocumentAttrs()
}

export function notifyPageBackground(): void {
  androidBackgroundForced = true
  updateHiddenState(true)
}

export function notifyPageForeground(): void {
  androidBackgroundForced = false
  updateHiddenState(computePageHidden())
}

export function notifyTrimMemory(level: number): void {
  for (const listener of [...trimMemoryListeners]) {
    try {
      listener(level)
    } catch {
      // ignore
    }
  }
}

export function subscribePageVisibility(listener: VisibilityListener): () => void {
  initPageLifecycle()
  visibilityListeners.add(listener)
  return () => {
    visibilityListeners.delete(listener)
  }
}

export function subscribeTrimMemory(listener: TrimMemoryListener): () => void {
  initPageLifecycle()
  trimMemoryListeners.add(listener)
  return () => {
    trimMemoryListeners.delete(listener)
  }
}

function bindBatteryMonitor(): void {
  if (typeof navigator === 'undefined') return
  const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryManagerLike> }
  if (typeof nav.getBattery !== 'function') return
  void nav
    .getBattery()
    .then(battery => {
      const update = (): void => {
        batteryLowPower = !battery.charging && battery.level <= LOW_BATTERY_THRESHOLD
        syncDocumentAttrs()
      }
      update()
      battery.addEventListener?.('chargingchange', update)
      battery.addEventListener?.('levelchange', update)
    })
    .catch(() => undefined)
}

export function initPageLifecycle(): () => void {
  if (initialized || typeof window === 'undefined' || typeof document === 'undefined') {
    return activeCleanup ?? (() => undefined)
  }
  initialized = true
  lastHidden = computePageHidden()
  syncDocumentAttrs()

  const handleVisibility = (): void => {
    if (document.visibilityState === 'visible') {
      androidBackgroundForced = false
    }
    updateHiddenState(computePageHidden())
  }
  const handlePageHide = (): void => {
    updateHiddenState(true)
  }
  const handlePageShow = (): void => {
    androidBackgroundForced = false
    updateHiddenState(computePageHidden())
  }

  document.addEventListener('visibilitychange', handleVisibility)
  window.addEventListener('pagehide', handlePageHide)
  window.addEventListener('pageshow', handlePageShow)

  const win = window as LifecycleWindow
  const prevOnBg = win.__starhiveAndroidOnBackground
  win.__starhiveAndroidOnBackground = () => {
    notifyPageBackground()
    prevOnBg?.()
  }
  const prevOnFg = win.__starhiveAndroidOnForeground
  win.__starhiveAndroidOnForeground = () => {
    notifyPageForeground()
    prevOnFg?.()
  }
  const prevOnTrim = win.__starhiveAndroidOnTrimMemory
  win.__starhiveAndroidOnTrimMemory = (level: number) => {
    notifyTrimMemory(level)
    prevOnTrim?.(level)
  }
  win.__starhiveSetLowPowerMode = (enabled: boolean) => {
    setLowPowerMode(enabled)
  }

  const unsubAppResume = getClientBridge().onAppResume(() => {
    notifyPageForeground()
  })

  bindBatteryMonitor()

  const cleanup = (): void => {
    document.removeEventListener('visibilitychange', handleVisibility)
    window.removeEventListener('pagehide', handlePageHide)
    window.removeEventListener('pageshow', handlePageShow)
    unsubAppResume()
    if (prevOnBg !== undefined) win.__starhiveAndroidOnBackground = prevOnBg
    else delete win.__starhiveAndroidOnBackground
    if (prevOnFg !== undefined) win.__starhiveAndroidOnForeground = prevOnFg
    else delete win.__starhiveAndroidOnForeground
    if (prevOnTrim !== undefined) win.__starhiveAndroidOnTrimMemory = prevOnTrim
    else delete win.__starhiveAndroidOnTrimMemory
    delete win.__starhiveSetLowPowerMode
    initialized = false
    activeCleanup = null
  }
  activeCleanup = cleanup
  return cleanup
}

export function disposePageLifecycle(): void {
  activeCleanup?.()
}

export function resetPageLifecycleForTest(): void {
  androidBackgroundForced = false
  manualLowPower = null
  batteryLowPower = false
  lastHidden = computePageHidden()
  syncDocumentAttrs()
}
