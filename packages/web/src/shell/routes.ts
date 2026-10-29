/**
 * Hash routing for the starhive shell (M0, no router library).
 *
 * Routes are the five top tabs. The store is a tiny observable consumed with
 * React's `useSyncExternalStore`; the shell subscribes to it and mirrors the
 * active route onto `ctx.layout.selectPanel`.
 */
export type RouteId = 'conversation' | 'scenario' | 'flow' | 'architecture' | 'admin'

/** Panels that may be selected through `ctx.layout.selectPanel`. */
export type MainPanelId = null | 'starhive'

export interface RouteDefinition {
  id: RouteId
  hash: string
  label: string
  icon: string
  /** Keyed main panel to select; `null` keeps the stock conversation. */
  panel: MainPanelId
  /** Placeholder view rendered by the starhive panel (conversation has none). */
  view: 'scn' | 'flow' | 'arch' | 'admin' | null
}

export const ROUTES: readonly RouteDefinition[] = [
  { id: 'conversation', hash: '#/', label: '对话', icon: 'chat', panel: null, view: null },
  { id: 'scenario', hash: '#/scn', label: '场景', icon: 'scenario', panel: 'starhive', view: 'scn' },
  { id: 'flow', hash: '#/flow', label: 'Flow', icon: 'flow', panel: 'starhive', view: 'flow' },
  { id: 'architecture', hash: '#/arch', label: '架构', icon: 'architecture', panel: 'starhive', view: 'arch' },
  { id: 'admin', hash: '#/admin', label: '管理', icon: 'manage', panel: 'starhive', view: 'admin' },
]

const BY_ID = new Map(ROUTES.map((route) => [route.id, route]))
const BY_HASH = new Map(ROUTES.map((route) => [route.hash, route]))

/** Parse a location hash into a known route; unknown/empty hashes fall back to conversation. */
export function parseHash(hash: string): RouteId {
  const normalized = hash === '' ? '#/' : hash
  return BY_HASH.get(normalized.split('?')[0] ?? normalized)?.id ?? 'conversation'
}

/** Canonical hash for a route id. */
export function hashOf(id: RouteId): string {
  return BY_ID.get(id)?.hash ?? '#/'
}

export function routeById(id: RouteId): RouteDefinition {
  return BY_ID.get(id) ?? ROUTES[0]!
}

export function panelForRoute(id: RouteId): MainPanelId {
  return routeById(id).panel
}

export interface RouteStore {
  getSnapshot(): RouteId
  subscribe(listener: () => void): () => void
  /** Navigate by assigning the canonical hash; the hashchange handler updates state. */
  navigate(id: RouteId): void
  dispose(): void
}

/**
 * Create the route store and normalize the current hash to a canonical form.
 * `replaceState` is used for normalization so the first paint adds no history
 * entry and fires no spurious hashchange.
 */
export function createRouteStore(win: Window): RouteStore {
  const listeners = new Set<() => void>()
  let current = parseHash(win.location.hash)

  const canonical = hashOf(current)
  if (win.location.hash !== canonical) {
    const url = new URL(win.location.href)
    url.hash = canonical
    win.history.replaceState(win.history.state, '', url)
  }

  const notify = () => {
    for (const listener of [...listeners]) listener()
  }

  const onHashChange = () => {
    const next = parseHash(win.location.hash)
    if (next === current) return
    current = next
    notify()
  }

  win.addEventListener('hashchange', onHashChange)

  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    navigate(id) {
      const hash = hashOf(id)
      if (win.location.hash === hash) return
      win.location.hash = hash
    },
    dispose() {
      win.removeEventListener('hashchange', onHashChange)
      listeners.clear()
    },
  }
}
