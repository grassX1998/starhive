/**
 * `starhive-node-agentd` — tty agent/session lifecycle owner (docs/21 §1.2).
 *
 * Injects node-core (device id, DB location) and exposes `nodeAgentd` to
 * node-tty. It does not bridge terminal bytes and never sends tty frames.
 *
 * Startup does one desired↔observed scan so an existing binding is claimed and
 * a missing session is reported (not silently recreated). TUI restart is a
 * separate policy (`manual | restart`, default `manual`).
 *
 * @module @starhive/node/agentd
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { NodeCore } from '../core/client.js'
import { NodeAgentdService } from './service.js'
import type {
  AgentInstanceDeclaration,
  AgentdLogger,
  AgentdRestartPolicy,
} from './types.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-node-agentd'

/** Lifecycle ownership builds on node-core's identity/storage surface. */
export const inject = ['nodeCore']

/** Service exposed to sibling node plugins (node-tty). */
export const provide = 'nodeAgentd'

/** Plugin config surface (Schemastery-validated). */
export interface Config {
  home?: string
  databasePath?: string
  socket?: string
  sessionPrefix?: string
  restartPolicy?: AgentdRestartPolicy
  instances?: AgentInstanceDeclaration[]
  resources?: Record<string, unknown>[]
}

const instanceSchema = Schema.object({
  instanceId: Schema.string().required(),
  agentDefinitionId: Schema.string().required(),
  definitionRevision: Schema.string().required(),
  sessionName: Schema.string().required(),
  command: Schema.string(),
})

export const Config: Schema<Config> = Schema.object({
  home: Schema.string(),
  databasePath: Schema.string(),
  socket: Schema.string(),
  sessionPrefix: Schema.string(),
  restartPolicy: Schema.union(['manual', 'restart'] as const),
  instances: Schema.array(instanceSchema).default([]),
  resources: Schema.array(Schema.any()).default([]),
})

function cordisLogger(ctx: Context): AgentdLogger {
  return {
    info: (message, meta) => ctx.logger.info(message, meta),
    warn: (message, meta) => ctx.logger.warn(message, meta),
    error: (message, meta) => ctx.logger.error(message, meta),
  }
}

/**
 * Plugin entry: build the service, run the startup reconciliation scan, expose
 * `nodeAgentd`, and close the binding store on unload.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const core = ctx.get('nodeCore') as NodeCore | undefined
  if (core === undefined) {
    throw new Error('starhive-node-agentd requires the "nodeCore" service')
  }

  const service = new NodeAgentdService({
    core,
    ...(config.home === undefined ? {} : { home: config.home }),
    ...(config.databasePath === undefined ? {} : { databasePath: config.databasePath }),
    ...(config.socket === undefined ? {} : { socket: config.socket }),
    ...(config.sessionPrefix === undefined ? {} : { sessionPrefix: config.sessionPrefix }),
    ...(config.restartPolicy === undefined ? {} : { restartPolicy: config.restartPolicy }),
    ...(config.instances === undefined ? {} : { instances: config.instances }),
    ...(config.resources === undefined ? {} : { resources: config.resources }),
    logger: cordisLogger(ctx),
  })

  try {
    const report = service.reconcile()
    ctx.logger.info('[starhive-node-agentd] startup reconciliation', {
      claimed: report.claimed.length,
      lost: report.lost.length,
      restarted: report.restarted.length,
      missing: report.missing.length,
      isolated: report.isolated.length,
      restartPolicy: service.restartPolicy,
    })
    ctx.provide(provide, service)
    ctx.effect(() => () => service.close())
  } catch (error) {
    service.close()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests (named exports remain the loader surface). */
export const plugin = { name, inject, provide, Config, apply }

export { AgentdError, TmuxCli } from './tmux.js'
export type { TmuxCliOptions } from './tmux.js'
export { NodeAgentdService } from './service.js'
export { AgentdStore, MIGRATIONS } from './store.js'
export { ManagedLifecycle, bindingAgentKind } from './lifecycle.js'
export type { LifecycleHooks, ManagedAgentdPort, ManagedLifecycleOptions } from './lifecycle.js'
export { AgentSessionIdRegistry } from './session-ids.js'
export type { AgentSessionTarget, ResolvedAgentSessionTarget } from './session-ids.js'
export { WorkspaceService } from './workspace.js'
export type { QueryContext, WorkspaceServiceOptions, WorkspaceToolchainOptions } from './workspace.js'
export { attachSecureWorkspace } from './secure.js'
export type { SecureWorkspaceClient } from './secure.js'
export {
  detectAgentKind,
  findExecutableOnPath,
  observeSockets,
  validateTmuxSockets,
} from './tmux-discovery.js'
export type {
  CommandResult,
  CommandRunner,
  DiscoveryWarning,
  ObserveResult,
  ObservedAgentPane,
  TmuxSocketMode,
  TmuxSocketSelector,
  WorkspaceTmuxSocket,
} from './tmux-discovery.js'
export {
  WorkspaceError,
  canonicalExisting,
  expandWorkspacePath,
  findContainingRoot,
  isExcluded,
  isPathWithin,
  resolveAllowedRoots,
  resolveWorkspaceTarget,
} from './workspace-paths.js'
export type {
  AllowedRootInput,
  ExclusionConfig,
  ResolvedRoot,
  WorkspaceErrorCode,
} from './workspace-paths.js'
export type {
  AgentCommandIntent,
  AgentInstanceBinding,
  AgentInstanceDeclaration,
  AgentInstanceState,
  AgentIntentAction,
  AgentIntentState,
  AgentdCore,
  AgentdLogger,
  AgentdRestartPolicy,
  AgentdTmux,
  IsolatedSession,
  NodeAgentdOptions,
  ObservedSession,
  ReconcileReport,
} from './types.js'
