/**
 * v3 shell: 56px rail, permanent conversation column, four-view workspace.
 *
 * Everything renders inside the keyed `main=starhive` panel. The stock sidebar
 * is collapsed/hidden (registrations untouched), the stock conversation panel
 * is never selected, and the old overlay topbar + lower terminal region are
 * gone. The four view tabs live in the workspace header, matching the v3.4
 * prototype (`docs/design/v3-shell/prototype.html`).
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { Icon } from '@starhive/web-icons'
import type { SessionsService, SlotComponentProps } from '../client-context'
import type { StarhiveApi } from '../api/client'
import { ConversationColumn } from '../views/ConversationColumn'
import { DomainPlaceholder } from '../views/DomainPlaceholder'
import { TodoView } from '../views/TodoView'
import { StarhiveErrorBoundary } from './ErrorBoundary'
import { TOP_TABS, isTabActive, routeById, type RouteId, type RouteStore } from './routes'

function useRoute(store: RouteStore): RouteId {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

export interface StarhivePanelProps extends SlotComponentProps {
  readonly routeStore: RouteStore
  readonly api: StarhiveApi
  readonly sessions: SessionsService
}

/** Keyed `main=starhive` occupant: rail + conversation column + workspace. */
export function StarhivePanel({
  routeStore,
  api,
  sessions,
  renderFactorySlot,
}: StarhivePanelProps) {
  const route = useRoute(routeStore)
  const [newConversationNonce, setNewConversationNonce] = useState(0)
  const [settingsOpen, setSettingsOpen] = useState(false)

  return (
    <div
      className="sh-shell"
      data-starhive-panel="starhive"
      data-starhive-route={route}
    >
      <aside className="sh-rail" data-starhive-rail aria-label="快捷操作">
        <button
          type="button"
          className="sh-rail-button"
          data-starhive-action="new-conversation"
          title="新会话"
          aria-label="新会话"
          onClick={() => setNewConversationNonce((value) => value + 1)}
        >
          <Icon id="plus" size={20} />
        </button>
        <button
          type="button"
          className="sh-rail-button sh-rail-settings"
          data-starhive-action="open-settings"
          title="设置"
          aria-label="设置"
          aria-expanded={settingsOpen}
          onClick={() => setSettingsOpen((value) => !value)}
        >
          <Icon id="settings" size={20} />
        </button>
        {settingsOpen ? (
          <SettingsMenu onClose={() => setSettingsOpen(false)} />
        ) : null}
      </aside>

      <div className="sh-work" data-starhive-work>
        <StarhiveErrorBoundary scope="对话列">
          <ConversationColumn
            api={api}
            sessions={sessions}
            renderFactorySlot={renderFactorySlot}
            newConversationNonce={newConversationNonce}
          />
        </StarhiveErrorBoundary>
        <StarhiveErrorBoundary scope="工作区">
          <DomainRegion routeStore={routeStore} route={route} api={api} />
        </StarhiveErrorBoundary>
      </div>
    </div>
  )
}

/** Two-item placeholder settings menu; no product configuration API exists yet. */
function SettingsMenu({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    const onClick = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Element && target.closest('.sh-rail') !== null) return
      onClose()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('click', onClick)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('click', onClick)
    }
  }, [onClose])

  return (
    <div className="sh-settings-menu" data-starhive-settings-menu role="menu" aria-label="设置">
      <p className="sh-settings-title">设置</p>
      <button type="button" role="menuitem" data-starhive-settings-item="general" disabled>
        通用设置 <small>TODO</small>
      </button>
      <button type="button" role="menuitem" data-starhive-settings-item="agents" disabled>
        Agent 与模型 <small>TODO</small>
      </button>
    </div>
  )
}

/** Workspace: four view tabs + the active view body. */
function DomainRegion({
  routeStore,
  route,
  api,
}: {
  routeStore: RouteStore
  route: RouteId
  api: StarhiveApi
}) {
  return (
    <section className="sh-domain" data-starhive-domain aria-label="工作区">
      <nav className="sh-tabs" data-starhive-tabs aria-label="工作区视图">
        {TOP_TABS.map((tab) => {
          const active = isTabActive(tab.id, route)
          return (
            <button
              key={tab.id}
              type="button"
              className={`sh-tab${active ? ' is-current' : ''}`}
              data-starhive-tab={tab.id}
              aria-current={active ? 'page' : undefined}
              onClick={() => routeStore.navigate(tab.id)}
            >
              <Icon id={tab.icon} size={16} />
              <span>{tab.label}</span>
            </button>
          )
        })}
      </nav>
      <div className="sh-domain-body">
        {route === 'todo' ? (
          <TodoView api={api} />
        ) : (
          <DomainPlaceholder id={route} label={routeById(route).label} />
        )}
      </div>
    </section>
  )
}
