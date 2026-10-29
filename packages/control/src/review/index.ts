/**
 * `starhive-review` — review configuration/result plugin (docs/21 §1.1, §3,
 * §4.6; INV-4).
 *
 * Runtime edges are exactly `flow` + `todo` + the single-writer store. The
 * plugin owns no scheduler: periodic execution is a flow trigger, and the Todo
 * dedupe key is `review:<target>:<window>`.
 *
 * @module @starhive/control/review
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { provide as FLOW_SERVICE } from '../flow/index.js'
import { provide as TODO_SERVICE } from '../todo/index.js'
import { ReviewService } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-review'

/** review depends on store (config/results), flow (runs) and todo (output). */
export const inject = [STORE_SERVICE, FLOW_SERVICE, TODO_SERVICE]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.review'

/**
 * Plugin config. `tickIntervalMs` scans finished review Runs and ingests
 * results; 0 (default) disables the timer so tests and manual API calls stay
 * deterministic. The result output reader is wired by a later transcript
 * adapter; without it, unread runs conservatively become `不可评估` (P10).
 */
export interface Config {
  tickIntervalMs?: number
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  tickIntervalMs: Schema.number()
    .default(0)
    .description('review result scan interval in milliseconds; 0 disables the timer'),
})

/** Plugin entry: expose `starhive.review`. */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-review requires the "${STORE_SERVICE}" service`)
  }
  const flow = ctx.get(FLOW_SERVICE)
  if (flow === undefined) {
    throw new Error(`starhive-review requires the "${FLOW_SERVICE}" service`)
  }
  const todo = ctx.get(TODO_SERVICE)
  if (todo === undefined) {
    throw new Error(`starhive-review requires the "${TODO_SERVICE}" service`)
  }

  const service = new ReviewService({ store, flow, todo })
  ctx.provide(provide, service)
  const tick = config.tickIntervalMs ?? 0
  if (tick > 0) {
    const timer = setInterval(() => {
      void service.processPending().catch((error: unknown) => {
        ctx.logger.warn(
          `[starhive-review] result scan failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      })
    }, tick)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    ctx.effect(() => () => clearInterval(timer))
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.review': ReviewService
  }
}

export {
  ReviewService,
  DEFAULT_PENDING_RUN_LIMIT,
  DEFAULT_REVIEW_RESULT_LIMIT,
  buildReviewPrompt,
  buildReviewStep,
  defaultReviewName,
  parseReviewOutput,
  reviewWindowKey,
  targetFromKey,
} from './service.js'
export { ReviewError, REVIEW_ERROR_CODES, type ReviewErrorCode } from './errors.js'
export {
  REVIEW_CONFIGS_TABLE,
  REVIEW_MIGRATIONS,
  REVIEW_REPOSITORY,
  REVIEW_RESULTS_TABLE,
  REVIEW_STATEMENTS,
  type ReviewStatementName,
} from './repository.js'
export type {
  ReviewConfigRecord,
  ReviewConfigureInput,
  ReviewConfigureResult,
  ReviewFlowPort,
  ReviewListEntry,
  ReviewOutputPort,
  ReviewProcessResult,
  ReviewResultFilter,
  ReviewResultRecord,
  ReviewServiceOptions,
  ReviewTodoPort,
} from './types.js'
