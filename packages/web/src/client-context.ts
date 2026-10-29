/**
 * Minimal client-context typings for the starhive web plugin.
 *
 * DSH's `dsh-client-ui-slots` package is not installed as a separate package
 * (it is bundled into the shell baseline), so only the faces this plugin uses
 * are declared here. Shapes are taken from the installed client bundles of
 * `@deepseek-ai/dsh-client-ui-layout` / `-renderer` / `-goal` (DSH 0.2.2-alpha.2).
 */
import type { ComponentType } from 'react'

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
  /** Ordering hint for list/keyed slots. */
  order?: number
  /** Single-slot election: the lowest priority renders; equal priorities throw. */
  priority?: number
  locale?: string
}

export interface SlotsService {
  register(options: SlotRegistration, component: ComponentType<any>): () => void
  renderSlot(name: string, props: Record<string, unknown>): unknown
}

/** Subset of the Cordis client context this plugin relies on. */
export interface ClientContext {
  slots: SlotsService
  logger: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
  effect(fn: () => void | (() => void), label?: string): () => void
  get(name: string): unknown
  [service: string]: unknown
}
