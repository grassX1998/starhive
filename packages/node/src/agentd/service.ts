/**
 * node-agentd service: the single owner of tty agent lifetime (docs/21 §1.2, §4.4).
 *
 * Responsibilities:
 * - reconcile **desired** declarations against **observed** tmux sessions;
 * - claim only when a persisted binding matches (never adopt an unknown
 *   `starhive-*` session by name);
 * - report a binding whose session disappeared as `lost` and, unless the
 *   separate restart policy says `restart`, never recreate it;
 * - mark unknown `starhive-*` sessions as isolated (no claim, no delete);
 * - expose `isClaimedSession()` so node-tty can enforce the terminate guard.
 *
 * The restart policy is deliberately separate from "session missing": a lost
 * TUI is not evidence that the original work should be re-run.
 *
 * @module @starhive/node/agentd/service
 */
import { dirname, join } from 'node:path'
import { AgentdStore } from './store.js'
import { AgentdError, TmuxCli } from './tmux.js'
import type {
  AgentInstanceBinding,
  AgentInstanceDeclaration,
  AgentdLogger,
  AgentdRestartPolicy,
  AgentdTmux,
  IsolatedSession,
  NodeAgentdOptions,
  ReconcileReport,
} from './types.js'

const NOOP_LOGGER: AgentdLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

const DEFAULT_SOCKET = 'starhive'
const DEFAULT_SESSION_PREFIX = 'starhive-'

function nowIso(): string {
  return new Date().toISOString()
}

function validateDeclaration(declaration: AgentInstanceDeclaration): void {
  if (declaration.instanceId.trim().length === 0) {
    throw new AgentdError('invalid_declaration', 'instanceId is required')
  }
  if (!declaration.agentDefinitionId.startsWith('agt_')) {
    throw new AgentdError(
      'invalid_declaration',
      `agentDefinitionId must be agt_-prefixed: ${declaration.agentDefinitionId}`,
    )
  }
  if (declaration.definitionRevision.trim().length === 0) {
    throw new AgentdError('invalid_declaration', 'definitionRevision is required')
  }
  if (declaration.sessionName.trim().length === 0) {
    throw new AgentdError('invalid_declaration', 'sessionName is required')
  }
}

function bindingDeclaration(binding: AgentInstanceBinding): AgentInstanceDeclaration {
  return {
    instanceId: binding.instanceId,
    agentDefinitionId: binding.agentDefinitionId,
    definitionRevision: binding.definitionRevision,
    sessionName: binding.sessionName,
  }
}
export class NodeAgentdService {
  readonly socket: string
  readonly sessionPrefix: string
  readonly restartPolicy: AgentdRestartPolicy

  private readonly tmux: AgentdTmux
  private readonly store: AgentdStore
  private readonly logger: AgentdLogger
  private readonly desired = new Map<string, AgentInstanceDeclaration>()
  private readonly resources: Record<string, unknown>[]
  private closed = false

  constructor(options: NodeAgentdOptions = {}) {
    this.socket = options.socket ?? DEFAULT_SOCKET
    this.sessionPrefix = options.sessionPrefix ?? DEFAULT_SESSION_PREFIX
    this.restartPolicy = options.restartPolicy ?? 'manual'
    this.logger = options.logger ?? NOOP_LOGGER
    this.tmux = options.tmux ?? new TmuxCli({ socket: this.socket })
    this.resources = (options.resources ?? []).map((resource) => ({ ...resource }))

    const databasePath =
      options.databasePath ??
      (options.home !== undefined
        ? join(options.home, 'agentd.db')
        : options.core === undefined
          ? ':memory:'
          : join(dirname(options.core.config.databasePath), 'agentd.db'))
    this.store = new AgentdStore({ path: databasePath, logger: this.logger })

    for (const declaration of options.instances ?? []) this.declare(declaration)
  }

