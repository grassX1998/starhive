/**
 * Minimal client-context typings for the starhive web plugins.
 *
 * DSH's `dsh-client-ui-slots` package is not installed as a separate package
 * (it is bundled into the shell baseline), so only the faces these plugins use
 * are declared here. Shapes are taken from the installed client bundles of
 * `@deepseek-ai/dsh-client-ui-layout` / `-renderer` / `-session` /
 * `-workspace` (DSH 0.2.2-alpha.2).
 */
import type { ComponentType, ReactNode } from 'react'

/** Slot kinds supported by the shell's slot core. */
export type SlotKind = 'single' | 'list' | 'keyed' | 'chain'

export interface SlotChildDeclaration {
  kind: SlotKind
  scope?: 'root' | 'session' | 'session-maybe'
  reserved?: string[]
}

export interface SlotRegistration {
  name: string
  /** Child slots declared for downstream plugins (rendered or not). */
  children?: Record<string, SlotChildDeclaration>
  /** Optional stable key for keyed/list slots. */
  key?: string
  /** Stable id for list entries. */
  id?: string
  /** Ordering hint for list/keyed slots. */
  order?: number
  /** Single-slot election: the lowest priority renders; equal priorities throw. */
  priority?: number
  locale?: string
  /** Extra props injected into the registered component. */
  inject?: () => Record<string, unknown>
}

export interface SlotsService {
  register(options: SlotRegistration, component: ComponentType<any>): () => void
  /**
   * Run `fn` once `name` is declared, and again after re-declaration. The
   * callback may return a disposer or be a generator that yields registrations.
   */
  inject(name: string, fn: () => unknown): () => void
  renderSlot(name: string, props?: Record<string, unknown>, opts?: { entryKey?: string }): ReactNode
}

/** One root-scoped navigation value exposed by the layout store. */
export interface PanelInfo {
  /** Selected global panel; `null` displays the stock Conversation. */
  readonly activePanelId: string | null
}

/** Layout service provided by the stock `ui-layout` client plugin. */
export interface LayoutService {
  /**
   * Selected central panel from the same store that renders the main slot.
   * `null` selects the stock conversation; other values must be registered keys.
   */
  readonly panelInfo: ObservableSnapshot<PanelInfo>
  /** `null` selects the stock conversation; other values must be registered main keys. */
  selectPanel(panelId: string | null): void
  /** Toggle the stock sidebar closed/open (v3 keeps it collapsed). */
  toggleSidebar?(): void
}

/** Props the renderer hands to slot occupants. */
export interface SlotComponentProps {
  renderSlot(name: string, props?: Record<string, unknown>): ReactNode
  /**
   * Render a registered factory slot (e.g. the stock `conversation.content`).
   * The optional `slots` map supplies the factory's local components.
   */
  renderFactorySlot(
    name: string,
    props: Record<string, unknown>,
    options?: {
      slots?: Record<string, ComponentType<any>>
      fallback?: ReactNode
    },
  ): ReactNode
}

/** Generic observable snapshot (`@deepseek-ai/dsh-client-store` shape). */
export interface ObservableSnapshot<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** One logical RPC result from the Connection client. */
export type ConnectionRpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false
      readonly error: {
        readonly code: string
        readonly message: string
        readonly details: Record<string, unknown>
      }
    }

