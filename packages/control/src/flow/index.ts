/**
 * `starhive-flow` — FlowDefinition/Run/StepAttempt orchestration, persistent
 * triggers and restart catch-up (docs/21 §1.1, §3, §3.11).
 *
 * Runtime service edges are exactly the docs/21 §2 whitelist: store, tasks,
 * todo, policy. The plugin owns no transport/socket; step Tasks are landed
 * through `TaskService.submit`, and human approvals through `TodoService`.
 *
 * @module @starhive/control/flow
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { provide as POLICY_SERVICE } from '../core/policy/index.js'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { provide as TASKS_SERVICE } from '../tasks/index.js'
import { provide as TODO_SERVICE } from '../todo/index.js'
import { FlowService } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-flow'

/** flow depends on store, tasks, todo and policy (docs/21 §1.1). */
export const inject = [STORE_SERVICE, TASKS_SERVICE, TODO_SERVICE, POLICY_SERVICE]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.flow'

/**
 * Plugin config. `webUserId` is the principal used to land step Tasks; M3
 * records `origin.flowRunId` and keeps policy unchanged (flowRun credentials
 * are a later milestone). `tickIntervalMs` drives the in-process scheduler
 * (one catch-up pass per tick); 0 disables the timer.
 */
export interface Config {
  webUserId?: string
  tickIntervalMs?: number
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  webUserId: Schema.string().default('web').description('principal for flow step Tasks'),
  tickIntervalMs: Schema.number()
    .default(30_000)
    .description('scheduler tick in milliseconds; 0 disables the timer'),
})

/** Plugin entry: wire the ports, start catch-up, expose `starhive.flow`. */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-flow requires the "${STORE_SERVICE}" service`)
  }
  const tasks = ctx.get(TASKS_SERVICE)
  if (tasks === undefined) {
    throw new Error(`starhive-flow requires the "${TASKS_SERVICE}" service`)
  }
  const todo = ctx.get(TODO_SERVICE)
  if (todo === undefined) {
    throw new Error(`starhive-flow requires the "${TODO_SERVICE}" service`)
  }
  const policy = ctx.get(POLICY_SERVICE)
  if (policy === undefined) {
    throw new Error(`starhive-flow requires the "${POLICY_SERVICE}" service`)
  }

  const service = new FlowService({
    store,
    tasks,
    todo,
    policy,
    principal: { kind: 'web_user', userId: config.webUserId ?? 'web' },
  })
  service.open()

  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => service.close())

    // Startup already ran one catch-up pass in open(); this timer keeps
    // interval/cron triggers live while control is up. A failing pass is logged
    // and retried on the next tick.
    const tick = config.tickIntervalMs ?? 30_000
    if (tick > 0) {
      const timer = setInterval(() => {
        try {
          service.runScheduler()
        } catch (error) {
          ctx.logger.warn(
            `[starhive-flow] scheduler tick failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }, tick)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
      ctx.effect(() => () => clearInterval(timer))
    }
  } catch (error) {
    service.close()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.flow': FlowService
  }
}

export {
  FlowService,
  DEFAULT_FLOW_PRINCIPAL,
  DEFAULT_RUN_LIST_LIMIT,
  LATEST_AGENT_VERSION,
  renderPrompt,
} from './service.js'
export { FlowError, FLOW_ERROR_CODES, type FlowErrorCode } from './errors.js'
export {
  MAX_CATCH_UP_OCCURRENCES,
  dueOccurrences,
  matchesCron,
  nextCronOccurrence,
  nextDueAt,
  parseCron,
  type CronSchedule,
} from './cron.js'
export {
  FLOW_DEFINITIONS_TABLE,
  FLOW_MIGRATIONS,
  FLOW_REPOSITORY,
  FLOW_RUNS_TABLE,
  FLOW_STATEMENTS,
  FLOW_STEP_ATTEMPTS_TABLE,
  FLOW_TRIGGERS_TABLE,
  type FlowStatementName,
} from './repository.js'
export type {
  FlowDefinition,
  FlowPolicyPort,
  FlowRunListFilter,
  FlowScheduleReport,
  FlowServiceOptions,
  FlowSnapshot,
  FlowStepSnapshot,
  FlowTasksPort,
  FlowTodoPort,
  FlowTriggerView,
  PublishFlowDefinitionInput,
} from './types.js'