  /** Record (or replace) one desired instance. Never creates a tmux session. */
  declare(declaration: AgentInstanceDeclaration): void {
    validateDeclaration(declaration)
    if (this.desired.has(declaration.instanceId)) {
      const existing = this.desired.get(declaration.instanceId)
      if (existing !== undefined && existing.sessionName !== declaration.sessionName) {
        const clash = [...this.desired.values()].some(
          (entry) =>
            entry.instanceId !== declaration.instanceId &&
            entry.sessionName === declaration.sessionName,
        )
        if (clash) {
          throw new AgentdError(
            'invalid_declaration',
            `session name ${declaration.sessionName} is already declared by another instance`,
          )
        }
      }
    } else {
      const clash = [...this.desired.values()].some(
        (entry) => entry.sessionName === declaration.sessionName,
      )
      if (clash) {
        throw new AgentdError(
          'invalid_declaration',
          `session name ${declaration.sessionName} is already declared by another instance`,
        )
      }
    }
    this.desired.set(declaration.instanceId, { ...declaration })
  }

  listDesired(): AgentInstanceDeclaration[] {
    return [...this.desired.values()].map((declaration) => ({ ...declaration }))
  }

  /** Read-only access for the WP07 workspace lifecycle (same file, same handle). */
  get bindingStore(): AgentdStore {
    return this.store
  }

  listBindings(): AgentInstanceBinding[] {
    return this.store.listBindings()
  }

  getBinding(instanceId: string): AgentInstanceBinding | undefined {
    return this.store.getBinding(instanceId)
  }

  /** Static Resource list from config (M3 minimal; heartbeat is node-core's job). */
  listResources(): Record<string, unknown>[] {
    return this.resources.map((resource) => ({ ...resource }))
  }

  private restartDeclaration(
    binding: AgentInstanceBinding,
  ): AgentInstanceDeclaration {
    const declaration = this.desired.get(binding.instanceId)
    return {
      ...bindingDeclaration(binding),
      // Definition revision stays frozen; only the configured launch command is
      // carried over. A bare fallback session is better than re-running stale work.
      ...(declaration?.command === undefined ? {} : { command: declaration.command }),
    }
  }

