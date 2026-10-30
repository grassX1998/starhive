/**
 * `starhive-todo` — Todo state machine, subject grouping and explicit dispatch
 * (docs/21 §1.1, §3; INV-2).
 *
 * M1 exposed `propose`/`list`; M2 adds `decide`/`dispatchTodo`/subject filters.
 * The domain never terminates a Task: dismissing a Todo only writes the Todo
 * row (cancelling execution belongs to `starhive-tasks`).
 *
 * @module @starhive/control/todo
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { TodoService } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-todo'

/** todo is a consumer of the single-writer store and the tasks acceptance port. */
export const inject = [STORE_SERVICE, 'starhive.tasks']

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.todo'

/** M1/M2 have no plugin-level knobs. */
export interface Config {}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({})

/** Plugin entry: register the todo repository and expose the service. */
export function apply(ctx: Context, _config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-todo requires the "${STORE_SERVICE}" service`)
  }
  const tasks = ctx.get('starhive.tasks')
  if (tasks === undefined) {
    throw new Error('starhive-todo requires the "starhive.tasks" service')
  }
  const service = new TodoService({ store, tasks })
  // v3: idempotent 20-row roadmap seed (DESIGN.md §4.2); scenario seed runs
  // before this plugin in the profile so `scn_starhive_dev` already exists.
  const seeded = service.seedRoadmap()
  ctx.logger.info(
    `[starhive-todo] roadmap seed: ${seeded.created} created, ${seeded.existing} existing`,
  )
  ctx.provide(provide, service)
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.todo': TodoService
  }
}

export {
  TodoService,
  principalLabel,
  type DispatchTodoInput,
  type ProposeTodoInput,
  type ProposeTodoResult,
  type TodoDispatchResult,
  type TodoDecisionListener,
  type TodoListFilter,
  type TodoSeedResult,
  type TodoServiceOptions,
  type TodoTaskDispatcher,
} from './service.js'
export {
  ROADMAP_SEEDS,
  ROADMAP_SEED_COUNT,
  type RoadmapSeedInput,
} from './seed.js'
export { TodoError, TODO_ERROR_CODES, type TodoErrorCode } from './errors.js'
export {
  TODO_MIGRATIONS,
  TODO_REPOSITORY,
  TODO_STATEMENTS,
  TODO_TABLE,
  type TodoStatementName,
} from './repository.js'
