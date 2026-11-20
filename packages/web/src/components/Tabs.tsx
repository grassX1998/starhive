import type { ChatEngine, DeviceSummary } from '@starhive/protocol'
import { useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode, WheelEvent as ReactWheelEvent } from 'react'

import { APP_UI, KIND_LABEL, TABS_UI, type ConnectionPhase } from '../copy'
import { Icon } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import { tabLabel, type Tab, type TerminalTab } from '../state/appState'

const ALT = isMac() ? '⌥' : 'Alt+'
const CHAT_ENGINES: readonly ChatEngine[] = ['claude', 'codex', 'opencode']

function TabDot({ tab, connection }: { tab: TerminalTab; connection: ConnectionPhase }): ReactNode {
  const status = connection !== 'open' ? 'reconnecting' : tab.status
  if (status === 'reconnecting' || status === 'connecting') {
    return <span className="dot warn pulse" title="重连中" aria-label="重连中" />
  }
  if (status === 'offline') return <span className="dot off" title="设备离线" aria-label="设备离线" />
  if (status === 'slow' || status === 'error') {
    return <span className="dot err" title="已断开" aria-label="已断开" />
  }
  if (status === 'gone') {
    return <span className="dot idle" title="会话已结束" aria-label="会话已结束" />
  }
  return null
}

export interface TabsProps {
  tabs: Tab[]
  activeTab: string | null
  devices: DeviceSummary[]
  connection: ConnectionPhase
  sidebarVisible: boolean
  canWrite: boolean
  /** 编辑器标签是否有未保存内容（标题前的实心圆点）。 */
  dirtyEditors: Record<string, boolean>
  onActivate: (key: string) => void
  onClose: (key: string) => void
  onNewSession: () => void
  onOpenFolder: () => void
  onNewChat: (engine: ChatEngine) => void
  onShowSidebar: () => void
  onTabMenu: (event: ReactMouseEvent, key: string) => void
}

export function Tabs(props: TabsProps): ReactNode {
  const { tabs, activeTab, devices, connection, dirtyEditors } = props
  const stripRef = useRef<HTMLDivElement>(null)
  const [newMenu, setNewMenu] = useState(false)
  const newMenuRef = useRef<HTMLDivElement>(null)

  // 标签多到放不下时只在条内横向滚动（不显示滚动条），并保证当前标签始终可见
  useEffect(() => {
    if (!activeTab) return
    const el = stripRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(activeTab)}"]`)
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTab, tabs.length])

  useEffect(() => {
    if (!newMenu) return
    const close = (event: MouseEvent): void => {
      if (newMenuRef.current?.contains(event.target as Node) === true) return
      setNewMenu(false)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setNewMenu(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', escape)
    }
  }, [newMenu])

  const onStripWheel = (event: ReactWheelEvent<HTMLDivElement>): void => {
    const strip = stripRef.current
    if (!strip || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
    strip.scrollLeft += event.deltaY
  }

  if (tabs.length === 0) return null
  return (
    <div className="tabs" role="tablist" aria-label={TABS_UI.tablist}>
      {props.sidebarVisible ? null : (
        <button
          type="button"
          className="ib"
          title={`显示侧边栏（${ALT}B）`}
          aria-label="显示侧边栏"
          onClick={props.onShowSidebar}
        >
          <Icon name="side" />
        </button>
      )}
      <div ref={stripRef} className="tab-strip" onWheel={onStripWheel}>
        {tabs.map(tab => {
          const hostname = devices.find(device => device.deviceId === tab.deviceId)?.hostname ?? tab.deviceId
          const label = tabLabel(tab)
          const icon =
            tab.type === 'terminal' ? tab.kind : tab.type === 'editor' ? 'folder' : tab.engine
          const active = tab.key === activeTab
          return (
            <div
              key={tab.key}
              data-key={tab.key}
              className={`tab${active ? ' on' : ''}${tab.type === 'terminal' ? '' : ' light'}`}
              role="tab"
              aria-selected={active}
              tabIndex={0}
              title={
                tab.type === 'editor'
                  ? `${label} · ${hostname} · ${tab.rootPath}`
                  : tab.type === 'chat'
                    ? `${label} · ${hostname}`
                    : `${label} · ${hostname} · ${tab.cwd}`
              }
              onClick={() => props.onActivate(tab.key)}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  props.onActivate(tab.key)
                }
              }}
              onAuxClick={event => {
                if (event.button === 1) {
                  event.preventDefault()
                  props.onClose(tab.key)
                }
              }}
              onContextMenu={event => props.onTabMenu(event, tab.key)}
            >
              <Icon name={icon} />
              {tab.type === 'terminal' ? <TabDot tab={tab} connection={connection} /> : null}
              {tab.type === 'editor' && dirtyEditors[tab.key] === true ? (
                <span className="dot dirty" title={TABS_UI.dirty} aria-label={TABS_UI.dirty} />
              ) : null}
              <span className="t">{label}</span>
              <span className="dev small">{hostname}</span>
              <button
                type="button"
                className="ib x"
                title={
                  tab.type === 'terminal'
                    ? TABS_UI.closeTerminal(ALT, label)
                    : TABS_UI.closeTab(label)
                }
                aria-label={`${TABS_UI.closeTab(label)}${tab.type === 'terminal' ? TABS_UI.terminalCloseSuffix : ''}`}
                onClick={event => {
                  event.stopPropagation()
                  props.onClose(tab.key)
                }}
              >
                <Icon name="x" />
              </button>
            </div>
          )
        })}
      </div>
      <div className="tab-plus" ref={newMenuRef}>
        <button
          type="button"
          className="ib"
          title={TABS_UI.newTitle(ALT)}
          aria-label={TABS_UI.newMenu}
          aria-expanded={newMenu}
          disabled={!props.canWrite}
          onClick={() => setNewMenu(open => !open)}
        >
          <Icon name="plus" />
        </button>
        {newMenu ? (
          <div className="tab-newmenu" role="menu" aria-label={TABS_UI.newMenu}>
            <button
              type="button"
              role="menuitem"
              className="mi"
              onClick={() => {
                setNewMenu(false)
                props.onOpenFolder()
              }}
            >
              <Icon name="folder" />
              {APP_UI.openFolderMenu}
            </button>
            {CHAT_ENGINES.map(engine => (
              <button
                key={engine}
                type="button"
                role="menuitem"
                className="mi"
                onClick={() => {
                  setNewMenu(false)
                  props.onNewChat(engine)
                }}
              >
                <Icon name={engine} />
                {APP_UI.newChatMenu(KIND_LABEL[engine])}
              </button>
            ))}
            <div className="msep" />
            <button
              type="button"
              role="menuitem"
              className="mi"
              onClick={() => {
                setNewMenu(false)
                props.onNewSession()
              }}
            >
              <Icon name="shell" />
              {APP_UI.newTerminalMenu}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
