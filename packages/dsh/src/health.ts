/**
 * Health roll-up for the composed sub-modules.
 *
 * Cordis keeps the entry fiber ACTIVE even when a child fiber FAILED or stays
 * PENDING on a missing dependency, so the Plugins page alone cannot show a
 * broken transport. The parent tracks every child and exposes a snapshot.
 *
 * @module @starhive/dsh/health
 */

/** Cordis `FiberState` numeric values (const enum, not importable at runtime). */
export const FIBER_STATE = {
  0: 'pending',
  1: 'loading',
  2: 'active',
  3: 'failed',
  4: 'disposed',
  5: 'unloading',
} as const

export type ModuleState = (typeof FIBER_STATE)[keyof typeof FIBER_STATE] | 'unknown'

/** Structural slice of a Cordis fiber used here. */
export interface FiberLike {
  readonly state: number
  /** In-flight load/unload transition; rejects with the startup error. */
  readonly inertia?: Promise<unknown>
  await(): Promise<unknown>
}

export interface ModuleHealth {
  readonly module: string
  readonly state: ModuleState
  readonly error?: string
}

export interface HealthSnapshot {
  /** True when every tracked module is active. */
  readonly ok: boolean
  readonly modules: readonly ModuleHealth[]
}

export interface HealthLogger {
  info(message: string): void
  error(message: string): void
}

function stateOf(fiber: FiberLike): ModuleState {
  return (FIBER_STATE as Record<number, ModuleState>)[fiber.state] ?? 'unknown'
}

/** Tracks child fibers; published as the `starhive.health` service. */
export class StarhiveHealth {
  readonly #modules = new Map<string, FiberLike>()
  readonly #errors = new Map<string, string>()
  readonly #logger: HealthLogger

  constructor(logger: HealthLogger) {
    this.#logger = logger
  }

  track(module: string, fiber: FiberLike): void {
    this.#modules.set(module, fiber)
    void fiber.inertia?.catch((error: unknown) => this.fail(module, error))
  }

  /** Record a rejection observed outside a status transition (selftest). */
  fail(module: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.#errors.set(module, message)
  }

  /** Map a Cordis `internal/status` event back to a tracked module. */
  onStatus(fiber: unknown): void {
    for (const [module, tracked] of this.#modules) {
      if (tracked !== fiber) continue
      const state = stateOf(tracked)
      if (state === 'failed') {
        const record = (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          this.#errors.set(module, message)
          this.#logger.error(`[starhive] module ${module} FAILED: ${message}`)
        }
        // The load transition usually rejects before `await()` can observe it;
        // `inertia` carries that rejection, `await()` covers later updates.
        const inertia = (tracked as unknown as { inertia?: Promise<unknown> }).inertia
        void tracked.await().catch(record)
        void inertia?.catch(record)
      } else if (state === 'active') {
        this.#errors.delete(module)
      }
      return
    }
  }

  snapshot(): HealthSnapshot {
    const modules: ModuleHealth[] = []
    for (const [module, fiber] of this.#modules) {
      const error = this.#errors.get(module)
      modules.push(error === undefined ? { module, state: stateOf(fiber) } : { module, state: stateOf(fiber), error })
    }
    return { ok: modules.length > 0 && modules.every((item) => item.state === 'active'), modules }
  }

  /** One-line summary for the startup log. */
  summary(): string {
    const snapshot = this.snapshot()
    const notActive = snapshot.modules.filter((item) => item.state !== 'active')
    return snapshot.ok
      ? `[starhive] all ${snapshot.modules.length} modules active`
      : `[starhive] ${notActive.length}/${snapshot.modules.length} modules not active: ${notActive
          .map((item) => `${item.module}=${item.state}`)
          .join(', ')}`
  }
}
