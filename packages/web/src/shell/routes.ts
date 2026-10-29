/**
 * Hash routing for the starhive shell (no router library).
 *
 * Top tabs are the five navigation entries; `subconversation` is a second
 * conversation route reached from the conversation mode switch (docs/21 §4.4
 * keeps both entries: stock main conversation and the sub-agent direct path).
 * The store is a tiny observable consumed with React's `useSyncExternalStore`;
 * the shell subscribes to it and mirrors the active route onto
 * `ctx.layout.selectPanel`.
 */
export type RouteId =
  | 'conversation'
  | 'subconversation'
  | 'scenario'
  | 'todo'
  | 'flow'
  | 'architecture'
  | 'admin'

/** Panels that may be selected through `ctx.layout.selectPanel`. */
export type MainPanelId = null | 'starhive'

export interface RouteDefinition {
  id: RouteId
  hash: string
  label: string
  icon: string
  /** Keyed main panel to select; `null` keeps the stock conversation. */
  panel: MainPanelId
  /** View rendered by the starhive panel (`main` never enters it). */
  view: 'main' | 'conv' | 'scn' | 'todo' | 'flow' | 'arch' | 'admin'
  /** Top tab highlighted for this route (sub-routes share their parent tab). */
  tab: RouteId
  /** Whether this route appears as a top-level tab. */
  topTab: boolean
}

export const ROUTES: readonly RouteDefinition[] = [
  // docs/21 §4.4 entry 1: main-agent conversation = stock conversation direct.
  { id: 'conversation', hash: '#/', label: '对话', icon: 'chat', panel: null, view: 'main', tab: 'conversation', topTab: true },
  // docs/21 §4.4 entry 2: sub-agent direct conversation = control acceptance.
  { id: 'subconversation', hash: '#/conv', label: '子对话', icon: 'chat', panel: 'starhive', view: 'conv', tab: 'conversation', topTab: false },
  { id: 'scenario', hash: '#/scn', label: '场景', icon: 'scenario', panel: 'starhive', view: 'scn', tab: 'scenario', topTab: true },
  { id: 'todo', hash: '#/todo', label: '待办', icon: 'todo', panel: 'starhive', view: 'todo', tab: 'todo', topTab: true },
  { id: 'flow', hash: '#/flow', label: 'Flow', icon: 'flow', panel: 'starhive', view: 'flow', tab: 'flow', topTab: true },
  { id: 'architecture', hash: '#/arch', label: '架构', icon: 'architecture', panel: 'starhive', view: 'arch', tab: 'architecture', topTab: true },
  { id: 'admin', hash: '#/admin', label: '管理', icon: 'manage', panel: 'starhive', view: 'admin', tab: 'admin', topTab: true },
]

/** The five top-level navigation entries. */
export const TOP_TABS: readonly RouteDefinition[] = ROUTES.filter((route) => route.topTab)

const BY_ID = new Map(ROUTES.map((route) => [route.id, route]))
const BY_HASH = new Map(ROUTES.map((route) => [route.hash, route.id]))

/** Parse a location hash into a known route; unknown/empty hashes fall back to `#/`. */
export function parseHash(hash: string): RouteId {
  const normalized = hash === '' ? '#/' : hash
  return BY_HASH.get(normalized.split('?')[0] ?? normalized) ?? 'conversation'
}

/** Canonical hash for a route id. */
export function hashOf(id: RouteId): string {
  return BY_ID.get(id)?.hash ?? '#/'
}

export function routeById(id: RouteId): RouteDefinition {
  return BY_ID.get(id) ?? ROUTES[0]!
}

/** Whether `tabId` is the top tab highlighted for the current route. */
export function isTabActive(tabId: RouteId, current: RouteId): boolean {
  return routeById(current).tab === tabId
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
