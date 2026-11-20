import type { ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import type { TerminalTab } from '../../state/appState'
import { TerminalView } from '../TerminalView'

/**
 * 终端宿主：把「是否显示」与「请求聚焦」拆成两个输入。
 *
 * - 不可见时不渲染 `TerminalView`，因此不创建 xterm，也不 attach；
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

export function TerminalHost({ tab, connection, visible, focusRequest = 0 }: TerminalHostProps): ReactNode {
  if (!visible) return null
  return <TerminalView tab={tab} active connection={connection} focusRequest={focusRequest} />
}
