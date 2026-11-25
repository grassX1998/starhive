import { Suspense, useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { lazyWithRecovery } from '../../lazy'
import type { TerminalTab } from '../../state/appState'

const TerminalView = lazyWithRecovery(() =>
  import('../TerminalView').then(module => ({ default: module.TerminalView })),
)

/**
 * 终端宿主：把「是否显示」与「请求聚焦」拆成两个输入，并负责在视图挂载前登记终端。
 *
 * - 不可见时不渲染 `TerminalView`，因此不创建 xterm，也不 attach；
 * - 视图挂载前先把终端登记到连接层（`addTerminal`），否则 attach 找不到入口；
 * - 切走时 `TerminalView` 卸载，只发 `term.close` 归还 channel（tmux 会话继续运行）；
 * - 再次显示时重新 attach；浏览器本地滚动历史不保留，符合 §8.12「挂载策略」。
 */
export interface TerminalHostProps {
  tab: TerminalTab
  connection: UiConnection
  visible: boolean
  /** 递增即显式请求聚焦一次；与 visible 分开，重新显示本身已会聚焦。 */
  focusRequest?: number
}

export function TerminalHost({
  tab,
  connection,
  visible,
  focusRequest = 0,
}: TerminalHostProps): ReactNode {
  const [registeredKey, setRegisteredKey] = useState<string | null>(null)

  useEffect(() => {
    connection.addTerminal({
      key: tab.key,
      deviceId: tab.deviceId,
      session: tab.session,
      cols: 80,
      rows: 24,
    })
    setRegisteredKey(tab.key)
    return () => {
      // React 先执行父级 cleanup 再执行子级 TerminalView 的 detachTerminal；
      // 传 sendClose=true 确保归还 channel 后再注销，避免泄漏或漏发 term.close。
      if (typeof connection.removeTerminal === 'function') {
        connection.removeTerminal(tab.key, true)
      }
    }
  }, [connection, tab.key, tab.deviceId, tab.session])

  if (!visible || registeredKey !== tab.key) return null
  return (
    <Suspense fallback={null}>
      <TerminalView tab={tab} active connection={connection} focusRequest={focusRequest} />
    </Suspense>
  )
}
