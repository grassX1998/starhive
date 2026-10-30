/**
 * `starhive-scenarios` — Scenario / Project / Resource organisation plugin
 * (docs/21 §1.1, §3).
 *
 * It injects only the single-writer store: scenarios own no authorization
 * semantics (INV-5), so there is no policy edge. The four 需求#3 scenarios and
 * v3's "starhive 开发" scene are seeded through Config as an idempotent upsert.
 *
 * @module @starhive/control/scenarios
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import {
  DEFAULT_SCENARIO_SEEDS,
  ScenarioService,
  type UpsertScenarioInput,
} from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-scenarios'

/** scenarios is a consumer of the single-writer store only. */
export const inject = [STORE_SERVICE]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.scenarios'

/** Plugin config: declarative idempotent Scenario seeds. */
export interface Config {
  /** Scenario seed rows; omit to seed the four 需求#3 scenarios + v3 scene. */
  scenarios?: UpsertScenarioInput[]
}

/** Schemastery validator; row-level shapes are validated by the contracts DTO. */
export const Config: Schema<Config> = Schema.object({
  scenarios: Schema.array(Schema.any())
    .default(DEFAULT_SCENARIO_SEEDS as UpsertScenarioInput[])
    .description('Scenario seed rows (idempotent by scn_ id)'),
})

/** Plugin entry: register the repository, seed scenarios, expose the service. */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-scenarios requires the "${STORE_SERVICE}" service`)
  }
  const service = new ScenarioService({ store })
  service.seed(config.scenarios ?? DEFAULT_SCENARIO_SEEDS)
  ctx.provide(provide, service)
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.scenarios': ScenarioService
  }
}

export { ScenarioService, DEFAULT_SCENARIO_SEEDS } from './service.js'
export { ScenarioError, SCENARIO_ERROR_CODES, type ScenarioErrorCode } from './errors.js'
export {
  SCENARIOS_MIGRATIONS,
  SCENARIOS_REPOSITORY,
  SCENARIOS_STATEMENTS,
  SCENARIOS_TABLE,
  PROJECTS_TABLE,
  SCENARIO_RESOURCES_TABLE,
  type ScenariosStatementName,
} from './repository.js'
export type {
  ProjectListFilter,
  RegisterResourceInput,
  RegisterResourceResult,
  ScenarioResourceRecord,
  ScenarioServiceOptions,
  UpsertProjectInput,
  UpsertProjectResult,
  UpsertScenarioInput,
  UpsertScenarioResult,
} from './service.js'
