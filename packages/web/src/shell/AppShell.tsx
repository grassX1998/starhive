/**
 * v3 shell: 56px rail, permanent conversation column, four-view workspace.
 *
 * Everything renders inside the keyed `main=starhive` panel. The stock sidebar
 * is collapsed/hidden (registrations untouched), the stock conversation panel
 * is never selected, and the old overlay topbar + lower terminal region are
 * gone. The four view tabs live in the workspace header, matching the v3.4
 * prototype (`docs/design/v3-shell/prototype.html`).
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Icon } from '@starhive/web-icons'
import type {
  LayoutService,
  SessionKitHooks,
  SessionsService,
  SlotComponentProps,
  UiWorkspaceService,
  WorkspacesService,
} from '../client-context'
import type { StarhiveApi } from '../api/client'
import { ConversationColumn, type SessionZone } from '../views/ConversationColumn'
import { DeviceRegion } from '../views/device/DeviceRegion'
import { DomainPlaceholder } from '../views/DomainPlaceholder'
import { TodoView } from '../views/TodoView'
import { StarhiveErrorBoundary } from './ErrorBoundary'
import { PluginRailButtons, type PluginsController } from './plugins'
import { TOP_TABS, isTabActive, routeById, type RouteId, type RouteStore } from './routes'

function useRoute(store: RouteStore): RouteId {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

export interface StarhivePanelProps extends SlotComponentProps, SessionKitHooks {
  readonly routeStore: RouteStore
  readonly api: StarhiveApi
  readonly sessions: SessionsService
  readonly workspaces: WorkspacesService
  readonly uiWorkspace: UiWorkspaceService
  readonly layout: LayoutService
  /** 插件中心 / 插件管理入口（切到 stock `main=plugins`）。 */
  readonly plugins: PluginsController
  /** Present because the main seat declares a session-scope child slot. */
  readonly SessionProvider: NonNullable<SessionKitHooks['SessionProvider']>
}

/** Keyed `main=starhive` occupant: rail + conversation column + workspace. */
export function StarhivePanel({
  routeStore,
  api,
  sessions,
  workspaces,
  uiWorkspace,
  layout,
  plugins,
  SessionProvider,
  renderSlot,
  renderFactorySlot,
}: StarhivePanelProps) {
  const route = useRoute(routeStore)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [zone, setZone] = useState<SessionZone>('chat')
  const createSessionRef = useRef<((agentPreset?: string) => void) | undefined>(undefined)

  return (
    <div
      className="sh-shell"
      data-starhive-panel="starhive"
      data-starhive-route={route}
      data-starhive-creating={creating ? 'true' : undefined}
    >
      <aside className="sh-rail" data-starhive-rail aria-label="快捷操作">
        <button
          type="button"
          className="sh-rail-button"
          data-starhive-action="new-conversation"
          title="新会话"
          aria-label="新会话"
          aria-busy={creating}
          disabled={creating}
          onClick={() => createSessionRef.current?.()}
        >
          <Icon id="plus" size={20} />
        </button>
        {/*
          创造模式（DSH `cordis` preset）。The embedded conversation never shows
          the stock hero row that hosts the preset picker, and the stock
          sidebar/settings are hidden, so the rail carries the creator entry.
        */}
        <button
          type="button"
          className="sh-rail-button"
          data-starhive-action="new-creator-conversation"
          title="新建创造模式会话"
          aria-label="新建创造模式会话"
          aria-busy={creating}
          disabled={creating}
          onClick={() => createSessionRef.current?.('cordis')}
        >
          <Icon id="creator" size={20} />
        </button>
        <div className="sh-rail-divider" aria-hidden="true" />
        {(
          [
            ['chat', '会话', 'chat'],
            ['project', '项目', 'project'],
            ['archive', '归档', 'archive'],
          ] as const
        ).map(([id, label, icon]) => (
          <button
            key={id}
            type="button"
            className="sh-rail-button"
            data-starhive-rail-zone={id}
            title={label}
            aria-label={label}
            aria-pressed={zone === id}
            onClick={() => setZone(id)}
          >
            <Icon id={icon} size={20} />
          </button>
        ))}
        <div className="sh-rail-divider" aria-hidden="true" />
        <PluginRailButtons controller={plugins} active={null} />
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
        {settingsOpen ? <SettingsMenu onClose={() => setSettingsOpen(false)} /> : null}
      </aside>

      <div className="sh-work" data-starhive-work>
        <StarhiveErrorBoundary scope="对话列">
          <ConversationColumn
            sessions={sessions}
            workspaces={workspaces}
            uiWorkspace={uiWorkspace}
            layout={layout}
            api={api}
            zone={zone}
            onZoneChange={setZone}
            SessionProvider={SessionProvider}
            renderSlot={renderSlot}
            createSessionRef={createSessionRef}
            onCreatingChange={setCreating}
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
      <div className={`sh-domain-body${route === 'device' ? ' sh-domain-body--device' : ''}`}>
        {route === 'todo' ? (
          <TodoView api={api} />
        ) : route === 'device' ? (
          <DeviceRegion api={api} />
        ) : (
          <DomainPlaceholder id={route} label={routeById(route).label} />
        )}
      </div>
    </section>
  )
}
