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
}

/** Props the renderer hands to slot occupants. */
export interface SlotComponentProps {
  renderSlot(name: string, props?: Record<string, unknown>): ReactNode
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
