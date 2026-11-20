import type { DeviceSummary } from '@starhive/protocol'
import { useEffect, useRef } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode, WheelEvent as ReactWheelEvent } from 'react'

import type { ConnectionPhase } from '../copy'
import { Icon } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import type { Tab } from '../state/appState'

const ALT = isMac() ? '⌥' : 'Alt+'

function TabDot({ tab, connection }: { tab: Tab; connection: ConnectionPhase }): ReactNode {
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
  onActivate: (key: string) => void
  onClose: (key: string) => void
  onNewSession: () => void
  onShowSidebar: () => void
  onTabMenu: (event: ReactMouseEvent, key: string) => void
}

export function Tabs(props: TabsProps): ReactNode {
  const { tabs, activeTab, devices, connection } = props
  const stripRef = useRef<HTMLDivElement>(null)

  // 标签多到放不下时只在条内横向滚动（不显示滚动条），并保证当前标签始终可见
  useEffect(() => {
    if (!activeTab) return
    const el = stripRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(activeTab)}"]`)
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTab, tabs.length])

  const onStripWheel = (event: ReactWheelEvent<HTMLDivElement>): void => {
    const strip = stripRef.current
    if (!strip || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
    strip.scrollLeft += event.deltaY
  }

  if (tabs.length === 0) return null
  return (
    <div className="tabs" role="tablist" aria-label="终端标签">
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
          return (
            <div
              key={tab.key}
              data-key={tab.key}
              className={`tab${tab.key === activeTab ? ' on' : ''}`}
              role="tab"
              aria-selected={tab.key === activeTab}
              tabIndex={0}
              title={`${tab.displayName} · ${hostname} · ${tab.cwd}`}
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
              <Icon name={tab.kind} />
              <TabDot tab={tab} connection={connection} />
              <span className="t">{tab.displayName}</span>
              <span className="dev small">{hostname}</span>
              <button
                type="button"
                className="ib x"
                title={`关闭标签（${ALT}W）· 会话会继续在设备上运行`}
                aria-label={`关闭标签 ${tab.displayName} · 会话会继续在设备上运行`}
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
      <button
        type="button"
        className="ib"
        title={`新会话（${ALT}T）`}
        aria-label="新会话"
        disabled={!props.canWrite}
        onClick={props.onNewSession}
      >
        <Icon name="plus" />
      </button>
    </div>
  )
}
