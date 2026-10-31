/**
 * Operation executor seam (gateway-plan §7.3, WP06 skeleton / WP08 executors).
 *
 * WP06 reduces and persists a command. WP08 registers the real `upgrade` /
 * `rollback` executors here; `rotate-identity` and `uninstall` remain inert
 * placeholders until WP09/WP10. The placeholders never claim success, never
 * touch the filesystem, and leave the mutation lock held so a second command
 * cannot be admitted while an operation is unsettled.
 *
 * An executor receives only a narrow, public command view plus a `commit`/
 * `emitEvent` pair. It never parses transport frames and never writes the
 * supervisor inbox.
 *
 * @module @starhive/node/supervisor/operations
 */
import {
  MAINTENANCE_OPERATION_KINDS,
  type CleanupState,
  type GatewayErrorCode,
  type MaintenanceCommandPayload,
  type MaintenanceOperationKind,
  type MaintenanceReconcilePayload,
  type OtaOperationState,
} from '@starhive/contracts'
import type { SupervisorIntent, SupervisorStore } from './state-store.js'

/** Public, replayable command fields an executor is allowed to see. */
export type OperationCommand = Pick<
  MaintenanceCommandPayload,
  | 'operationId'
  | 'requestHash'
  | 'kind'
  | 'expectedCurrentDigest'
  | 'targetDigest'
  | 'manifestDigest'
  | 'expectedStateVersion'
  | 'identityGeneration'
  | 'rotationPolicy'
> & {
  readonly deadline?: string
  readonly force?: boolean
  readonly purge?: boolean
}

/** Event an executor may raise; the sink fills in operation/identity fields. */
export interface OperationEvent {
  readonly phase: OtaOperationState
  readonly phaseSeq: number
  readonly detail?: string
  readonly errorCode?: GatewayErrorCode
  /** Overrides the intake snapshot after the active release changed. */
  readonly currentDigest?: string | null
  readonly stateVersion?: number
  readonly identityGeneration?: number
}

export interface OperationResult {
  readonly status:
    | 'succeeded'
    | 'failed'
    | 'uncertain'
    | 'recovery_required'
    | 'rolled_back'
    | 'rollback_failed'
  readonly phase: OtaOperationState
  readonly detail?: string
  readonly errorCode?: GatewayErrorCode
  /** Facts captured after the local transition (identity rotation). */
  readonly identityGeneration?: number
  readonly currentDigest?: string | null
  readonly stateVersion?: number
  /** Capsule/detached senders set the observed monotonic sequence. */
  readonly phaseSeq?: number
  /**
   * Uninstall only (§7.6). `pending` means the planned receipt is written but
   * capsule self-deletion is not proven; non-uninstall results stay unverified.
   */
  readonly cleanupState?: CleanupState
}

/** Context handed to one executor (WP08+). */
export interface OperationExecutionContext {
  readonly store: SupervisorStore
  readonly intent: SupervisorIntent
  /** Emit one durable `maintenance.event`; the sink owns the envelope. */
  emitEvent(event: OperationEvent): void
  /** Emit the terminal (or blocked) durable result; the sink owns the envelope. */
  emitResult(result: OperationResult): void
  /**
   * Persist the intent state + journal. `durable` additionally checkpoints the
   * SQLite WAL, which makes an activation journal survive a power cut — never
   * use it for high-frequency progress.
   */
  commit(
    state: string,
    phaseSeq: number,
    journal: Readonly<Record<string, unknown>>,
    options?: { readonly durable?: boolean },
  ): void
}

/** Reconciliation context (control facts on reconnect). */
export interface OperationReconcileContext {
  readonly store: SupervisorStore
  readonly payload: MaintenanceReconcilePayload
  readonly intents: readonly SupervisorIntent[]
  emitEvent(event: OperationEvent, intent: SupervisorIntent): void
  commit(
    intent: SupervisorIntent,
    state: string,
    phaseSeq: number,
    journal: Readonly<Record<string, unknown>>,
    options?: { readonly durable?: boolean },
  ): void
}

/** One operation kind's reducer/executor. */
export interface OperationExecutor {
  readonly kind: MaintenanceOperationKind
  execute(
    command: OperationCommand,
    context: OperationExecutionContext,
  ): Promise<void> | void
  /** Crash/restart recovery from the persisted intent (no new command needed). */
  resume?(
    intent: SupervisorIntent,
    context: OperationExecutionContext,
  ): Promise<void> | void
  /** Apply control's reconnect view without blind replay. */
  reconcile?(context: OperationReconcileContext): Promise<void> | void
}

/** Inert executor used until the owning work package registers a real one. */
export function createPlaceholderExecutor(
  kind: MaintenanceOperationKind,
): OperationExecutor {
  return {
    kind,
    execute(): void {
      // Inert by design: no phase advance, no side effect, lock stays held so
      // the owning work package can register the real executor.
      void ownerOf(kind)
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

  executor(kind: MaintenanceOperationKind): OperationExecutor | undefined {
    return this.#executors.get(kind)
  }

  async dispatch(
    command: OperationCommand,
    context: OperationExecutionContext,
  ): Promise<{ readonly executed: boolean; readonly owner?: string }> {
    const executor = this.#executors.get(command.kind)
    if (executor === undefined) return { executed: false }
    await executor.execute(command, context)
    return { executed: true }
  }

  async resume(
    intent: SupervisorIntent,
    context: OperationExecutionContext,
  ): Promise<boolean> {
    const executor = this.#executors.get(intent.kind)
    if (executor?.resume === undefined) return false
    await executor.resume(intent, context)
    return true
  }

  async reconcile(context: OperationReconcileContext): Promise<void> {
    for (const executor of new Set(this.#executors.values())) {
      await executor.reconcile?.(context)
    }
  }
}

/** Placeholder registry installed by WP06 (all known kinds present, inert). */
export function createPlaceholderOperationRegistry(): OperationRegistry {
  return new OperationRegistry(
    MAINTENANCE_OPERATION_KINDS.map(createPlaceholderExecutor),
  )
}
