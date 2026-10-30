/**
 * Hash routing for the v3 shell (no router library).
 *
 * The conversation is no longer a route: it is the permanent left column of the
 * keyed `main=starhive` panel. The right workspace has exactly four views:
 * ToDo (default), Scenario, Flow and Device. Old bookmarks (`#/`, `#/conv`,
 * `#/scn`, `#/admin`, `#/arch`) are normalized onto this surface: the shell
 * stays on the same conversation column and the old conversation identity is
 * retained; the architecture view is retired.
 *
 * The store is a tiny observable consumed with React's
 * `useSyncExternalStore`; the shell subscribes to it and always selects the
 * starhive main panel.
 */
export type RouteId = 'todo' | 'scenario' | 'flow' | 'device'

/** The only keyed main panel the v3 shell selects. */
export type MainPanelId = 'starhive'

export interface RouteDefinition {
  id: RouteId
  hash: string
  label: string
  icon: string
  /** Component id rendered inside the right workspace. */
  view: RouteId
}

export const ROUTES: readonly RouteDefinition[] = [
  { id: 'todo', hash: '#/todo', label: 'ToDo', icon: 'todo', view: 'todo' },
  { id: 'scenario', hash: '#/scenario', label: 'Scenario', icon: 'scenario', view: 'scenario' },
  { id: 'flow', hash: '#/flow', label: 'Flow', icon: 'flow', view: 'flow' },
  { id: 'device', hash: '#/device', label: 'Device', icon: 'device', view: 'device' },
]

/** The four top-level workspace tabs (all of them). */
export const TOP_TABS: readonly RouteDefinition[] = ROUTES

const BY_ID = new Map(ROUTES.map((route) => [route.id, route]))
const BY_HASH = new Map(ROUTES.map((route) => [route.hash, route.id]))

/** Retired or legacy hashes that still resolve onto the v3 surface. */
const HASH_ALIASES: Readonly<Record<string, RouteId>> = {
  '#/': 'todo',
  '#/conv': 'todo',
  '#/arch': 'todo',
  '#/scn': 'scenario',
  '#/admin': 'device',
}

/** Parse a location hash into a known route; unknown/empty hashes fall back to ToDo. */
export function parseHash(hash: string): RouteId {
  const normalized = hash === '' ? '#/todo' : hash.split('?')[0] ?? hash
  return BY_HASH.get(normalized) ?? HASH_ALIASES[normalized] ?? 'todo'
}

/** Canonical hash for a route id. */
export function hashOf(id: RouteId): string {
  return BY_ID.get(id)?.hash ?? '#/todo'
}

export function routeById(id: RouteId): RouteDefinition {
  return BY_ID.get(id) ?? ROUTES[0]!
}

/** Whether `tabId` is the active workspace tab. */
export function isTabActive(tabId: RouteId, current: RouteId): boolean {
  return tabId === current
}

/** The keyed main panel is always `starhive`; the conversation never unmounts. */
export function panelForRoute(_id: RouteId): MainPanelId {
  return 'starhive'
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
