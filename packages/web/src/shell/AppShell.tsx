import { useSyncExternalStore } from 'react'
import { Icon } from '@starhive/web-icons'
import type { SessionsService, SlotComponentProps } from '../client-context'
import type { StarhiveApi } from '../api/client'
import { AdminView } from '../views/AdminView'
import { ConversationView } from '../views/ConversationView'
import { ScenarioView } from '../views/ScenarioView'
import { TodoView } from '../views/TodoView'
import { StarhiveErrorBoundary, throwIfDebugError } from './ErrorBoundary'
import { PlaceholderView } from './PlaceholderView'
import { TOP_TABS, isTabActive, routeById, type RouteId, type RouteStore } from './routes'

function useRoute(store: RouteStore): RouteId {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

/** Top strip injected into the stock `shell.overlay` list slot. */
export function TopBar({ routeStore }: { routeStore: RouteStore }) {
  throwIfDebugError()
  const current = useRoute(routeStore)
  const definition = routeById(current)
  return (
    <header className="sh-topbar" data-starhive-topbar="r1" data-zone="topbar">
      <a
        className="sh-brand"
        href="#/"
        aria-label="starhive，回到主对话"
        onClick={(event) => {
          event.preventDefault()
          routeStore.navigate('conversation')
        }}
      >
        <span className="sh-brand-mark"><Icon id="star" size={22} /></span>
        <span>starhive<span className="sh-brand-caption">WORKSPACE</span></span>
      </a>
      <nav className="sh-tabs" aria-label="主导航">
        {TOP_TABS.map((route) => {
          const active = isTabActive(route.id, current)
          return (
            <button
              key={route.id}
              type="button"
              className={`sh-tab${active ? ' is-current' : ''}`}
              data-starhive-tab={route.id}
              aria-current={active ? 'page' : undefined}
              onClick={() => routeStore.navigate(route.id)}
            >
              <Icon id={route.icon} size={17} /><span>{route.label}</span>
            </button>
          )
        })}
      </nav>
      {definition.tab === 'conversation' ? (
        <div className="sh-conv-switch" role="group" aria-label="对话入口">
          <button
            type="button"
            className={current === 'conversation' ? 'is-current' : undefined}
            data-starhive-conv-mode="main"
            aria-pressed={current === 'conversation'}
            onClick={() => routeStore.navigate('conversation')}
          >
            主对话
          </button>
          <button
            type="button"
            className={current === 'subconversation' ? 'is-current' : undefined}
            data-starhive-conv-mode="sub"
            aria-pressed={current === 'subconversation'}
            onClick={() => routeStore.navigate('subconversation')}
          >
            子对话
          </button>
        </div>
      ) : null}
      <span className="sh-topbar-status" data-starhive-build="m1-web"><i />M1 · web</span>
    </header>
  )
}

/** Keyed `main=starhive` occupant: upper view area + lower terminal placeholder. */
export function StarhivePanel({ renderSlot, routeStore }: SlotComponentProps & { routeStore: RouteStore }) {
  const route = useRoute(routeStore)
  return (
    <div className="sh-panel" data-starhive-panel="starhive" data-starhive-route={route}>
      <StarhiveErrorBoundary scope="上区">
        <section className="sh-upper" data-starhive-region="upper">
          {renderSlot('starhive.upper', {})}
        </section>
      </StarhiveErrorBoundary>
      <StarhiveErrorBoundary scope="下区">
        <section className="sh-lower" data-starhive-region="lower">
          {renderSlot('starhive.lower', {})}
        </section>
      </StarhiveErrorBoundary>
    </div>
  )
}

/** Default occupant of `starhive.upper`: M1 conversation / admin views, M2 placeholders for the rest. */
export function UpperRegion({
  routeStore,
  api,
  sessions,
  renderFactorySlot,
}: {
  routeStore: RouteStore
  api: StarhiveApi
  sessions: SessionsService
  renderFactorySlot: SlotComponentProps['renderFactorySlot']
}) {
  const route = useRoute(routeStore)
  const definition = routeById(route)
  if (definition.view === 'conv') {
    return <ConversationView api={api} sessions={sessions} renderFactorySlot={renderFactorySlot} />
  }
  if (definition.view === 'todo') {
    return <TodoView api={api} />
  }
  if (definition.view === 'scn') {
    return <ScenarioView api={api} />
  }
  if (definition.view === 'admin') {
    return <AdminView api={api} />
  }
  // `main` selects the stock conversation panel, never this keyed panel.
  if (definition.view === 'main') return null
  return <PlaceholderView view={definition.view} />
}

/** Default occupant of `starhive.lower` (real xterm/tmux arrives in M3). */
export function LowerRegion() {
  return (
    <div className="sh-terminal" data-starhive-terminal="placeholder">
      <p className="sh-terminal-line"><span className="sh-terminal-prompt">$</span> starhive terminal (M3)</p>
      <p className="sh-terminal-note">下区终端占位 · xterm / tmux 接线在 M1 有界 tty 实验后接入</p>
    </div>
  )
}
