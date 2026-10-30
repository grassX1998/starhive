/**
 * Minimal client-context typings for the starhive web plugins.
 *
 * DSH's `dsh-client-ui-slots` package is not installed as a separate package
 * (it is bundled into the shell baseline), so only the faces these plugins use
 * are declared here. Shapes are taken from the installed client bundles of
 * `@deepseek-ai/dsh-client-ui-layout` / `-renderer` (DSH 0.2.2-alpha.2).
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

/** Layout service provided by the stock `ui-layout` client plugin. */
export interface LayoutService {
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

/** One Session catalog snapshot (`ctx.sessions.list`). */
export interface SessionListSnapshot {
  readonly ids: readonly string[]
  readonly phase: string
}

/** Reference retained for a Session; release only once. */
export interface SessionReference {
  release(): void
}

/** The slice of the stock `sessions` service this bundle uses. */
export interface SessionsService {
  readonly list: {
    getSnapshot(): SessionListSnapshot
    subscribe(listener: () => void): () => void
  }
  retain(target: string, options: { source: string; signal?: AbortSignal }): SessionReference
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
