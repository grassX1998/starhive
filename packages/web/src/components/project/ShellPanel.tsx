import type { DeviceSummary, SessionInfo, SessionKind } from '@starhive/protocol'
import { useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import {
  SHELL_UI,
  sessionDisplayName,
} from '../../copy'
import { Icon } from '../../icons'
import { FloatingMenu, type FloatingRectAnchor } from '../../layout'
import type { TabStatus } from '../../state/appState'
import { terminalKey } from '../../state/terminalKey'
import {
  hideShellPatch,
  restoreShellPatch,
  sameShell,
  shellIdentityOf,
  visibleShells,
  type ShellVisibilityPrefs,
} from '../../state/projects'
import type { WorkspaceLayout, WorkspacePatch } from '../../state/workspaceState'
import { TerminalHost } from './TerminalHost'
import { TerminalStatusStrip } from './TerminalStatusStrip'
import { terminalTabFor, type TerminalRuntime } from './terminalTab'

function shellMark(status: TabStatus | undefined, connectionOpen: boolean): ReactNode {
  const effective = connectionOpen ? status : 'reconnecting'
  if (effective === undefined) return null
  if (effective === 'reconnecting' || effective === 'connecting') {
    return <span className="dot warn pulse" title="重连中" aria-label="重连中" />
  }
  if (effective === 'offline') {
    return <span className="dot off" title="设备离线" aria-label="设备离线" />
  }
  if (effective === 'slow' || effective === 'error') {
    return <span className="dot err" title="已断开" aria-label="已断开" />
  }
  if (effective === 'gone') {
    return <span className="dot idle" title={SHELL_UI.ended} aria-label={SHELL_UI.ended} />
  }
  return null
}

export interface ShellPanelProps {
  deviceId: string
  projectPath: string
  projectName: string
  device: DeviceSummary | undefined
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  sessions: readonly SessionInfo[]
  labels: Map<string, string>
  layout: WorkspaceLayout
  shellPrefs: ShellVisibilityPrefs
  runtime: Record<string, TerminalRuntime>
  /** 所属工作区当前是否真的把终端显示在屏幕上（非活跃项目/窄屏其他页签为 false）。 */
  workspaceVisible: boolean
  onPatch: (patch: WorkspacePatch) => void
  onCreate: (kind: SessionKind) => void
  onReconnect: (key: string) => void
  onCloseShell: (session: SessionInfo) => void
  onShellMenu: (event: ReactMouseEvent, session: SessionInfo) => void
}

/**
 * 底部 shell（§8.4）：标签条 + 折叠 + 空态。
 *
 * 集合语义（§8.12）：归属本项目的会话默认全部显示，`hiddenShells` 只收起显式条目；
 * 「更多」从完整归属集合恢复。只为当前可见 shell 实例化 xterm。
 */
export function ShellPanel(props: ShellPanelProps): ReactNode {
  const { sessions, shellPrefs, runtime, connection } = props
  const [moreAnchor, setMoreAnchor] = useState<FloatingRectAnchor | null>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)

  const { visible, active } = visibleShells(sessions, shellPrefs)
  const hidden = sessions.filter(
    session => !visible.some(item => sameShell(item, shellIdentityOf(session)))
  )
  const collapsed = props.layout.shellCollapsed
  const deviceOnline = props.device?.status === 'online'
  const moreOpen = moreAnchor !== null && hidden.length > 0

  const activate = (session: SessionInfo): void => {
    props.onPatch({
      activeShell: shellIdentityOf(session),
      layout: { shellCollapsed: false },
    })
  }

  const hide = (session: SessionInfo): void => {
    props.onPatch(hideShellPatch(sessions, shellPrefs, session, active))
    props.onCloseShell(session)
  }

  const restore = (session: SessionInfo): void => {
    props.onPatch({
      ...restoreShellPatch(shellPrefs, session),
      layout: { shellCollapsed: false },
    })
  }

  const create = (kind: SessionKind): void => {
    if (!props.canWrite || !deviceOnline) return
    props.onCreate(kind)
  }

  const labelOf = (session: SessionInfo): string =>
    props.labels.get(terminalKey(props.deviceId, session.name)) ??
    props.labels.get(session.name) ??
    sessionDisplayName(session)

  const activeTab =
    active === undefined
      ? undefined
      : terminalTabFor(
          props.deviceId,
          active,
          labelOf(active),
          runtime[terminalKey(props.deviceId, active.name)],
          deviceOnline,
          props.connectionOpen,
        )

  const bar = (
    <div className="sht" role="tablist" aria-label={SHELL_UI.tablist}>
      <span className="lab">{SHELL_UI.label}</span>
      {visible.map(session => {
        const label = labelOf(session)
        const status = runtime[terminalKey(props.deviceId, session.name)]?.status
        const selected = active !== undefined && sameShell(session, shellIdentityOf(active))
        return (
          <div
            key={`${session.name}\u0000${session.createdAt}`}
            className={`shtab${selected ? ' on' : ''}`}
            role="tab"
            aria-selected={selected}
            tabIndex={0}
            title={`${label} · ${session.cwd}`}
            onClick={() => activate(session)}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                activate(session)
              }
            }}
            onContextMenu={event => props.onShellMenu(event, session)}
          >
            <Icon name={session.kind} />
            {shellMark(status, props.connectionOpen)}
            <span className="t">{label}</span>
            <button
              type="button"
              className="ib x"
              title={`${SHELL_UI.closeTabTitle}`}
              aria-label={SHELL_UI.closeTab(label)}
              onClick={event => {
                event.stopPropagation()
                hide(session)
              }}
            >
              <Icon name="x" />
            </button>
          </div>
        )
      })}
      <div className="shell-plus">
        <button
          type="button"
          className="ib"
          title={SHELL_UI.newShell}
          aria-label={SHELL_UI.newShell}
          disabled={!props.canWrite || !deviceOnline}
          onClick={() => create('shell')}
        >
          <Icon name="plus" />
        </button>
      </div>
      {hidden.length > 0 ? (
        <div className="shell-more">
          <button
            ref={moreBtnRef}
            type="button"
            className="btn sm more"
            aria-expanded={moreOpen}
            title={SHELL_UI.moreTitle}
            onClick={event => {
              if (moreOpen) {
                setMoreAnchor(null)
                return
              }
              const rect = event.currentTarget.getBoundingClientRect()
              setMoreAnchor({
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
              })
            }}
          >
            {SHELL_UI.more(hidden.length)}
          </button>
          <FloatingMenu
            open={moreOpen}
            anchor={moreAnchor}
            anchorEl={moreBtnRef.current}
            placement="top-start"
            label={SHELL_UI.moreTitle}
            className="shell-menu"
            estimatedWidth={180}
            estimatedHeight={Math.min(320, hidden.length * 26 + 12)}
            onClose={() => setMoreAnchor(null)}
          >
            {hidden.map(session => {
              const label = labelOf(session)
              return (
                <button
                  key={`${session.name}\u0000${session.createdAt}`}
                  type="button"
                  role="menuitem"
                  className="mi"
                  onClick={() => {
                    setMoreAnchor(null)
                    restore(session)
                  }}
                >
                  <Icon name={session.kind} />
                  {SHELL_UI.reopen(label)}
                </button>
              )
            })}
          </FloatingMenu>
        </div>
      ) : null}
      <span className="grow" />
      <button
        type="button"
        className="ib"
        title={collapsed ? SHELL_UI.expand : SHELL_UI.collapse}
        aria-label={collapsed ? SHELL_UI.expand : SHELL_UI.collapse}
        onClick={() => props.onPatch({ layout: { shellCollapsed: !collapsed } })}
      >
        <Icon name={collapsed ? 'panel' : 'min'} />
      </button>
    </div>
  )

  return (
    <section
      className={`shell-panel${collapsed ? ' collapsed' : ''}`}
      style={collapsed ? undefined : { height: props.layout.shellHeight }}
      aria-label={SHELL_UI.label}
      data-focus-region="shell"
    >
      {bar}
      {collapsed ? null : activeTab !== undefined ? (
        <div className="shell-body">
          <TerminalStatusStrip
            tab={activeTab}
            connectionOpen={props.connectionOpen}
            device={props.device}
            onReconnect={() => props.onReconnect(activeTab.key)}
            onClose={() => {
              if (active !== undefined) hide(active)
            }}
          />
          {connection === null ? null : (
            <TerminalHost
              tab={activeTab}
              connection={connection}
              visible={props.workspaceVisible}
            />
          )}
        </div>
      ) : (
        <div className="shempty">
          <span>{sessions.length > 0 ? SHELL_UI.hiddenEmpty : SHELL_UI.emptyHint}</span>
          <button
            type="button"
            className="btn sm"
            disabled={!props.canWrite || !deviceOnline}
            onClick={() => create('shell')}
          >
            <Icon name="shell" />
            {SHELL_UI.emptyTitle(props.projectName)}
          </button>
        </div>
      )}
    </section>
  )
}
