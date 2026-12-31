import { useEffect, useState } from 'react'

/** 移动端热恢复静默重连宽限期（ms）：WS 离开 open 后在此窗口内不闪烁重连条。 */
export const RECONNECT_BAR_GRACE_MS = 1_800

/**
 * 判断是否应展示顶部 `.m-reconnect-bar`：
 * - `connectionPhase === 'open'` 时始终隐藏；
 * - 离开 `open`（或初始尚未 `open`）后等待 `graceMs`（默认 1.8s），若仍未恢复 `open` 才展示；
 * - 非 `open` 态内部切换（如 `reconnecting` → `connecting`）不重置计时器。
 */
export function useReconnectGracePeriod(
  connectionPhase: string,
  graceMs = RECONNECT_BAR_GRACE_MS,
): boolean {
  const isOpen = connectionPhase === 'open'
  const [graceElapsed, setGraceElapsed] = useState(false)

  useEffect(() => {
    if (isOpen) {
      setGraceElapsed(false)
      return
    }
    const timer = setTimeout(() => {
      setGraceElapsed(true)
    }, graceMs)
    return () => clearTimeout(timer)
  }, [isOpen, graceMs])

  return !isOpen && graceElapsed
}
