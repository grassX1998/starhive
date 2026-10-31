/**
 * Managed/external session tab strip (WP13 split).
 *
 * Closing a tab only detaches the view; external sessions are read-only mirror
 * entries and never expose a close control.
 *
 * @module @starhive/web/views/device/TerminalTabs
 */
import type { KeyboardEvent } from 'react'
import { Icon } from '@starhive/web-icons'
import type { AgentSessionView } from '../../api/types'
import { shortId } from './common'

export interface TerminalTabsProps {
  readonly tabs: readonly AgentSessionView[]
  readonly activeId: string | undefined
  readonly onActivate: (agentId: string) => void
  readonly onCloseTab: (agentId: string) => void
  readonly onCreate: () => void
  readonly createBlocked: boolean
}

export function TerminalTabs({
  tabs,
  activeId,
  onActivate,
  onCloseTab,
  onCreate,
  createBlocked,
}: TerminalTabsProps) {
  const onTabKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target
    if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'tab') return
    if (tabs.length === 0) return
    const index = Math.max(0, tabs.findIndex((tab) => tab.id === activeId))
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else return
    event.preventDefault()
    const tab = tabs[next]
    if (tab !== undefined) onActivate(tab.id)
  }

  return (
    <div className="sh-device-tabs" role="tablist" aria-label="受管会话" onKeyDown={onTabKey}>
      {tabs.map((tab) => {
        const selected = tab.id === activeId
        const external = tab.ownership !== 'managed'
        return (
          <div
            key={tab.id}
            className={`sh-device-tab-unit${selected ? ' is-current' : ''}${external ? ' is-external' : ''}`}
          >
            <button
              type="button"
              role="tab"
              id={`sh-device-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls="sh-device-terminal-panel"
              tabIndex={selected ? 0 : -1}
              className="sh-device-tab"
              data-device-tab={tab.id}
              data-device-tab-ownership={tab.ownership}
              title={`${tab.displayName} · ${tab.state} · ${tab.streamId}`}
              onClick={() => onActivate(tab.id)}
            >
              <Icon id={tab.agentKind === 'claude' ? 'agent' : 'terminal'} size={13} />
              <span className="sh-device-tab-name" data-device-tab-name>
                {tab.displayName}
              </span>
              <span className="sh-device-tab-id">{shortId(tab.id)}</span>
              <span
                className={`sh-device-dot${tab.state === 'running' ? '' : ' off'}`}
                aria-label={tab.state === 'running' ? '运行中' : tab.state}
              />
            </button>
            {external ? (
              <span className="sh-device-tab-badge">只读</span>
            ) : (
              <button
                type="button"
                className="sh-device-tab-close"
                data-device-detach={tab.id}
                aria-label={`关闭 ${tab.displayName} 视图，会话继续运行`}
                title="关闭视图，不终止进程"
                onClick={() => onCloseTab(tab.id)}
              >
                <Icon id="close" size={13} />
              </button>
            )}
          </div>
        )
      })}
      <button
        type="button"
        className="sh-icon-button sh-device-new-tab"
        data-device-new
        aria-label="新建 Claude 或 Codex 会话"
        title="新建 Claude 或 Codex 会话"
        disabled={createBlocked}
        onClick={onCreate}
      >
        <Icon id="plus" size={15} />
      </button>
    </div>
  )
}
