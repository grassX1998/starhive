import type { SessionInfo } from '@starhive/protocol'

import type { TabStatus, TerminalTab } from '../../state/appState'
import { terminalKey } from '../../state/terminalKey'

/** 运行期终端状态；由 App 从连接层的 terminal 事件汇总。 */
export interface TerminalRuntime {
  status: TabStatus
  channel: number | null
  notice?: string
}

export function terminalTabFor(
  deviceId: string,
  session: SessionInfo,
  displayName: string,
  runtime: TerminalRuntime | undefined,
  deviceOnline: boolean,
  connectionOpen: boolean,
): TerminalTab {
  const fallback: TabStatus = deviceOnline ? (connectionOpen ? 'connecting' : 'reconnecting') : 'offline'
  return {
    type: 'terminal',
    key: terminalKey(deviceId, session.name),
    deviceId,
    session: session.name,
    kind: session.kind,
    cwd: session.cwd,
    displayName,
    status: runtime?.status ?? fallback,
    channel: runtime?.channel ?? null,
    ...(runtime?.notice === undefined ? {} : { notice: runtime.notice }),
  }
}