/** Generic authenticated RPC channel caller (`ctx.connection.rpc`, DSH 6.4.4). */
export interface ConnectionRpc {
  call(
    channel: string,
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<ConnectionRpcResult<unknown>>
}

/** The slice of `ctx.connection` this bundle uses. */
export interface ConnectionService {
  readonly rpc: ConnectionRpc
}

// ---------------------------------------------------------------------------
// stock `sessions` service (starhive reads the native catalog directly)
// ---------------------------------------------------------------------------

/** One native Session catalog row (`ClientSessions.list` snapshot entry). */
export interface SessionSummaryView {
  readonly id: string
  /** Latest durable log-backed title, absent until the Host projects one. */
  readonly title?: string
  /** Human-facing label: durable title, project basename, then session id. */
  readonly displayTitle: string
  readonly cwd?: string
  readonly parentId?: string
  /** Coarse durable origin; `subagent` rows are hidden from the starhive list. */
  readonly origin?: 'subagent'
  readonly running: boolean
  /** New-conversation presentation and reuse eligibility. */
  readonly blank: boolean
  readonly updatedAt: number
  /** Local ownership counts by consumer source. */
  readonly retainedBy: Readonly<Partial<Record<string, number>>>
  /**
   * Host-projected summary values; `agentPreset` names the Session's agent
   * preset (`cordis` = 创造模式) once the Host projects it.
   */
  readonly projectionValues?: Readonly<{ agentPreset?: unknown }>
}

/** Catalog metadata and local source counts. */
export interface SessionListSnapshot {
  /** Host list order; every id has a matching byId row in the same snapshot. */
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, SessionSummaryView>>
  /** Arrival lifecycle: `pending`, `ready`, ... */
  readonly phase: string
}

/** The rename verb on the session face (RemoteResult, not a throw). */
export interface SessionFaceView {
  rename(title: string): Promise<ConnectionRpcResult<{ title: string; seq: number }>>
}

/** Identity-stable logical binding for one materialized native Session. */
export interface SessionBindingView {
  readonly sessionId: string
  readonly session: SessionFaceView
}

/** Reference retained for a Session; release only once. */
export interface SessionReference {
  readonly sessionId: string
  /** Shared binding; valid while this reference is live. */
  readonly binding: SessionBindingView
  release(): void
}

/** The slice of the stock `sessions` service this bundle uses. */
export interface SessionsService {
  readonly list: ObservableSnapshot<SessionListSnapshot>
  retain(target: string, options: { source: string; signal?: AbortSignal }): SessionReference
  /**
   * Create (or reuse) a native Session on the Host. `sessionId` is omitted: the
   * Host owns native identities.
   */
  create(options?: {
    workspaceId?: string
    cwd?: string
    sessionId?: string
    agentPreset?: string
  }): Promise<string>
  /** Refresh the Host-authoritative Session list. */
  refresh(): Promise<void>
}

// ---------------------------------------------------------------------------
// stock `workspaces` / `uiWorkspace` services
// ---------------------------------------------------------------------------

export interface WorkspaceView {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
}

export interface WorkspaceListSnapshot {
  readonly items: readonly WorkspaceView[]
  /** Registry-global archived Session ids (the Host keeps archived rows out of grouping surfaces). */
  readonly archivedSessionIds: readonly string[]
  /** Registry-global pin set, most recently pinned first (native Session pin). */
  readonly pinnedSessionIds: readonly string[]
  readonly phase: string
}

/** The slice of the stock `workspaces` service this bundle uses. */
export interface WorkspacesService {
  readonly list: ObservableSnapshot<WorkspaceListSnapshot>
  /** Initialize or reuse the default Workspace (fresh installs). */
  initializeDefault(signal?: AbortSignal): Promise<WorkspaceView | undefined>
  /**
   * Archive a Session from Workspace grouping surfaces (DSH exposes no Session
   * delete verb; archive is the strongest public removal). Without
   * `stopActivity` the Host refuses Sessions with running work as
   * `workspace/session-active`.
   */
  archiveSession(
    sessionId: string,
    options?: { readonly stopActivity?: boolean },
  ): Promise<void>
  /** Restore an archived Session to its recorded Workspace position. */
  unarchiveSession(sessionId: string): Promise<void>
  /** Pin a Session ahead of unpinned Sessions on Workspace grouping surfaces. */
  pinSession(sessionId: string): Promise<void>
  /** Remove a Session's pin without changing its saved Session order. */
  unpinSession(sessionId: string): Promise<void>
}

/** Cross-Controller native Session navigation (`ctx.uiWorkspace`). */
export interface UiWorkspaceService {
  /** Select a Session and show its Conversation as one native navigation action. */
  openSession(target: string): void
}

// ---------------------------------------------------------------------------
// session-scoped standard kit handed to `starhive.chat.content`
// ---------------------------------------------------------------------------

/** Session snapshot fields used to compute the embedded content phase. */
export interface SessionSnapshotView {
  readonly blank: boolean
  readonly running: boolean
  readonly promptAttempted: boolean
  readonly awaitingFirstTurn: boolean
  readonly openState: string
}

/** Conversation snapshot fields used to compute the embedded content phase. */
export interface ConversationSnapshotView {
  /** Native conversation targets; non-empty means the session has content. */
  readonly activeTargets: ReadonlySet<unknown>
}

type SelectorHook<Snapshot> = {
  <T>(selector: (snapshot: Snapshot) => T): T
}

/**
 * Standard-source hooks/props the renderer spreads onto a slot occupant.
 *
 * A `session`-scope occupant receives `useSession`/`useConversation`/
 * `useSessions` and `sessionId`; a slot that declares session children also
 * receives `SessionProvider` and `renderSlot`.
 */
export interface SessionKitHooks {
  readonly sessionId?: string
  readonly SessionProvider?: ComponentType<{
    session?: SessionReference
    empty?: () => ReactNode
    children?: ReactNode
  }>
  readonly useSessions?: SelectorHook<SessionListSnapshot>
  readonly useSession?: SelectorHook<SessionSnapshotView>
  readonly useConversation?: SelectorHook<ConversationSnapshotView>
}

/** Subset of the Cordis client context these plugins rely on. */
export interface ClientContext {
  slots: SlotsService
  logger: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
  effect(fn: () => void | (() => void), label?: string): () => void
  get(name: string): unknown
  /** Mount a child plugin (object plugin with `apply` / `inject`). */
  plugin(plugin: unknown, config?: unknown): unknown
  [service: string]: unknown
}