  /**
   * One desired↔observed reconciliation pass.
   *
   * Claiming requires `binding.sessionId === observed.sessionId` **and** the
   * bound pane still present. A same-named session with a different id is an
   * unknown session: the binding is lost and the session is isolated, never
   * adopted or killed.
   */
  reconcile(): ReconcileReport {
    const observed = this.tmux.listSessions()
    const byName = new Map(observed.map((session) => [session.sessionName, session] as const))
    const bindings = this.store.listBindings()
    const knownObservedIds = new Set(
      bindings
        .filter((binding) => binding.sessionId !== undefined)
        .filter((binding) =>
          observed.some(
            (session) =>
              // tmux session ids are reused after a server restart: require the
              // name too before treating an observed session as bound.
              session.sessionId === binding.sessionId &&
              session.sessionName === binding.sessionName,
          ),
        )
        .map((binding) => binding.sessionId as string),
    )

    const report: ReconcileReport = {
      claimed: [],
      lost: [],
      restarted: [],
      missing: [],
      isolated: [],
    }

    for (const binding of bindings) {
      const session = byName.get(binding.sessionName)
      const matches =
        session !== undefined &&
        binding.sessionId !== undefined &&
        session.sessionId === binding.sessionId &&
        binding.paneId !== undefined &&
        session.paneIds.includes(binding.paneId)

      if (matches && session !== undefined) {
        if (binding.state !== 'claimed') {
          this.store.setBindingState(binding.instanceId, 'claimed')
          binding.state = 'claimed'
          binding.updatedAt = nowIso()
        }
        report.claimed.push(binding)
        continue
      }

      // A different session reusing the same name is unknown; do not touch it.
      if (this.restartPolicy === 'restart' && session === undefined) {
        try {
          const created = this.tmux.createSession(this.restartDeclaration(binding))
          const next: AgentInstanceBinding = {
            ...binding,
            sessionId: created.sessionId,
            paneId: created.paneIds[0],
            generation: binding.generation + 1,
            state: 'claimed',
            updatedAt: nowIso(),
          }
          this.store.upsertBinding(next)
          report.restarted.push(next)
          this.logger.info('[starhive-node-agentd] recreated lost session', {
            instanceId: next.instanceId,
            sessionName: next.sessionName,
            generation: next.generation,
          })
        } catch (error) {
          this.store.setBindingState(binding.instanceId, 'lost')
          binding.state = 'lost'
          binding.updatedAt = nowIso()
          report.lost.push(binding)
          this.logger.error('[starhive-node-agentd] restart failed', {
            instanceId: binding.instanceId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        continue
      }

      if (binding.state !== 'lost') {
        this.store.setBindingState(binding.instanceId, 'lost')
        binding.state = 'lost'
        binding.updatedAt = nowIso()
      }
      report.lost.push(binding)
      this.logger.warn('[starhive-node-agentd] bound session lost (not recreated)', {
        instanceId: binding.instanceId,
        sessionName: binding.sessionName,
        restartPolicy: this.restartPolicy,
      })
    }

    for (const declaration of this.desired.values()) {
      if (this.store.getBinding(declaration.instanceId) === undefined) {
        report.missing.push({ ...declaration })
      }
    }

    const isolated = observed.filter(
      (session) =>
        session.sessionName.startsWith(this.sessionPrefix) &&
        !knownObservedIds.has(session.sessionId),
    )
    report.isolated = this.store.syncIsolated(
      this.socket,
      isolated.map((session) => ({
        sessionName: session.sessionName,
        sessionId: session.sessionId,
      })),
    )
    for (const session of report.isolated) {
      this.logger.warn('[starhive-node-agentd] isolated unknown session (not claimed)', {
        sessionName: session.sessionName,
        sessionId: session.sessionId,
      })
    }

    return report
  }

  /**
   * Explicit provisioning: create and bind a session. Refuses to adopt a
   * same-named session that this daemon has no binding for.
   */
  provision(declaration: AgentInstanceDeclaration): AgentInstanceBinding {
    validateDeclaration(declaration)
    this.declare(declaration)

    const observed = this.tmux
      .listSessions()
      .find((session) => session.sessionName === declaration.sessionName)
    const existing = this.store.getBinding(declaration.instanceId)

    if (observed !== undefined) {
      if (existing === undefined || existing.sessionId !== observed.sessionId) {
        throw new AgentdError(
          'tmux_conflict',
          `refusing to adopt unknown session ${declaration.sessionName} (${observed.sessionId})`,
        )
      }
      if (existing.paneId !== undefined && !observed.paneIds.includes(existing.paneId)) {
        throw new AgentdError(
          'tmux_conflict',
          `bound pane ${existing.paneId} is missing from ${declaration.sessionName}; ` +
            'reconcile will report the binding lost',
        )
      }
      const paneId = existing.paneId ?? observed.paneIds[0]
      if (paneId === undefined) {
        throw new AgentdError('tmux_failed', `session ${observed.sessionId} has no panes`)
      }
      const claimed: AgentInstanceBinding = {
        ...existing,
        sessionId: observed.sessionId,
        paneId,
        state: 'claimed',
        updatedAt: nowIso(),
      }
      this.store.upsertBinding(claimed)
      return claimed
    }

    const created = this.tmux.createSession(declaration)
    const paneId = created.paneIds[0]
    if (paneId === undefined) {
      throw new AgentdError('tmux_failed', `new session ${created.sessionId} has no panes`)
    }
    const binding: AgentInstanceBinding = {
      instanceId: declaration.instanceId,
      agentDefinitionId: declaration.agentDefinitionId,
      definitionRevision: declaration.definitionRevision,
      socket: this.socket,
      sessionName: declaration.sessionName,
      sessionId: created.sessionId,
      paneId,
      generation: (existing?.generation ?? 0) + 1,
      state: 'claimed',
      updatedAt: nowIso(),
    }
    this.store.upsertBinding(binding)
    return binding
  }

  listIsolated(): IsolatedSession[] {
    return this.store.listIsolated(this.socket)
  }

  /** Terminate guard: only a binding that agentd owns may be killed by node-tty. */
  isClaimedSession(sessionId: string): boolean {
    const binding = this.store.findBindingBySessionId(sessionId)
    return binding !== undefined && binding.state === 'claimed'
  }

  isClaimedSessionName(sessionName: string): boolean {
    return this.store
      .listBindings()
      .some((binding) => binding.sessionName === sessionName && binding.state === 'claimed')
  }

  describe(): Record<string, unknown> {
    return {
      socket: this.socket,
      sessionPrefix: this.sessionPrefix,
      restartPolicy: this.restartPolicy,
      desired: this.listDesired(),
      bindings: this.listBindings(),
      isolated: this.listIsolated(),
      resources: this.listResources(),
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.store.close()
  }
}
