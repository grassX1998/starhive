/**
 * Managed agent lifecycle: creation and termination intents (oracle-plan §2.7
 * / WP07).
 *
 * Rules pinned by the plan:
 *
 * - create only on the broker's private tmux socket, one session/window/pane;
 * - the template is frozen: node derives session name, socket, toolchain binary
 *   and arguments; control can never supply a free command/args/env;
 * - the intent is persisted **before** `new-session` and the binding after the
 *   observed session proves the canonical cwd. A replay returns the stored
 *   result and never creates a second session;
 * - a leftover session this daemon cannot prove (wrong cwd, multiple panes) is
 *   reported `uncertain` and left isolated, not adopted or killed;
 * - terminate works only on a managed binding whose `generation` matches, and
 *   reports success only after the session is observed gone;
 * - restartPolicy is manual: nothing is auto-recreated here.
 *
 * @module @starhive/node/agentd/lifecycle
 */
import { stat } from 'node:fs/promises'
import { delimiter, sep } from 'node:path'
import {
  agentIdSchema,
  deviceIdSchema,
  ttyStreamIdFor,
  type AgentCommandPayload,
  type AgentCreateCommand,
  type AgentKind,
  type DeviceId,
  type AgentResultPayload,
  type AgentSessionDto,
  type AgentTerminateCommand,
  type FsIdentity,
} from '@starhive/contracts'
import type { AgentdLogger } from './types.js'
import type { AgentCommandIntent, AgentInstanceBinding } from './types.js'
import type { AgentdStore } from './store.js'
import type { AgentSessionIdRegistry } from './session-ids.js'
import { WorkspaceError, canonicalExisting } from './workspace-paths.js'
import {
  defaultCommandRunner,
  detectAgentKind,
  findExecutableOnPath,
  isExecutableFile,
  observeSockets,
  type CommandRunner,
  type ObservedAgentPane,
  type WorkspaceTmuxSocket,
} from './tmux-discovery.js'

const NOOP_LOGGER: AgentdLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** Structural slice of node-agentd the lifecycle needs (same store/handle). */
export interface ManagedAgentdPort {
  readonly socket: string
  readonly sessionPrefix: string
  readonly bindingStore: AgentdStore
}

/**
 * Deterministic crash seams for `scripts/m5-workspace-child.mjs`. Production
 * callers leave them unset; the assertion script kills the child at a semantic
 * point and then replays the same requestKey.
 */
export interface LifecycleHooks {
  afterIntent?(): void
  afterCreate?(): void
}

export interface ManagedLifecycleOptions {
  readonly deviceId: DeviceId
  readonly homeDir: string
  readonly agentd: ManagedAgentdPort
  readonly managedSocket: WorkspaceTmuxSocket
  readonly sessionIds: AgentSessionIdRegistry
  readonly toolchainDir?: string
  readonly claudePath?: string
  readonly codexPath?: string
  readonly tmuxPath?: string
  readonly now?: () => number
  readonly run?: CommandRunner
  readonly hooks?: LifecycleHooks
  readonly logger?: AgentdLogger
}

const DEFAULT_COLS = 120
const DEFAULT_ROWS = 30
const MAX_SESSION_NAME = 64

function nowIso(now: () => number): string {
  return new Date(now()).toISOString()
}

