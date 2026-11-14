/**
 * `@starhive/dsh` — the single starhive DSH plugin (docs/21 §1.4).
 *
 * One bundle, one Loader row, one Config. The eighteen control sub-modules are
 * composed here with `ctx.plugin()` in dependency order; they never become
 * Loader rows. Activation order is decided by each sub-module's `inject`, not
 * by the call order below.
 *
 * Invariants (see docs/21 §1.4):
 * - This plugin is a restart unit: an entry-level restart rebuilds every
 *   sub-module. Never call `ctx.fiber.update()` / `ctx.fiber.dispose()` from
 *   here — the Loader would write the evaluated config tree back to the
 *   profile `cordis.yml`, expanding `!!js` secrets into plaintext.
 * - Sub-module failures are invisible to the Loader; {@link StarhiveHealth}
 *   rolls them up and logs them.
 *
 * @module @starhive/dsh
 */
import type { Context } from '@deepseek-ai/cordis'
import * as Artifacts from '@starhive/control/artifacts'
import * as Agents from '@starhive/control/agents'
import * as Api from '@starhive/control/api'
import * as Devices from '@starhive/control/devices'
import * as Dshkit from '@starhive/control/core/dshkit'
import * as Flow from '@starhive/control/flow'
import * as Gateways from '@starhive/control/gateways'
import * as Mainagent from '@starhive/control/mainagent'
import * as Memory from '@starhive/control/memory'
import * as Policy from '@starhive/control/core/policy'
import * as Review from '@starhive/control/review'
import * as Scenarios from '@starhive/control/scenarios'
import * as SessionsMgmt from '@starhive/control/sessions-mgmt'
import * as Store from '@starhive/control/core/store'
import * as Tasks from '@starhive/control/tasks'
import * as Todo from '@starhive/control/todo'
import * as Transport from '@starhive/control/transport'
import * as Vaultsvc from '@starhive/control/vaultsvc'
import type Schema from '@deepseek-ai/schemastery'

import { Config, deriveModuleConfigs, MODULE_KEYS, type ModuleKey, type StarhiveConfig } from './config.js'
import { StarhiveHealth, type FiberLike } from './health.js'

export type { StarhiveConfig } from './config.js'
export { Config, deriveModuleConfigs, MODULE_KEYS, type ModuleKey } from './config.js'
export { StarhiveHealth, type HealthSnapshot, type ModuleHealth } from './health.js'

/** Loader entry id of the single starhive row. */
export const name = 'starhive'

/**
 * Type identity only. An inject dependency on the Host Connection service ties
 * activation to "a web host is mounted" the way the old per-row inject did,
 * without importing any web-app package (D-4).
 */
export const inject = ['connection']

/** Health snapshot service, read by the API bridge and diagnostics. */
export const provide = 'starhive.health'

/** Plugin object handed to `ctx.plugin()` for one sub-module. */
interface ComposedSubModule {
  readonly name: string
  readonly apply: (...args: never[]) => unknown
  readonly inject?: unknown
  readonly provide?: unknown
  readonly Config?: Schema
}

interface SubModule {
  readonly name: string
  readonly Config?: unknown
  readonly inject?: unknown
  readonly provide?: unknown
  readonly plugin?: {
    name: string
    Config?: unknown
    apply: (...args: never[]) => unknown
    inject?: unknown
    provide?: unknown
  }
  readonly apply?: (...args: never[]) => unknown
}

/**
 * Module registry: the module object (a default export `plugin` for most
 * domains; store/dshkit export their plugin members directly).
 */
const MODULES: Record<ModuleKey, SubModule> = {
  store: Store as unknown as SubModule,
  policy: Policy as unknown as SubModule,
  dshkit: Dshkit as unknown as SubModule,
  sessionsMgmt: SessionsMgmt as unknown as SubModule,
  transport: Transport as unknown as SubModule,
  artifacts: Artifacts as unknown as SubModule,
  devices: Devices as unknown as SubModule,
  gateways: Gateways as unknown as SubModule,
  tasks: Tasks as unknown as SubModule,
  agents: Agents as unknown as SubModule,
  scenarios: Scenarios as unknown as SubModule,
  todo: Todo as unknown as SubModule,
  flow: Flow as unknown as SubModule,
  review: Review as unknown as SubModule,
  memory: Memory as unknown as SubModule,
  vaultsvc: Vaultsvc as unknown as SubModule,
  mainagent: Mainagent as unknown as SubModule,
  api: Api as unknown as SubModule,
}

/** Resolve the Cordis plugin object of a sub-module (default `plugin` or the members themselves). */
function resolvePlugin(module: SubModule): {
  apply: (...args: never[]) => unknown
  inject?: unknown
  provide?: unknown
  Config?: unknown
} {
  const plugin = module.plugin as {
    apply?: (...args: never[]) => unknown
    inject?: unknown
    provide?: unknown
    Config?: unknown
  } | undefined
  if (plugin?.apply !== undefined) {
    return {
      apply: plugin.apply,
      inject: plugin.inject,
      provide: plugin.provide,
      Config: plugin.Config,
    }
  }
  if (module.apply !== undefined) {
    return { apply: module.apply, inject: module.inject, provide: module.provide, Config: module.Config }
  }
  throw new Error(`@starhive/dsh: module ${module.name} exports no apply`)
}

/**
 * Plugin entry: mount every sub-module with its derived config, wire the
 * health roll-up, then log the startup state.
 */
export function apply(ctx: Context, config: StarhiveConfig): void {
  const derived = deriveModuleConfigs(config)
  const health = new StarhiveHealth({
    info: (message) => ctx.logger.info(message),
    error: (message) => ctx.logger.error(message),
  })
  ctx.provide(provide, health)
  ctx.on('internal/status', (_fiber, _old) => {
    health.onStatus(_fiber)
  })

  for (const key of MODULE_KEYS) {
    const module = MODULES[key]
    if (module === undefined) throw new Error(`@starhive/dsh: no module registered for ${key}`)
    const resolver = resolvePlugin(module)
    const childConfig = derived[key] as unknown as Schema
    const plugin: ComposedSubModule = {
      name: module.name,
      apply: resolver.apply,
      // `inject` makes Cordis hold a sibling until its dependency service is
      // live (the fan-out order promised in the header comment); `provide`
      // keeps the service identity the domains declare.
      ...(resolver.inject === undefined ? {} : { inject: resolver.inject }),
      ...(resolver.provide === undefined ? {} : { provide: resolver.provide }),
      ...(resolver.Config === undefined ? {} : { Config: resolver.Config as Schema }),
    }
    const fiber = (ctx.plugin as (p: ComposedSubModule, config: unknown) => unknown)(plugin, childConfig)
    health.track(key, fiber as unknown as FiberLike)
  }

  // Log after all sub-modules settle: those blocked on a missing dependency
  // stay PENDING and are reported instead of failing the entry.
  void Promise.resolve()
    .then(() => setTimeout(() => ctx.logger.info(health.summary()), 0))
    .catch((error: unknown) => ctx.logger.error(`[starhive] health summary failed: ${String(error)}`))
}
