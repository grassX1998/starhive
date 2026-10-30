/**
 * node workspace/agent discovery service (oracle-plan §2.5/§2.7 / WP07).
 *
 * Query surface (`device.query`, volatile):
 * - `fs.list` — direct child directories only, canonical roots, ≤200 entries and
 *   ≤64 KiB per response, opaque 30 s cursor;
 * - `workspace.resolve` — realpath + dev/ino + root id;
 * - `agents.list` — managed bindings frozen to the canonical workspace plus
 *   external sessions whose canonical `session_path` is exactly equal;
 * - `tools.status` — isolated toolchain versions/auth only, never raw output.
 *
 * `agent.command` (durable) is delegated to {@link ManagedLifecycle}; the
 * create path re-checks the workspace root/exclusion here so control cannot
 * provision outside the allowlist.
 *
 * @module @starhive/node/agentd/workspace
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  FS_LIST_MAX_ENTRIES,
  agentIdSchema,
  deviceIdSchema,
  ttyStreamIdFor,
  utf8ByteLength,
  type AgentCommandPayload,
  type AgentKind,
  type AgentResultPayload,
  type AgentSessionDto,
  type AgentsListResult,
  type DeviceQueryPayload,
  type DeviceQueryResultPayload,
  type FsListEntry,
  type FsIdentity,
  type DeviceId,
  type ToolStatus,
} from '@starhive/contracts'
import type { AgentInstanceBinding, AgentdLogger } from './types.js'
import type { NodeAgentdService } from './service.js'
import { ManagedLifecycle, type LifecycleHooks } from './lifecycle.js'
import { AgentSessionIdRegistry } from './session-ids.js'
import {
  WorkspaceError,
  canonicalExisting,
  expandWorkspacePath,
  findContainingRoot,
  isExcluded,
  resolveAllowedRoots,
  resolveWorkspaceTarget,
  type AllowedRootInput,
  type ExclusionConfig,
  type ResolvedRoot,
} from './workspace-paths.js'
import {
  defaultCommandRunner,
  detectAgentKind,
  findExecutableOnPath,
  isExecutableFile,
  observeSockets,
  validateTmuxSockets,
  type CommandRunner,
  type DiscoveryWarning,
  type ObservedAgentPane,
  type WorkspaceTmuxSocket,
} from './tmux-discovery.js'

const NOOP_LOGGER: AgentdLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

const FS_LIST_MAX_BYTES = 64 * 1024
const CURSOR_TTL_MS = 30_000
const CURSOR_VERSION = 1
const TOOL_PROBE_TIMEOUT_MS = 5_000

export interface WorkspaceToolchainOptions {
  /** Isolated toolchain bin directory; `claude`/`codex` live directly inside. */
  dir?: string
  claude?: string
  codex?: string
  /** Broker tmux binary (defaults to `tmux` on PATH). */
  tmux?: string
  releaseDigest?: string
}

export interface WorkspaceServiceOptions {
  readonly deviceId: DeviceId
  /** Remote login home; defaults to `os.homedir()`. */
  readonly homeDir?: string
  /** Defaults to `[{id:'home', path: homeDir}]`. */
  readonly allowedRoots?: readonly AllowedRootInput[]
  /** Broker state/PKI paths outside home that must never be browsable. */
  readonly excludedPaths?: readonly string[]
  /** Allowlist; defaults to managed `starhive` + user `default`. */
  readonly tmuxSockets?: readonly WorkspaceTmuxSocket[]
  readonly toolchain?: WorkspaceToolchainOptions
  readonly releaseDigest?: string
  readonly agentd?: NodeAgentdService
  readonly now?: () => number
  readonly run?: CommandRunner
  readonly logger?: AgentdLogger
  readonly sessionIds?: AgentSessionIdRegistry
  readonly hooks?: LifecycleHooks
}

export interface QueryContext {
  connectionEpoch?: string
}

function nowIso(now: () => number): string {
  return new Date(now()).toISOString()
}

function defaultReleaseDigest(): string {
  return createHash('sha256').update('starhive-node-dev').digest('hex')
}

function isHidden(name: string): boolean {
  return name.startsWith('.')
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function safePath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 4096 &&
    !value.includes('\0') &&
    !value.includes('\n') &&
    !value.includes('\r')
  )
}