/** One shell-quoted token for the fixed `exec env ...` launcher template. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function sanitizeSessionPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_')
}

export class ManagedLifecycle {
  readonly deviceId: DeviceId
  readonly homeDir: string
  readonly managedSocket: WorkspaceTmuxSocket

  readonly #agentd: ManagedAgentdPort
  readonly #store: AgentdStore
  readonly #sessionIds: AgentSessionIdRegistry
  readonly #toolchainDir: string | undefined
  readonly #claudePath: string | undefined
  readonly #codexPath: string | undefined
  readonly #tmuxPath: string | undefined
  readonly #now: () => number
  readonly #run: CommandRunner
  readonly #hooks: LifecycleHooks
  readonly #logger: AgentdLogger

  constructor(options: ManagedLifecycleOptions) {
    this.deviceId = deviceIdSchema.parse(options.deviceId)
    this.homeDir = options.homeDir
    this.#agentd = options.agentd
    this.#store = options.agentd.bindingStore
    this.#sessionIds = options.sessionIds
    this.managedSocket = options.managedSocket
    this.#toolchainDir = options.toolchainDir
    this.#claudePath = options.claudePath
    this.#codexPath = options.codexPath
    this.#tmuxPath = options.tmuxPath
    this.#now = options.now ?? Date.now
    this.#run = options.run ?? defaultCommandRunner
    this.#hooks = options.hooks ?? {}
    this.#logger = options.logger ?? NOOP_LOGGER
  }

  /** Absolute isolated toolchain binary for one kind, or undefined. */
  toolchainBinary(kind: AgentKind): string | undefined {
    const explicit = kind === 'claude' ? this.#claudePath : this.#codexPath
    if (explicit !== undefined) return explicit
    if (this.#toolchainDir === undefined) return undefined
    return `${this.#toolchainDir}${sep}${kind}`
  }

  /** Session name is node-derived and deterministic for crash recovery. */
  sessionNameFor(instanceId: string, stored?: string): string {
    if (stored !== undefined) return stored
    const prefix = this.#agentd.sessionPrefix
    const budget = Math.max(1, MAX_SESSION_NAME - prefix.length)
    return `${prefix}${sanitizeSessionPart(instanceId).slice(0, budget)}`
  }

  async execute(command: AgentCommandPayload): Promise<AgentResultPayload> {
    try {
      return command.action === 'create'
        ? await this.#create(command)
        : await this.#terminate(command)
    } catch (error) {
      if (error instanceof WorkspaceError) return this.#failed(command, error)
      throw error
    }
  }

  // -------------------------------------------------------------------------
  // create
  // -------------------------------------------------------------------------

  async #create(command: AgentCreateCommand): Promise<AgentResultPayload> {
    const existing = this.#existingIntent(command)
    if (existing !== undefined) return this.#replayOrRecover(existing, command)

    const canonicalPath = await this.#verifyWorkspace(command)

    let binary: string
    try {
      binary = this.#requireToolchain(command.agentKind)
    } catch (error) {
      return this.#failed(command, error)
    }

    const sessionName = this.sessionNameFor(command.instanceId)
    const prior = this.#store.getBinding(command.instanceId)
    const generation = (prior?.generation ?? 0) + 1
    const at = nowIso(this.#now)
    const intent: AgentCommandIntent = {
      requestKey: command.requestKey,
      operationId: command.operationId,
      requestHash: command.requestHash,
      action: 'create',
      instanceId: command.instanceId,
      state: 'creating',
      sessionName,
      socket: this.managedSocket.selector.value,
      socketId: this.managedSocket.socketId,
      workspaceId: command.workspaceId,
      canonicalPath,
      fsDev: command.fsIdentity.dev,
      fsIno: command.fsIdentity.ino,
      agentKind: command.agentKind,
      templateVersion: command.templateVersion,
      releaseDigest: command.releaseDigest,
      createdAt: at,
      updatedAt: at,
    }
    this.#store.upsertIntent(intent)

    return this.#materialize(intent, command, binary, canonicalPath, generation)
  }

  /** Adopt-or-create after the intent exists. Never runs a second create. */
  async #materialize(
    intent: AgentCommandIntent,
    command: AgentCreateCommand,
    binary: string,
    canonicalPath: string,
    generation: number,
  ): Promise<AgentResultPayload> {
    const sessionName = this.sessionNameFor(command.instanceId, intent.sessionName)
    const observed = observeSockets([this.managedSocket], this.#run)

    const existingSession = observed.panes.filter((pane) => pane.sessionName === sessionName)
    if (existingSession.length > 0) {
      return this.#adopt(intent, command, existingSession, canonicalPath, generation)
    }

    // First durable side effect point: the intent row is already committed.
    this.#hooks.afterIntent?.()

    const launch = this.#launchCommand(command.agentKind, binary)
    const tmux = this.#tmux()
    const created = tmux(
      [
        '-f',
        '/dev/null',
        'new-session',
        '-d',
        '-s',
        sessionName,
        '-c',
        canonicalPath,
        '-x',
        String(DEFAULT_COLS),
        '-y',
        String(DEFAULT_ROWS),
        launch,
      ],
      this.managedSocket,
    )
    this.#hooks.afterCreate?.()

    const after = observeSockets([this.managedSocket], this.#run)
    const panes = after.panes.filter((pane) => pane.sessionName === sessionName)
    if (panes.length === 0) {
      if (created.status === 0) {
        this.#logger.warn('[starhive-node-agentd] tmux reported success but session is absent', {
          instanceId: command.instanceId,
        })
        return this.#finish(
          intent,
          command,
          'uncertain',
          'RECOVERY_REQUIRED',
          'tmux reported success but the session is not observable',
        )
      }
      return this.#finish(
        intent,
        command,
        'failed',
        'TMUX_FAILED',
        'tmux new-session failed',
      )
    }
    return this.#adopt(intent, command, panes, canonicalPath, generation)
  }

  async #adopt(
    intent: AgentCommandIntent,
    command: AgentCreateCommand,
    panes: readonly ObservedAgentPane[],
    canonicalPath: string,
    generation: number,
  ): Promise<AgentResultPayload> {
    const sessionIds = new Set(panes.map((pane) => pane.sessionId))
    if (sessionIds.size !== 1 || panes.length !== 1) {
      return this.#finish(
        intent,
        command,
        'uncertain',
        'RECOVERY_REQUIRED',
        'leftover session cannot be proven to be a single-pane managed session',
      )
    }
    const pane = panes[0]
    if (pane === undefined) {
      return this.#finish(
        intent,
        command,
        'uncertain',
        'RECOVERY_REQUIRED',
        'managed session has no pane',
      )
    }
    let sessionPath: string
    try {
      sessionPath = await canonicalExisting(pane.sessionPath)
    } catch {
      return this.#finish(
        intent,
        command,
        'uncertain',
        'RECOVERY_REQUIRED',
        'managed session cwd cannot be resolved',
      )
    }
    if (sessionPath !== canonicalPath) {
      return this.#finish(
        intent,
        command,
        'uncertain',
        'RECOVERY_REQUIRED',
        'managed session cwd does not match the requested workspace',
      )
    }

    const binding: AgentInstanceBinding = {
      instanceId: command.instanceId,
      agentDefinitionId: command.agentDefinitionId,
      definitionRevision: command.definitionRevision,
      socket: this.managedSocket.selector.value,
      socketId: this.managedSocket.socketId,
      sessionName: this.sessionNameFor(command.instanceId, intent.sessionName),
      sessionId: pane.sessionId,
      paneId: pane.paneId,
      generation,
      state: 'claimed',
      agentKind: command.agentKind,
      workspaceId: command.workspaceId,
      canonicalPath,
      fsDev: command.fsIdentity.dev,
      fsIno: command.fsIdentity.ino,
      templateVersion: command.templateVersion,
      releaseDigest: command.releaseDigest,
      updatedAt: nowIso(this.#now),
    }
    this.#store.upsertBinding(binding)

    const session = this.#sessionDto(binding, pane, command.workspaceId)
    return this.#finish(intent, command, 'succeeded', undefined, undefined, session)
  }

  // -------------------------------------------------------------------------
  // terminate
  // -------------------------------------------------------------------------

  async #terminate(command: AgentTerminateCommand): Promise<AgentResultPayload> {
    const existing = this.#existingIntent(command)
    if (existing !== undefined) return this.#replayOrRecover(existing, command)

    const binding = this.#store.getBinding(command.instanceId)
    if (
      binding === undefined ||
      (binding.socketId !== undefined && binding.socketId !== this.managedSocket.socketId) ||
      binding.state !== 'claimed' ||
      binding.sessionId === undefined
    ) {
      return this.#failed(command, new WorkspaceError('NOT_MANAGED', 'instance is not a managed session'))
    }
    if (binding.generation !== command.expectedGeneration) {
      return this.#failed(
        command,
        new WorkspaceError('GENERATION_STALE', 'expectedGeneration does not match the binding'),
      )
    }

    const at = nowIso(this.#now)
    const intent: AgentCommandIntent = {
      requestKey: command.requestKey,
      operationId: command.operationId,
      requestHash: command.requestHash,
      action: 'terminate',
      instanceId: command.instanceId,
      state: 'creating',
      sessionName: binding.sessionName,
      socket: this.managedSocket.selector.value,
      socketId: this.managedSocket.socketId,
      createdAt: at,
      updatedAt: at,
    }
    this.#store.upsertIntent(intent)

    const kill = this.#tmux()(
      ['-f', '/dev/null', 'kill-session', '-t', binding.sessionId],
      this.managedSocket,
    )
    const after = observeSockets([this.managedSocket], this.#run)
    const stillThere = after.panes.some(
      (pane) => pane.sessionId === binding.sessionId || pane.sessionName === binding.sessionName,
    )
    if (stillThere) {
      return this.#finish(
        intent,
        command,
        'uncertain',
        'TMUX_FAILED',
        'kill-session was sent but the session is still observable',
      )
    }
    if (kill.status !== 0 && !/can't find session|no server running/i.test(kill.stderr)) {
      return this.#finish(intent, command, 'uncertain', 'TMUX_FAILED', 'tmux kill-session failed')
    }

    this.#store.setBindingState(binding.instanceId, 'lost', nowIso(this.#now))
    const exited: AgentSessionDto = {
      ...this.#sessionDto(binding, undefined, binding.workspaceId ?? 'wsp_unknown'),
      state: 'exited',
      observedAt: nowIso(this.#now),
    }
    return this.#finish(intent, command, 'succeeded', undefined, undefined, exited)
  }

  // -------------------------------------------------------------------------
  // idempotency and helpers
  // -------------------------------------------------------------------------

  #existingIntent(command: AgentCommandPayload): AgentCommandIntent | undefined {
    const byOperation = this.#store.getIntentByOperationId(command.operationId)
    if (byOperation !== undefined && byOperation.requestKey !== command.requestKey) {
      throw new WorkspaceError(
        'OPERATION_ID_CONFLICT',
        'operationId is already bound to a different requestKey',
      )
    }
    const existing = this.#store.getIntentByRequestKey(command.requestKey)
    if (existing === undefined) return undefined
    if (existing.requestHash !== command.requestHash) {
      throw new WorkspaceError(
        'REQUEST_KEY_CONFLICT',
        'requestKey is already bound to a different request hash',
      )
    }
    return existing
  }

  #replayOrRecover(
    intent: AgentCommandIntent,
    command: AgentCommandPayload,
  ): Promise<AgentResultPayload> | AgentResultPayload {
    if (intent.resultJson !== undefined) {
      return JSON.parse(intent.resultJson) as AgentResultPayload
    }
    if (intent.state === 'creating' && intent.action === 'create') {
      // The previous process died after the intent write. Reuse the stored
      // session name and check for a leftover before any new-session call.
      return this.#materializeFromIntent(intent, command as AgentCreateCommand)
    }
    return this.#failureFromIntent(intent, command)
  }

  async #materializeFromIntent(
    intent: AgentCommandIntent,
    command: AgentCreateCommand,
  ): Promise<AgentResultPayload> {
    let canonicalPath = intent.canonicalPath ?? command.canonicalPath
    try {
      canonicalPath = await this.#verifyWorkspace(command)
    } catch (error) {
      return this.#finish(intent, command, 'failed', errorCode(error), errorMessage(error))
    }
    let binary: string
    try {
      binary = this.#requireToolchain(command.agentKind)
    } catch (error) {
      return this.#finish(intent, command, 'failed', errorCode(error), errorMessage(error))
    }
    const prior = this.#store.getBinding(command.instanceId)
    const generation = (prior?.generation ?? 0) + 1
    return this.#materialize(intent, command, binary, canonicalPath, generation)
  }

  #failureFromIntent(
    intent: AgentCommandIntent,
    command: AgentCommandPayload,
  ): AgentResultPayload {
    return {
      operationId: command.operationId,
      requestKey: command.requestKey,
      status: intent.state === 'uncertain' ? 'uncertain' : 'failed',
      error: {
        code: intent.state === 'uncertain' ? 'RECOVERY_REQUIRED' : 'INTENT_FAILED',
        message: `intent ended in state ${intent.state}`,
        retryable: false,
      },
    }
  }

  async #verifyWorkspace(command: AgentCreateCommand): Promise<string> {
    const canonicalPath = await canonicalExisting(command.canonicalPath)
    if (canonicalPath !== command.canonicalPath) {
      throw new WorkspaceError('PATH_CHANGED', 'canonicalPath is not the current realpath')
    }
    const stats = await stat(canonicalPath)
    if (!stats.isDirectory()) {
      throw new WorkspaceError('PATH_CHANGED', 'workspace is not a directory')
    }
    const identity: FsIdentity = { dev: String(stats.dev), ino: String(stats.ino) }
    if (identity.dev !== command.fsIdentity.dev || identity.ino !== command.fsIdentity.ino) {
      throw new WorkspaceError('PATH_CHANGED', 'workspace device/inode changed')
    }
    return canonicalPath
  }

  #requireToolchain(kind: AgentKind): string {
    const binary = this.toolchainBinary(kind)
    if (binary === undefined || !isExecutableFile(binary)) {
      throw new WorkspaceError(
        'TOOLCHAIN_UNAVAILABLE',
        `isolated ${kind} toolchain is not installed`,
      )
    }
    return binary
  }

  /**
   * Fixed launcher: `exec env TERM/COLORTERM/HOME/PATH <binary> [--no-alt-screen]`.
   * The toolchain directory is prepended to PATH; HOME is the remote home.
   */
  #launchCommand(kind: AgentKind, binary: string): string {
    const envBinary = findExecutableOnPath('env') ?? '/usr/bin/env'
    const inheritedPath = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'
    const pathValue =
      this.#toolchainDir === undefined
        ? inheritedPath
        : `${this.#toolchainDir}${delimiter}${inheritedPath}`
    const args = [binary, ...(kind === 'codex' ? ['--no-alt-screen'] : [])]
    const tokens = [
      'exec',
      shellQuote(envBinary),
      shellQuote('TERM=tmux-256color'),
      shellQuote('COLORTERM=truecolor'),
      shellQuote(`HOME=${this.homeDir}`),
      shellQuote(`PATH=${pathValue}`),
      ...args.map(shellQuote),
    ]
    return tokens.join(' ')
  }

  #tmux(): (args: readonly string[], socket: WorkspaceTmuxSocket) => {
    status: number | null
    stdout: string
    stderr: string
  } {
    const binary = this.#tmuxPath ?? this.managedSocket.binary
    return (args, socket) => {
      const selector =
        socket.selector.kind === 'name'
          ? ['-L', socket.selector.value]
          : ['-S', socket.selector.value]
      return this.#run(binary, [...selector, ...args])
    }
  }

  #sessionDto(
    binding: AgentInstanceBinding,
    pane: ObservedAgentPane | undefined,
    workspaceId: string,
  ): AgentSessionDto {
    if (binding.sessionId === undefined || binding.paneId === undefined) {
      throw new WorkspaceError('RECOVERY_REQUIRED', 'binding has no session/pane identity')
    }
    const sessionId = binding.sessionId
    const paneId = binding.paneId
    const socketId = binding.socketId ?? this.managedSocket.socketId
    const id = this.#sessionIds.idFor({
      socketId,
      sessionId,
      paneId,
      generation: binding.generation,
      incarnation: pane?.serverPid ?? '',
    })
    return {
      id,
      deviceId: this.deviceId,
      workspaceId,
      ownership: 'managed',
      agentKind: binding.agentKind ?? 'unknown',
      instanceId: binding.instanceId,
      ...(agentIdSchema.safeParse(binding.agentDefinitionId).success
        ? { agentDefinitionId: agentIdSchema.parse(binding.agentDefinitionId) }
        : {}),
      definitionRevision: binding.definitionRevision,
      socketId,
      sessionId,
      paneId,
      streamId: ttyStreamIdFor({ socketId, sessionId, paneId }),
      generation: binding.generation,
      sessionPath: binding.canonicalPath ?? this.homeDir,
      paneCurrentPath: pane?.paneCurrentPath ?? binding.canonicalPath ?? this.homeDir,
      displayName: binding.sessionName,
      state: 'running',
      ...(binding.releaseDigest === undefined ? {} : { releaseDigest: binding.releaseDigest }),
      permissions: {
        view: true,
        input: true,
        resize: true,
        terminate: true,
        rename: true,
      },
      observedAt: nowIso(this.#now),
    }
  }

  #finish(
    intent: AgentCommandIntent,
    command: AgentCommandPayload,
    status: AgentResultPayload['status'],
    errorCodeValue: string | undefined,
    errorMessageValue: string | undefined,
    session?: AgentSessionDto,
  ): AgentResultPayload {
    const result: AgentResultPayload = {
      operationId: command.operationId,
      requestKey: command.requestKey,
      status,
      ...(session === undefined ? {} : { session }),
      ...(errorCodeValue === undefined
        ? {}
        : {
            error: {
              code: errorCodeValue,
              message: errorMessageValue ?? errorCodeValue,
              retryable: false,
            },
          }),
    }
    const at = nowIso(this.#now)
    this.#store.upsertIntent({
      ...intent,
      state: status === 'succeeded' ? 'succeeded' : status === 'uncertain' ? 'uncertain' : 'failed',
      resultJson: JSON.stringify(result),
      updatedAt: at,
    })
    if (status !== 'succeeded') {
      this.#logger.warn('[starhive-node-agentd] agent command did not succeed', {
        operationId: command.operationId,
        action: command.action,
        status,
        code: errorCodeValue,
      })
    }
    return result
  }

  #failed(command: AgentCommandPayload, error: unknown): AgentResultPayload {
    return {
      operationId: command.operationId,
      requestKey: command.requestKey,
      status: 'failed',
      error: {
        code: errorCode(error),
        message: errorMessage(error),
        retryable: error instanceof WorkspaceError ? error.retryable : false,
      },
    }
  }
}

function errorCode(error: unknown): string {
  return error instanceof WorkspaceError ? error.code : 'INTERNAL_ERROR'
}

function errorMessage(error: unknown): string {
  return error instanceof WorkspaceError
    ? error.message
    : 'agent lifecycle failed without a structured cause'
}

/** Used by discovery for managed bindings that lack a frozen agentKind. */
export function bindingAgentKind(
  binding: AgentInstanceBinding,
  panePid: number | undefined,
): AgentKind | 'unknown' {
  return binding.agentKind ?? detectAgentKind(panePid)
}
