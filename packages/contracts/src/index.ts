/**
 * @starhive/contracts — 域1 contract surface.
 *
 * `docs/12-插件拆分.md` §1.1: pure types + protocol, zero runtime business deps.
 * This package is also the **minimal DSH-loadable Cordis plugin** used by
 * stage-0 verification RV-1 (`docs/14-roadmap.md` §1): it only proves that a
 * profile can mount a starhive package and see `apply()` run.
 *
 * Cordis plugin contract (verified against DSH 0.2.2-alpha.2 installed
 * packages, e.g. `@deepseek-ai/dsh-time-context`): named exports
 * `name` / `inject` / `Config` / `apply`, ESM, `@deepseek-ai/cordis` and
 * `@deepseek-ai/schemastery` as peer/runtime deps.
 *
 * @module @starhive/contracts
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-contracts'

/** No services are injected yet: RV-1 only proves activation. */
export const inject: string[] = []

/** RV-1 config surface is intentionally empty (Schemastery-validated). */
export interface Config {}

/** Schemastery validator for {@link Config}; an empty object is the whole surface. */
export const Config: Schema<Config> = Schema.object({})

/**
 * Plugin entry. Logs one line so RV-1 can assert activation from the host log.
 *
 * @param ctx - Cordis context owned by this plugin's fiber.
 * @param _config - validated plugin config (empty at RV-1).
 */
export function apply(ctx: Context, _config: Config): void {
  const line = '[starhive-contracts] apply() called — stage-0 RV-1 minimal plugin active'
  // Cordis' default logger exporter only buffers (see @deepseek-ai/cordis
  // LoggerService: the built-in exporter pushes to an in-memory buffer), so a
  // structured info line alone is invisible in the host stdout. Emit the same
  // line to stdout so RV-1 can assert activation from the nohup log.
  ctx.logger.info(line)
  console.log(line)
}

// M0/M1 contract surface: IDs, identifier hierarchy, Task state machine and
// DTOs, receipt evidence, stream projection, entity DTOs, cross-process
// envelopes. The plugin export above stays untouched.
export * from './ids.js'
export * from './identity.js'
export * from './task.js'
export * from './receipt.js'
export * from './event.js'
export * from './conversation.js'
export * from './device.js'
export * from './deviceV2.js'
export * from './deviceSsh.js'
export * from './agentDefinition.js'
export * from './scenario.js'
export * from './flow.js'
export * from './todo.js'
export * from './tty.js'
export * from './ttyV2.js'
export * from './vault.js'
export * from './envelope.js'
export * from './envelopeV2.js'
export * from './durable.js'
// Gateway architecture: instance identity, relay config, enrollment, OTA and
// the `/maintenance` channel. Pure schemas only (no IO).
export * from './gatewayErrors.js'
export * from './gatewayV2.js'
export * from './enrollmentV2.js'
export * from './operationsV2.js'
export * from './maintenanceV2.js'
export * from './identityV2.js'
// M4: review configuration/result and memory fact/index/candidate contracts.
export * from './review.js'
export * from './memory.js'
