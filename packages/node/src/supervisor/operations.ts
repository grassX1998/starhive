/**
 * Operation executor seam (gateway-plan §7.3, WP06 skeleton).
 *
 * WP06 reduces and persists a command; it does **not** implement upgrade,
 * rollback, identity rotation or uninstall. Those executors land in WP08–WP10
 * and plug in here. The placeholders are intentionally inert: they never claim
 * success, never touch the filesystem, and leave the mutation lock held so a
 * second command cannot be admitted while an operation is unsettled.
 *
 * @module @starhive/node/supervisor/operations
 */
import type {
  MaintenanceCommandPayload,
  MaintenanceEventPayload,
  MaintenanceOperationKind,
} from '@starhive/contracts'
import type { SupervisorIntent, SupervisorStore } from './state-store.js'

/** Context handed to one executor (WP08+). */
export interface OperationExecutionContext {
  readonly store: SupervisorStore
  readonly intent: SupervisorIntent
  /** Emit one durable `maintenance.event`; the sink owns the envelope. */
  emitEvent(event: {
    readonly phase: string
    readonly phaseSeq: number
    readonly detail?: string
    readonly errorCode?: MaintenanceEventPayload['errorCode']
  }): void
}

/** One operation kind's reducer/executor. */
export interface OperationExecutor {
  readonly kind: MaintenanceOperationKind
  execute(
    command: MaintenanceCommandPayload,
    context: OperationExecutionContext,
  ): Promise<void> | void
}

/** Inert executor used until the owning work package registers a real one. */
export function createPlaceholderExecutor(
  kind: MaintenanceOperationKind,
): OperationExecutor {
  return {
    kind,
    execute(command, context): void {
      context.store.recordIntentPhase(command.operationId, 'accepted', 0, {
        executor: 'not_implemented',
        executorOwnerWorkPackage: ownerOf(kind),
      })
    },
  }
}

function ownerOf(kind: MaintenanceOperationKind): string {
  switch (kind) {
    case 'rotate-identity':
      return 'WP10'
    case 'uninstall':
      return 'WP10'
    default:
      return 'WP08/09'
  }
}

/** Dispatch table; replacing a kind is the only WP08+ integration point. */
export class OperationRegistry {
  readonly #executors = new Map<MaintenanceOperationKind, OperationExecutor>()

  constructor(executors: readonly OperationExecutor[] = []) {
    for (const executor of executors) this.register(executor)
  }

  register(executor: OperationExecutor): void {
    this.#executors.set(executor.kind, executor)
  }

  has(kind: MaintenanceOperationKind): boolean {
    return this.#executors.has(kind)
  }

  async dispatch(
    command: MaintenanceCommandPayload,
    context: OperationExecutionContext,
  ): Promise<{ readonly executed: boolean; readonly owner?: string }> {
    const executor = this.#executors.get(command.kind)
    if (executor === undefined) return { executed: false }
    await executor.execute(command, context)
    return { executed: true }
  }
}

/** Placeholder registry installed by WP06 (all four kinds present, inert). */
export function createPlaceholderOperationRegistry(): OperationRegistry {
  return new OperationRegistry(
    (['upgrade', 'rollback', 'rotate-identity', 'uninstall'] as const).map(
      createPlaceholderExecutor,
    ),
  )
}
