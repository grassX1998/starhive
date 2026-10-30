/**
 * `starhive-node-exec` — node runtime Task executor plugin (docs/21 §1.2).
 *
 * Injects node-core only: all control→node traffic is already validated and
 * inbox-persisted there, and every receipt goes back through `nodeCore.send()`
 * (outbox durability + reconnect replay). The DSH host is read structurally from
 * the same Cordis context, so this plugin does not import any `@deepseek-ai/dsh-*`
 * package or `@starhive/control` (D-2).
 *
 * @module @starhive/node/exec
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { NodeCore } from '../core/client.js'
import { createDshDriver, type DshHostLike } from './dsh-adapter.js'
import { NodeExecService } from './executor.js'
import type { ExecLogger } from './types.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-node-exec'

/** node-exec only depends on the node-core service. */
export const inject = ['nodeCore']

/** Service exposed to sibling node plugins. */
export const provide = 'nodeExec'

/** Plugin config surface (Schemastery-validated). */
export interface Config {
  home?: string
  databasePath?: string
  workRoot?: string
  promptTimeoutMs?: number
  cancelTimeoutMs?: number
  killTimeoutMs?: number
  confirmTimeoutMs?: number
  eventPageSize?: number
}

export const Config: Schema<Config> = Schema.object({
  home: Schema.string(),
  databasePath: Schema.string(),
  workRoot: Schema.string(),
  promptTimeoutMs: Schema.number(),
  cancelTimeoutMs: Schema.number(),
  killTimeoutMs: Schema.number(),
  confirmTimeoutMs: Schema.number(),
  eventPageSize: Schema.number(),
})

function cordisLogger(ctx: Context): ExecLogger {
  return {
    info: (message, meta) => ctx.logger.info(message, meta),
    warn: (message, meta) => ctx.logger.warn(message, meta),
    error: (message, meta) => ctx.logger.error(message, meta),
  }
}

/**
 * Plugin entry: build the DSH driver from the host context, expose the executor,
 * and register dispatch/cancel handlers plus startup recovery.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const core = ctx.get('nodeCore') as NodeCore | undefined
  if (core === undefined) {
    throw new Error('starhive-node-exec requires the "nodeCore" service')
  }

  const driver = createDshDriver(ctx as unknown as DshHostLike, {
    ...(config.promptTimeoutMs === undefined ? {} : { promptTimeoutMs: config.promptTimeoutMs }),
    ...(config.cancelTimeoutMs === undefined ? {} : { cancelTimeoutMs: config.cancelTimeoutMs }),
  })
  const service = new NodeExecService({
    core,
    driver,
    ...(config.home === undefined ? {} : { home: config.home }),
    ...(config.databasePath === undefined ? {} : { databasePath: config.databasePath }),
    ...(config.workRoot === undefined ? {} : { workRoot: config.workRoot }),
    ...(config.killTimeoutMs === undefined ? {} : { killTimeoutMs: config.killTimeoutMs }),
    ...(config.confirmTimeoutMs === undefined ? {} : { confirmTimeoutMs: config.confirmTimeoutMs }),
    ...(config.eventPageSize === undefined ? {} : { eventPageSize: config.eventPageSize }),
    logger: cordisLogger(ctx),
  })
  service.start()

  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => service.close())
  } catch (error) {
    void service.close()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests (named exports remain the loader surface). */
export const plugin = { name, inject, provide, Config, apply }

export { CommandRunner } from './command-runner.js'
export type { CommandExit, CommandRunnerOptions, CommandSpec } from './command-runner.js'
export { createDshDriver, DshDriverImpl } from './dsh-adapter.js'
export type {
  DshAdapterOptions,
  DshCancelObservation,
  DshCreateSessionOptions,
  DshDriver,
  DshEvent,
  DshHostLike,
  DshPromptOptions,
  DshPromptOutcome,
  DshResumeSessionOptions,
  DshSessionHandle,
  DshTranscriptPage,
  DshTurnEndReason,
} from './dsh-adapter.js'
export { ExecError, normalizeExecError } from './errors.js'
export type { ExecErrorCode } from './errors.js'
export { decodeEventCursor, encodeEventCursor, extractExecInput, NodeExecService } from './executor.js'
export { attachSecureExec, type SecureExecClient } from './secure.js'
export {
  ExecStore,
  receiptMessageId,
  type ClaimFailure,
  type ClaimResult,
  type ExecStoreOptions,
  type LeaseRow,
  type LeaseStatus,
  type ReceiptRow,
  type RevokeResult,
  type StoredReceiptKind,
  type StreamCursorRow,
} from './lease-store.js'
export type {
  CancelRequest,
  DispatchRequest,
  ExecAttemptId,
  ExecCore,
  ExecInput,
  ExecLogger,
  ExecMode,
  ExecReceiptEvidence,
  ExecResultSummary,
  ExecTaskId,
  NodeExecOptions,
} from './types.js'
