import { useCallback, useSyncExternalStore } from 'react'

export const PULL_UP_TO_SEND_STORAGE_KEY = 'starhive:mobile-pull-up-send:v1'

const listeners = new Set<() => void>()
let storageBound = false

function notifyListeners(): void {
  for (const listener of listeners) listener()
}

function bindStorageEvent(): void {
  if (storageBound || typeof window === 'undefined') return
  storageBound = true
  window.addEventListener('storage', event => {
    if (event.key === null || event.key === PULL_UP_TO_SEND_STORAGE_KEY) {
      notifyListeners()
    }
  })
}

/** 读取移动端「上拉输入框发送」开关偏好（默认开启）。 */
export function readPullUpToSendPref(): boolean {
  if (typeof window === 'undefined') return true
  try {
    const raw = window.localStorage.getItem(PULL_UP_TO_SEND_STORAGE_KEY)
    if (raw === '0' || raw === 'false') return false
    return true
  } catch {
    return true
  }
}

/** 写入移动端「上拉输入框发送」开关偏好并广播给当前页面订阅方。 */
export function writePullUpToSendPref(enabled: boolean): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PULL_UP_TO_SEND_STORAGE_KEY, enabled ? '1' : '0')
    } catch {
      // 隐私模式或存储受限时忽略持久化异常
    }
  }
  notifyListeners()
}

function subscribe(listener: () => void): () => void {
  bindStorageEvent()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 订阅并控制移动端「上拉输入框发送」开关（跨设置页与输入框即时同步）。 */
export function usePullUpToSendPref(): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(subscribe, readPullUpToSendPref, () => true)
  const setEnabled = useCallback((next: boolean) => {
    writePullUpToSendPref(next)
  }, [])
  return [enabled, setEnabled]
}
