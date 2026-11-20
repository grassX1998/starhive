import type { DeviceSummary, SessionInfo } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { PROJECT_UI } from '../../copy'
import { Icon } from '../../icons'
import { TerminalHost } from './TerminalHost'
import { TerminalStatusStrip } from './TerminalStatusStrip'
import { terminalTabFor, type TerminalRuntime } from './terminalTab'

export function shortRemotePath(path: string, home: string | undefined): string {
  if (home !== undefined && (path === home || path.startsWith(`${home}/`))) {
    return path === home ? '~' : `~${path.slice(home.length)}`
  }
  return path
}

export interface LooseSessionViewProps {
  deviceId: string
  session: SessionInfo
  device: DeviceSummary | undefined
  label: string
  connection: UiConnection | null
  connectionOpen: boolean
  runtime: TerminalRuntime | undefined
  sidebarVisible: boolean
  onShowSidebar: () => void
  onOpenAsProject: (deviceId: string, path: string) => void
  onReconnect: (key: string) => void
}

/** 「其他会话」：不属于任何项目的会话在这里全尺寸打开。 */
export function LooseSessionView(props: LooseSessionViewProps): ReactNode {
  const { session, device } = props
  const home = device?.home
  const path = shortRemotePath(session.cwd, home)
  const isHome = home !== undefined && session.cwd === home
  const tab = terminalTabFor(
    props.deviceId,
    session,
    props.label,
    props.runtime,
    device?.status === 'online',
    props.connectionOpen,
  )
  return (
    <div className="loose-view">
      <div className="strip loose-strip">
        {props.sidebarVisible ? null : (
          <button
            type="button"
            className="ib"
            title="显示侧栏"
            aria-label="显示侧栏"
            onClick={props.onShowSidebar}
          >
            <Icon name="side" />
          </button>
        )}
        <Icon name={session.kind} />
        <span>{PROJECT_UI.notInProject}</span>
        <span className="grow" />
        {isHome ? (
          <span className="muted small">{PROJECT_UI.homeNotProject}</span>
        ) : (
          <button
            type="button"
            className="btn sm"
            onClick={() => props.onOpenAsProject(props.deviceId, session.cwd)}
          >
            {PROJECT_UI.openAsProject(path)}
          </button>
        )}
      </div>
      <TerminalStatusStrip
        tab={tab}
        connectionOpen={props.connectionOpen}
        device={device}
        onReconnect={() => props.onReconnect(tab.key)}
        onClose={() => undefined}
      />
      {props.connection === null ? null : <TerminalHost tab={tab} connection={props.connection} visible />}
    </div>
  )
}