/** Split a version line into the bounded version token. */
function parseVersion(output: string): string | undefined {
  const line = output.trim().split('\n')[0]?.trim() ?? ''
  if (line === '') return undefined
  const match = /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/.exec(line)
  const version = match?.[0] ?? line
  return version.slice(0, 64)
}

export class WorkspaceService {
  readonly deviceId: DeviceId
  readonly homeDir: string
  readonly sessionIds: AgentSessionIdRegistry
  readonly #now: () => number
  readonly #run: CommandRunner
  readonly #logger: AgentdLogger
  readonly #agentd: NodeAgentdService | undefined
  readonly #sockets: WorkspaceTmuxSocket[]
  readonly #toolchain: WorkspaceToolchainOptions
  readonly #releaseDigest: string
  readonly #allowedRootInputs: readonly AllowedRootInput[]
  readonly #extraExcluded: readonly string[]
  readonly #cursorSecret: Buffer
  readonly #lifecycle: ManagedLifecycle | undefined

  #roots: ResolvedRoot[] | undefined
  #exclusions: ExclusionConfig | undefined
  #connectionEpoch: string | undefined
  #tmuxVersion: string | undefined

  constructor(options: WorkspaceServiceOptions) {
    this.deviceId = deviceIdSchema.parse(options.deviceId)
    this.homeDir = options.homeDir ?? homedir()
    this.#now = options.now ?? Date.now
    this.#run = options.run ?? defaultCommandRunner
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#agentd = options.agentd
    this.#toolchain = options.toolchain ?? {}
    this.#releaseDigest =
      options.toolchain?.releaseDigest ?? options.releaseDigest ?? defaultReleaseDigest()
    this.#allowedRootInputs = options.allowedRoots ?? [
      { id: 'home', path: this.homeDir },
    ]
    this.#extraExcluded = options.excludedPaths ?? []
    this.#cursorSecret = randomBytes(32)
    this.sessionIds = options.sessionIds ?? new AgentSessionIdRegistry(options.deviceId)

