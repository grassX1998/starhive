/**
 * `starhive-tasks` — control's unified acceptance + Task state machine plugin
 * (docs/21 §1.1, §4.2, §4.3, §5).
 *
 * The plugin injects the single-writer store, core-policy and transport. It
 * exposes `TaskService` as `starhive.tasks`, subscribes to inbound
 * `task.receipt` envelopes (the transport already persisted them inbox-first)
 * and to transport delivery observations (`onDelivered`), and forwards
 * dispatch/cancel envelopes through transport's public outbox contract.
 *
 * @module @starhive/control/tasks
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { provide as POLICY_SERVICE } from '../core/policy/index.js'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { provide as TRANSPORT_SERVICE } from '../transport/index.js'
import { TaskService } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-tasks'

/** tasks depends on the store, policy (authorize) and transport (delivery). */
export const inject = [STORE_SERVICE, POLICY_SERVICE, TRANSPORT_SERVICE]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.tasks'

/** M1 has no plugin-level knobs; deadlines arrive on each submission. */
export interface Config {}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({})

/**
 * Plugin entry: expose `TaskService` and bridge inbound receipts into it.
 *
 * The receipt handler is deliberately thin: transport has already persisted
 * the envelope and sent its ack, so this only applies evidence (or audits a
 * late/stale one). The task domain never opens a socket itself.
 */
export function apply(ctx: Context, _config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-tasks requires the "${STORE_SERVICE}" service`)
  }
  const policy = ctx.get(POLICY_SERVICE)
  if (policy === undefined) {
    throw new Error(`starhive-tasks requires the "${POLICY_SERVICE}" service`)
  }
  const transport = ctx.get(TRANSPORT_SERVICE)
  if (transport === undefined) {
    throw new Error(`starhive-tasks requires the "${TRANSPORT_SERVICE}" service`)
  }

  const service = new TaskService({
    store,
    policy,
    transport,
  })
  service.start()
  const unsubscribe = transport.onInbound('task.receipt', (envelope) => {
    service.receiveReceipt(envelope.payload)
  })

  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => {
      unsubscribe()
      service.stop()
    })
  } catch (error) {
    unsubscribe()
    service.stop()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.tasks': TaskService
  }
}

export { TaskService, DEFAULT_LIST_LIMIT, defaultTargetResolver, type TaskServiceOptions } from './service.js'
export { TaskError, TASK_ERROR_CODES, type TaskErrorCode } from './errors.js'
export {
  TASKS_MIGRATIONS,
  TASKS_REPOSITORY,
  TASKS_STATEMENTS,
  TASKS_TABLE,
  TASK_ATTEMPTS_TABLE,
  type TasksStatementName,
} from './repository.js'
export {
  TASK_ENTRIES,
  TASK_ATTEMPT_STATES,
  type CancelResult,
  type ExecutionSnapshot,
  type ReceiptEnvelope,
  type ReceiptInput,
  type ReceiptOutcome,
  type ReceiptResult,
  type ResolvedTarget,
  type ResolveTo,
  type SubmitInput,
  type SubmitResult,
  type TargetResolutionRequest,
  type TargetResolver,
  type TaskAttemptState,
  type TaskAttemptView,
  type TaskEntry,
  type TaskListFilter,
  type TaskOrigin,
  type TaskPolicy,
  type TaskPolicyEntry,
  type TaskTerminalListener,
  type TaskTerminalSource,
  type TaskTransport,
  type TaskView,
} from './types.js'
