/**
 * `starhive-node-tty` — tmux control-mode bridge (docs/21 §1.2, §4.4).
 *
 * Injects node-core (envelope transport) and node-agentd (lifecycle owner). It
 * registers handlers for `tty.attach` / `tty.input` / `tty.control` and emits
 * `tty.stream` envelopes. Permissions belong to control policy; lifecycle
 * decisions belong to node-agentd. This plugin only executes whitelisted,
 * structured operations.
 *
 * @module @starhive/node/tty
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { NodeAgentdService } from '../agentd/service.js'
import type { NodeCore } from '../core/client.js'
import { NodeTtyService, type TtyLogger } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-node-tty'

/** Transport + lifecycle only; node-tty makes no scheduling/permission decision. */
export const inject = ['nodeCore', 'nodeAgentd']

/** Service exposed to sibling node plugins (diagnostics / future admin views). */
export const provide = 'nodeTty'

/** Plugin config surface (Schemastery-validated). */
export interface Config {
  socket?: string
  socketId?: string
  snapshotHistory?: number
  maxQueuedFrames?: number
  commandTimeoutMs?: number
}

export const Config: Schema<Config> = Schema.object({
  socket: Schema.string(),
  socketId: Schema.string(),
  snapshotHistory: Schema.number().min(0),
  maxQueuedFrames: Schema.number().min(1),
  commandTimeoutMs: Schema.number().min(1),
})

function cordisLogger(ctx: Context): TtyLogger {
  return {
    info: (message, meta) => ctx.logger.info(message, meta),
    warn: (message, meta) => ctx.logger.warn(message, meta),
    error: (message, meta) => ctx.logger.error(message, meta),
  }
}

/**
 * Plugin entry: register the three inbound tty envelope handlers and expose the
 * bridge. Attach/input/control failures throw, so node-core marks the inbox row
 * failed and reports a structured rejection to control.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const core = ctx.get('nodeCore') as NodeCore | undefined
  if (core === undefined) {
    throw new Error('starhive-node-tty requires the "nodeCore" service')
  }
  const agentd = ctx.get('nodeAgentd') as NodeAgentdService | undefined
  if (agentd === undefined) {
    throw new Error('starhive-node-tty requires the "nodeAgentd" service')
  }

  const service = new NodeTtyService({
    core,
    agentd,
    ...(config.socket === undefined ? {} : { socket: config.socket }),
    ...(config.socketId === undefined ? {} : { socketId: config.socketId }),
    ...(config.snapshotHistory === undefined
      ? {}
      : { snapshotHistory: config.snapshotHistory }),
    ...(config.maxQueuedFrames === undefined
      ? {}
      : { maxQueuedFrames: config.maxQueuedFrames }),
    ...(config.commandTimeoutMs === undefined
      ? {}
      : { commandTimeoutMs: config.commandTimeoutMs }),
    logger: cordisLogger(ctx),
  })

  const disposers = [
    core.on('tty.attach', (envelope) => service.handleAttach(envelope.payload)),
    core.on('tty.input', (envelope) => service.handleInput(envelope.payload)),
    core.on('tty.control', (envelope) => service.handleControl(envelope.payload)),
  ]

  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => {
      for (const dispose of disposers) dispose()
      service.close()
    })
  } catch (error) {
    for (const dispose of disposers) dispose()
    service.close()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests (named exports remain the loader surface). */
export const plugin = { name, inject, provide, Config, apply }

export { TmuxControl } from './control.js'
export type {
  TmuxControlHandlers,
  TmuxControlHandle,
  TmuxControlOptions,
} from './control.js'
export { TtyFrameQueue } from './frame-queue.js'
export type { FrameGap, FrameQueueDrain } from './frame-queue.js'
export {
  quoteTmuxArgument,
  TmuxControlParser,
  unescapeTmuxOutput,
} from './parser.js'
export type {
  TmuxCommandBlock,
  TmuxControlHandlers as TmuxParserHandlers,
  TmuxControlParserOptions,
  TmuxNotification,
  TmuxOutput,
  TmuxParserCounts,
} from './parser.js'
export {
  CoreTtyFrameSink,
  NodeTtyService,
  assertSessionId,
} from './service.js'
export type {
  ControlFactory,
  ControlFactoryOptions,
  NodeTtyOptions,
  TtyCore,
  TtyFrameSink,
  TtyLifecycleOwner,
  TtyLogger,
} from './service.js'
export { attachSecureTty, SecureTtyFrameSink } from './secure.js'
export type { SecureTtyClient } from './secure.js'
export { TtyError, TmuxCliTty } from './tmux-cli.js'
export type { TmuxCliTtyOptions, TtyPaneLocation, TtyTmuxCli } from './tmux-cli.js'