    const brokerTmux = this.#toolchain.tmux ?? 'tmux'
    const systemTmux = findExecutableOnPath('tmux') ?? 'tmux'
    this.#sockets = validateTmuxSockets(
      options.tmuxSockets ?? [
        {
          socketId: 'managed',
          mode: 'managed',
          selector: { kind: 'name', value: options.agentd?.socket ?? 'starhive' },
          binary: brokerTmux,
        },
        {
          socketId: 'user-default',
          mode: 'external-observe',
          selector: { kind: 'name', value: 'default' },
          binary: systemTmux,
        },
      ],
    )

    if (options.agentd !== undefined) {
      const managed = this.#sockets.find((socket) => socket.mode === 'managed')
      this.#lifecycle =
        managed === undefined
          ? undefined
          : new ManagedLifecycle({
              deviceId: options.deviceId,
              homeDir: this.homeDir,
              agentd: options.agentd,
              managedSocket: managed,
              toolchainDir: this.#toolchain.dir,
              ...(this.#toolchain.claude === undefined
                ? {}
                : { claudePath: this.#toolchain.claude }),
              ...(this.#toolchain.codex === undefined
                ? {}
                : { codexPath: this.#toolchain.codex }),
              ...(this.#toolchain.tmux === undefined ? {} : { tmuxPath: this.#toolchain.tmux }),
              sessionIds: this.sessionIds,
              now: this.#now,
              run: this.#run,
              ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
              logger: this.#logger,
            })
    }
  }

  /** Bind cursors to the current connection epoch (volatile requests only). */
  setConnectionEpoch(epoch: string | undefined): void {
    this.#connectionEpoch = epoch
  }

  /** Resolve an opaque discovery id back to its tmux identity (WP10 attach). */
  resolveAgentSessionId(id: string) {
    return this.sessionIds.resolve(id)
  }

  /** Last probed broker tmux version (diagnostics; not a wire field). */
  get tmuxVersion(): string | undefined {
    return this.#tmuxVersion
  }

  // -------------------------------------------------------------------------
  // device.query dispatcher
  // -------------------------------------------------------------------------

  async handleQuery(
    query: DeviceQueryPayload,
    context: QueryContext = {},
  ): Promise<DeviceQueryResultPayload> {
    try {
      switch (query.op) {
        case 'fs.list':
          return await this.#fsList(query, context)
        case 'workspace.resolve':
          return await this.#workspaceResolve(query)
        case 'agents.list':
          return await this.#agentsList(query)
        case 'tools.status':
          return await this.#toolsStatus(query)
      }
    } catch (error) {
      const code = error instanceof WorkspaceError ? error.code : 'INTERNAL_ERROR'
      const message =
        error instanceof WorkspaceError
          ? error.message
          : 'workspace query failed without a structured cause'
      this.#logger.warn('[starhive-node-agentd] workspace query failed', {
        op: query.op,
        code,
      })
      return {
        requestId: query.requestId,
        op: query.op,
        ok: false,
        error: {
          code,
          message: message.slice(0, 512),
          retryable: error instanceof WorkspaceError ? error.retryable : false,
        },
      }
    }
  }

  // -------------------------------------------------------------------------
  // fs.list / workspace.resolve
  // -------------------------------------------------------------------------

  async #rootsResolved(): Promise<ResolvedRoot[]> {
    if (this.#roots !== undefined) return this.#roots
    const resolved = await resolveAllowedRoots(this.#allowedRootInputs, this.homeDir)
    if (resolved.roots.length === 0) {
      throw new WorkspaceError('ROOT_UNAVAILABLE', 'no configured workspace root is available')
    }
    if (resolved.warnings.length > 0) {
      this.#logger.warn('[starhive-node-agentd] some workspace roots are unavailable', {
        warnings: resolved.warnings,
      })
    }
    this.#roots = resolved.roots
    return this.#roots
  }

  async #exclusionsResolved(): Promise<ExclusionConfig> {
    if (this.#exclusions !== undefined) return this.#exclusions
    let homeCanonical = expandWorkspacePath(this.homeDir, this.homeDir)
    try {
      homeCanonical = await realpath(homeCanonical)
    } catch {
      // keep the expanded path; root resolution will report it if unusable
    }
    const extra: string[] = []
    for (const raw of this.#extraExcluded) {
      try {
        extra.push(await realpath(expandWorkspacePath(raw, this.homeDir)))
      } catch {
        extra.push(expandWorkspacePath(raw, this.homeDir))
      }
    }
    this.#exclusions = { homeDir: homeCanonical, extraPaths: extra }
    return this.#exclusions
  }

  async #resolveTarget(path: string): Promise<{ canonicalPath: string; root: ResolvedRoot }> {
    return resolveWorkspaceTarget({
      input: path,
      homeDir: this.homeDir,
      roots: await this.#rootsResolved(),
      exclusions: await this.#exclusionsResolved(),
    })
  }

  async #fsList(
    query: Extract<DeviceQueryPayload, { op: 'fs.list' }>,
    context: QueryContext,
  ) {
    const { canonicalPath } = await this.#resolveTarget(query.path)
    const roots = await this.#rootsResolved()
    const exclusions = await this.#exclusionsResolved()

    const entries: FsListEntry[] = []
    let dirents
    try {
      dirents = await readdir(canonicalPath, { withFileTypes: true })
    } catch {
      throw new WorkspaceError('PATH_DENIED', 'directory cannot be read')
    }
    for (const dirent of dirents) {
      if (!query.showHidden && isHidden(dirent.name)) continue
      const candidate = join(canonicalPath, dirent.name)
      try {
        const linkStat = await lstat(candidate)
        const isSymlink = linkStat.isSymbolicLink()
        let targetCanonical: string
        if (isSymlink) {
          // Only a symlink whose final target is inside an allowed root is
          // listed; escaping or broken links are silently omitted.
          targetCanonical = await realpath(candidate)
          if (!(await stat(targetCanonical)).isDirectory()) continue
        } else {
          if (!linkStat.isDirectory()) continue
          targetCanonical = candidate
        }
        if (findContainingRoot(roots, targetCanonical) === undefined) continue
        if (isExcluded(targetCanonical, exclusions)) continue
        const git = await lstat(join(targetCanonical, '.git'))
          .then(() => true)
          .catch(() => false)
        entries.push({
          name: dirent.name,
          canonicalPath: targetCanonical,
          isSymlink,
          isGitRepository: git,
        })
      } catch {
        // Unreadable/racing entries never abort the whole page.
        continue
      }
    }
    entries.sort((a, b) => compareNames(a.name, b.name))

    const offset = this.#decodeCursor(query.cursor, canonicalPath, context)
    const page: FsListEntry[] = []
    let consumed = 0
    for (let index = offset; index < entries.length; index += 1) {
      const entry = entries[index]
      if (entry === undefined) break
      page.push(entry)
      const size = utf8ByteLength({
        requestId: query.requestId,
        op: 'fs.list',
        ok: true,
        canonicalPath,
        parentPath: null,
        entries: page,
        nextCursor: 'x'.repeat(96),
      })
      if (size > FS_LIST_MAX_BYTES && page.length > 1) {
        page.pop()
        break
      }
      consumed += 1
      if (page.length >= Math.min(query.limit, FS_LIST_MAX_ENTRIES)) break
    }

    const hasMore = offset + consumed < entries.length
    const parentPath = await this.#parentOf(canonicalPath, roots, exclusions)
    return {
      requestId: query.requestId,
      op: 'fs.list' as const,
      ok: true as const,
      canonicalPath,
      parentPath,
      entries: page,
      ...(hasMore
        ? {
            nextCursor: this.#encodeCursor(
              canonicalPath,
              offset + consumed,
              context,
            ),
          }
        : {}),
    }
  }

  async #parentOf(
    canonicalPath: string,
    roots: readonly ResolvedRoot[],
    exclusions: ExclusionConfig,
  ): Promise<string | null> {
    if (roots.some((root) => root.path === canonicalPath)) return null
    const parent = dirname(canonicalPath)
    if (parent === canonicalPath) return null
    if (findContainingRoot(roots, parent) === undefined) return null
    if (isExcluded(parent, exclusions)) return null
    return parent
  }

  async #workspaceResolve(query: Extract<DeviceQueryPayload, { op: 'workspace.resolve' }>) {
    const { canonicalPath, root } = await this.#resolveTarget(query.path)
    let stats
    try {
      stats = await stat(canonicalPath)
    } catch {
      throw new WorkspaceError('PATH_NOT_FOUND', 'workspace directory disappeared')
    }
    if (!stats.isDirectory()) {
      throw new WorkspaceError('PATH_DENIED', 'workspace path is not a directory')
    }
    const fsIdentity: FsIdentity = { dev: String(stats.dev), ino: String(stats.ino) }
    return {
      requestId: query.requestId,
      op: 'workspace.resolve' as const,
      ok: true as const,
      canonicalPath,
      fsIdentity,
      rootId: root.id,
    }
  }

  // -------------------------------------------------------------------------
  // agents.list
  // -------------------------------------------------------------------------

  async #agentsList(
    query: Extract<DeviceQueryPayload, { op: 'agents.list' }>,
  ): Promise<AgentsListResult> {
    const { canonicalPath } = await this.#resolveTarget(query.canonicalPath)
    if (canonicalPath !== query.canonicalPath) {
      throw new WorkspaceError('PATH_CHANGED', 'canonicalPath is not the current realpath')
    }
    let stats
    try {
      stats = await stat(canonicalPath)
    } catch {
      throw new WorkspaceError('PATH_CHANGED', 'workspace directory disappeared')
    }
    if (
      String(stats.dev) !== query.fsIdentity.dev ||
      String(stats.ino) !== query.fsIdentity.ino
    ) {
      throw new WorkspaceError('PATH_CHANGED', 'workspace device/inode changed')
    }

    const observation = observeSockets(this.#sockets, this.#run)
    const warnings: DiscoveryWarning[] = [...observation.warnings]
    for (const [socketId, server] of observation.servers) {
      this.sessionIds.observeServer(socketId, server.pid)
    }

    const bindings =
      this.#agentd === undefined ? [] : this.#agentd.bindingStore.listBindings()
    const agents: AgentSessionDto[] = []
    const seen = new Set<string>()

    for (const pane of observation.panes) {
      const key = `${pane.socketId}\u001f${pane.sessionId}\u001f${pane.paneId}`
      if (seen.has(key)) continue
      seen.add(key)

      if (pane.socketMode === 'managed') {
        const binding = bindings.find(
          (candidate) =>
            (candidate.socketId ?? 'managed') === pane.socketId &&
            candidate.sessionName === pane.sessionName &&
            candidate.sessionId === pane.sessionId &&
            candidate.paneId === pane.paneId,
        )
        if (binding !== undefined) {
          // Managed sessions belong to the workspace frozen at creation.
          if (binding.canonicalPath !== query.canonicalPath) continue
          agents.push(this.#managedDto(binding, pane, query.workspaceId))
          continue
        }
        if (!pane.sessionName.startsWith(this.#sessionPrefix())) continue
        const isolated = await this.#externalLikeDto(
          pane,
          query.workspaceId,
          canonicalPath,
          'isolated',
          warnings,
        )
        if (isolated !== undefined) agents.push(isolated)
        continue
      }

      // external-observe: canonical session_path must equal the workspace exactly.
      // An unknown `starhive-*` session is still isolated, never an external
      // user session and never claimed by name.
      const ownership = pane.sessionName.startsWith(this.#sessionPrefix())
        ? 'isolated'
        : 'external'
      const external = await this.#externalLikeDto(
        pane,
        query.workspaceId,
        canonicalPath,
        ownership,
        warnings,
      )
      if (external !== undefined) agents.push(external)
    }

    agents.sort(
      (a, b) =>
        compareNames(a.socketId, b.socketId) ||
        compareNames(a.sessionId, b.sessionId) ||
        compareNames(a.paneId, b.paneId),
    )
    return {
      requestId: query.requestId,
      op: 'agents.list' as const,
      ok: true as const,
      sessions: agents,
      observedAt: nowIso(this.#now),
      warnings,
    }
  }

  #sessionPrefix(): string {
    return this.#agentd?.sessionPrefix ?? 'starhive-'
  }

  #managedDto(
    binding: AgentInstanceBinding,
    pane: ObservedAgentPane,
    workspaceId: string,
  ): AgentSessionDto {
    if (binding.sessionId === undefined || binding.paneId === undefined) {
      throw new WorkspaceError('RECOVERY_REQUIRED', 'managed binding lacks session identity')
    }
    const socketId = binding.socketId ?? pane.socketId
    return {
      id: this.sessionIds.idFor({
        socketId,
        sessionId: binding.sessionId,
        paneId: binding.paneId,
        generation: binding.generation,
        incarnation: pane.serverPid,
      }),
      deviceId: this.deviceId,
      workspaceId,
      ownership: 'managed',
      agentKind: binding.agentKind ?? detectAgentKind(pane.panePid),
      instanceId: binding.instanceId,
      ...(agentIdSchema.safeParse(binding.agentDefinitionId).success
        ? { agentDefinitionId: agentIdSchema.parse(binding.agentDefinitionId) }
        : {}),
      definitionRevision: binding.definitionRevision,
      socketId,
      sessionId: binding.sessionId,
      paneId: binding.paneId,
      streamId: ttyStreamIdFor({
        socketId,
        sessionId: binding.sessionId,
        paneId: binding.paneId,
      }),
      generation: binding.generation,
      sessionPath: binding.canonicalPath ?? pane.sessionPath,
      paneCurrentPath: pane.paneCurrentPath,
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

  async #externalLikeDto(
    pane: ObservedAgentPane,
    workspaceId: string,
    canonicalPath: string,
    ownership: 'external' | 'isolated',
    warnings: DiscoveryWarning[],
  ): Promise<AgentSessionDto | undefined> {
    let sessionPath: string
    try {
      sessionPath = await canonicalExisting(pane.sessionPath)
    } catch {
      warnings.push({ code: 'session_path_unavailable', socketId: pane.socketId })
      return undefined
    }
    if (sessionPath !== canonicalPath) return undefined
    const paneCurrentPath = safePath(pane.paneCurrentPath)
      ? pane.paneCurrentPath
      : canonicalPath
    return {
      id: this.sessionIds.idFor({
        socketId: pane.socketId,
        sessionId: pane.sessionId,
        paneId: pane.paneId,
        generation: this.sessionIds.generationFor(pane.socketId),
        incarnation: pane.serverPid,
      }),
      deviceId: this.deviceId,
      workspaceId,
      ownership,
      agentKind: detectAgentKind(pane.panePid),
      socketId: pane.socketId,
      sessionId: pane.sessionId,
      paneId: pane.paneId,
      streamId: ttyStreamIdFor({
        socketId: pane.socketId,
        sessionId: pane.sessionId,
        paneId: pane.paneId,
      }),
      generation: this.sessionIds.generationFor(pane.socketId),
      sessionPath,
      paneCurrentPath,
      displayName: pane.sessionName.slice(0, 128),
      state: 'running',
      // External/isolated: view only. Input/resize/terminate/rename stay false.
      permissions: {
        view: true,
        input: false,
        resize: false,
        terminate: false,
        rename: false,
      },
      observedAt: nowIso(this.#now),
    }
  }

  // -------------------------------------------------------------------------
  // tools.status
  // -------------------------------------------------------------------------

  async #toolsStatus(query: Extract<DeviceQueryPayload, { op: 'tools.status' }>) {
    const checkedAt = nowIso(this.#now)
    // Probe the broker tmux too: an unavailable tmux keeps this operation
    // non-throwing and is visible to diagnostics, while the wire shape only
    // carries the two agent toolchains (contract `TOOL_KINDS`).
    const tmuxBinary = this.#toolchain.tmux ?? this.#sockets[0]?.binary ?? 'tmux'
    const tmuxProbe = this.#run(tmuxBinary, ['-V'], TOOL_PROBE_TIMEOUT_MS)
    this.#tmuxVersion =
      tmuxProbe.status === 0 ? parseVersion(tmuxProbe.stdout) : undefined

    const tools: ToolStatus[] = []
    for (const kind of ['claude', 'codex'] as const) {
      const binary = this.#toolchainBinary(kind)
      if (binary === undefined || !isExecutableFile(binary)) {
        tools.push({
          kind,
          installed: false,
          authState: 'unknown',
          modelConnectivity: 'untested',
          checkedAt,
        })
        continue
      }
      const versionResult = this.#run(binary, ['--version'], TOOL_PROBE_TIMEOUT_MS)
      const version =
        versionResult.status === 0 ? parseVersion(versionResult.stdout) : undefined
      tools.push({
        kind,
        installed: true,
        ...(version === undefined ? {} : { version }),
        authState: this.#probeAuth(kind, binary),
        modelConnectivity: 'untested',
        checkedAt,
      })
    }
    return {
      requestId: query.requestId,
      op: 'tools.status' as const,
      ok: true as const,
      tools,
      releaseDigest: this.#releaseDigest,
    }
  }

  #toolchainBinary(kind: AgentKind): string | undefined {
    const explicit = kind === 'claude' ? this.#toolchain.claude : this.#toolchain.codex
    if (explicit !== undefined) return explicit
    if (this.#toolchain.dir === undefined) return undefined
    return `${this.#toolchain.dir}/${kind}`
  }

  /**
   * Authentication is a separate fact from installation. Only a bounded enum
   * leaves this function; raw CLI output is never logged or returned.
   */
  #probeAuth(kind: AgentKind, binary: string): ToolStatus['authState'] {
    const result =
      kind === 'claude'
        ? this.#run(binary, ['auth', 'status', '--json'], TOOL_PROBE_TIMEOUT_MS)
        : this.#run(binary, ['login', 'status'], TOOL_PROBE_TIMEOUT_MS)
    const output = result.stdout
    if (result.status !== 0) {
      return /not logged in|login required|not authenticated/i.test(output)
        ? 'login_required'
        : 'unknown'
    }
    if (kind === 'claude') {
      try {
        const parsed = JSON.parse(output) as Record<string, unknown>
        if (parsed.loggedIn === true || parsed.authenticated === true) return 'configured'
        if (parsed.loggedIn === false || parsed.authenticated === false) {
          return 'login_required'
        }
        if (typeof parsed.email === 'string' && parsed.email.length > 0) return 'configured'
      } catch {
        // fall through to text matching
      }
    }
    if (/not logged in|login required|not authenticated/i.test(output)) {
      return 'login_required'
    }
    if (/logged in|authenticated|configured/i.test(output)) return 'configured'
    return 'unknown'
  }

  // -------------------------------------------------------------------------
  // agent.command
  // -------------------------------------------------------------------------

  async executeAgentCommand(command: AgentCommandPayload): Promise<AgentResultPayload> {
    if (command.action === 'create') {
      try {
        const target = await this.#resolveTarget(command.canonicalPath)
        if (target.canonicalPath !== command.canonicalPath) {
          throw new WorkspaceError('PATH_CHANGED', 'canonicalPath is not the current realpath')
        }
      } catch (error) {
        return {
          operationId: command.operationId,
          requestKey: command.requestKey,
          status: 'failed',
          error: {
            code: error instanceof WorkspaceError ? error.code : 'PATH_DENIED',
            message:
              error instanceof WorkspaceError
                ? error.message
                : 'workspace is outside the allowed roots',
            retryable: error instanceof WorkspaceError ? error.retryable : false,
          },
        }
      }
    }
    if (this.#lifecycle === undefined) {
      return {
        operationId: command.operationId,
        requestKey: command.requestKey,
        status: 'failed',
        error: {
          code: 'TMUX_UNAVAILABLE',
          message: 'node-agentd is not attached to this workspace service',
          retryable: false,
        },
      }
    }
    return this.#lifecycle.execute(command)
  }

  // -------------------------------------------------------------------------
  // opaque cursors bound to device/connection/path (30 s TTL)
  // -------------------------------------------------------------------------

  #pathHash(canonicalPath: string): string {
    return createHash('sha256').update(canonicalPath).digest('hex').slice(0, 32)
  }

  #sign(payload: string): string {
    return createHmac('sha256', this.#cursorSecret).update(payload).digest('base64url')
  }

  #encodeCursor(canonicalPath: string, offset: number, context: QueryContext): string {
    const payload = Buffer.from(
      JSON.stringify({
        v: CURSOR_VERSION,
        h: this.#pathHash(canonicalPath),
        o: offset,
        e: context.connectionEpoch ?? this.#connectionEpoch ?? 'none',
        t: this.#now(),
      }),
    ).toString('base64url')
    return `${payload}.${this.#sign(payload)}`
  }

  #decodeCursor(
    cursor: string | undefined,
    canonicalPath: string,
    context: QueryContext,
  ): number {
    if (cursor === undefined) return 0
    const [payload, signature] = cursor.split('.')
    if (payload === undefined || signature === undefined) {
      throw new WorkspaceError('CURSOR_INVALID', 'cursor is malformed')
    }
    const expected = this.#sign(payload)
    const actualBuffer = Buffer.from(signature)
    const expectedBuffer = Buffer.from(expected)
    if (
      actualBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(actualBuffer, expectedBuffer)
    ) {
      throw new WorkspaceError('CURSOR_INVALID', 'cursor signature is invalid')
    }
    let decoded: { v?: unknown; h?: unknown; o?: unknown; e?: unknown; t?: unknown }
    try {
      decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof decoded
    } catch {
      throw new WorkspaceError('CURSOR_INVALID', 'cursor payload is invalid')
    }
    if (
      decoded.v !== CURSOR_VERSION ||
      typeof decoded.h !== 'string' ||
      typeof decoded.o !== 'number' ||
      typeof decoded.e !== 'string' ||
      typeof decoded.t !== 'number'
    ) {
      throw new WorkspaceError('CURSOR_INVALID', 'cursor fields are invalid')
    }
    const epoch = context.connectionEpoch ?? this.#connectionEpoch ?? 'none'
    if (decoded.e !== epoch) {
      throw new WorkspaceError('CURSOR_EXPIRED', 'cursor belongs to another connection')
    }
    if (this.#now() - decoded.t > CURSOR_TTL_MS) {
      throw new WorkspaceError('CURSOR_EXPIRED', 'cursor has expired')
    }
    if (decoded.h !== this.#pathHash(canonicalPath)) {
      throw new WorkspaceError('CURSOR_PATH_MISMATCH', 'cursor belongs to another path')
    }
    if (!Number.isSafeInteger(decoded.o) || decoded.o < 0) {
      throw new WorkspaceError('CURSOR_INVALID', 'cursor offset is invalid')
    }
    return decoded.o
  }
}
