/**
 * `starhive-todo` — M1 Todo proposal persistence (docs/21 §1.1, §3).
 *
 * M1 exposes only `propose`/`list`; the decision state machine is M2 scope.
 *
 * @module @starhive/control/todo
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { TodoService } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-todo'

/** todo is a consumer of the single-writer store. */
export const inject = [STORE_SERVICE]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.todo'

/** M1 has no plugin-level knobs. */
export interface Config {}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({})

/** Plugin entry: register the todo repository and expose the service. */
export function apply(ctx: Context, _config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-todo requires the "${STORE_SERVICE}" service`)
  }
  ctx.provide(provide, new TodoService({ store }))
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.todo': TodoService
  }
}

export { TodoService, type ProposeTodoInput, type ProposeTodoResult, type TodoServiceOptions } from './service.js'
export {
  TODO_MIGRATIONS,
  TODO_REPOSITORY,
  TODO_STATEMENTS,
  TODO_TABLE,
  type TodoStatementName,
} from './repository.js'
