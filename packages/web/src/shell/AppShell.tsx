import { useSyncExternalStore } from 'react'
import { Icon } from '@starhive/web-icons'
import type { SlotComponentProps } from '../client-context'
import { StarhiveErrorBoundary, throwIfDebugError } from './ErrorBoundary'
import { PlaceholderView } from './PlaceholderView'
import { ROUTES, routeById, type RouteId, type RouteStore } from './routes'

function useRoute(store: RouteStore): RouteId {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

/** Top strip injected into the stock `shell.overlay` list slot. */
export function TopBar({ routeStore }: { routeStore: RouteStore }) {
  throwIfDebugError()
  const current = useRoute(routeStore)
  return (
    <header className="sh-topbar" data-starhive-topbar="r1" data-zone="topbar">
      <a
        className="sh-brand"
        href="#/"
        aria-label="starhive，回到对话"
        onClick={(event) => {
          event.preventDefault()
          routeStore.navigate('conversation')
        }}
      >
        <span className="sh-brand-mark"><Icon id="star" size={22} /></span>
        <span>starhive<span className="sh-brand-caption">WORKSPACE</span></span>
      </a>
      <nav className="sh-tabs" aria-label="主导航">
        {ROUTES.map((route) => {
          const active = route.id === current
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
      <span className="sh-topbar-status" data-starhive-build="m0-r1"><i />M0 · R1</span>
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

/** Default occupant of `starhive.upper` (M0 placeholders; web-conv lands in M1). */
export function UpperRegion({ routeStore }: { routeStore: RouteStore }) {
  const route = useRoute(routeStore)
  const definition = routeById(route)
  if (definition.view === null) {
    return (
      <section className="sh-placeholder" data-starhive-view="conversation">
        <p className="sh-placeholder-eyebrow">对话</p>
        <h1>对话由 stock 视图承载</h1>
        <p className="sh-placeholder-description">「对话」tab 已切回 stock conversation；本面板仅在场景 / Flow / 架构 / 管理下显示。</p>
      </section>
    )
  }
  return <PlaceholderView view={definition.view} />
}

/** Default occupant of `starhive.lower` (real xterm/tmux arrives in M1). */
export function LowerRegion() {
  return (
    <div className="sh-terminal" data-starhive-terminal="placeholder">
      <p className="sh-terminal-line"><span className="sh-terminal-prompt">$</span> starhive terminal (M1)</p>
      <p className="sh-terminal-note">下区终端占位 · xterm / tmux 接线在 M1 有界 tty 实验后接入</p>
    </div>
  )
}
