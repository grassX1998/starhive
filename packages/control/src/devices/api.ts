/**
 * Device governance API surface (oracle-plan §4, WP08).
 *
 * This service owns the control-side rules the dispatcher must not know:
 * policy actions for the governance/fs/agent endpoints, request-hash derivation
 * for idempotent operations, and the structured "not implemented until WP07"
 * placeholders for remote resolution, directory listing and agent lifecycle.
 *
 * The dispatcher in `api/handlers.ts` only parses the RPC envelope and forwards
 * here; this module validates each endpoint payload with strict zod schemas and
 * rejects policy denials with their stable `POLICY_*` code.
 *
 * @module @starhive/control/devices/api
 */
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  agentIdSchema,
  agentSessionIdSchema,
  deviceCredentialClearSchema,
  deviceCredentialSetSchema,
  deviceEnrollRequestSchema,
  deviceIdSchema,
  displayNameSchema,
  instanceIdSchema,
  normalizeSshHost,
  operationIdSchema,
  pathSchema,
  sha256HexSchema,
  workspaceIdSchema,
  type AgentCommandPayload,
  type AgentSessionDto,
  type FsListEntry,
  type Principal,
  type ToolStatus,
  type WorkspaceDto,
} from '@starhive/contracts'
import type { PolicyService } from '../core/policy/index.js'
import { principalActor } from '../core/policy/index.js'
import type {
  AgentOperationView,
  DeviceQueryRequest,
  DeviceQuerySuccessFor,
  RelayedQueryOp,
} from '../transport/index.js'
import { ToolchainRegistry, type ToolchainManifest } from '../artifacts/index.js'
import { AgentAliasStore } from './agent-metadata.js'
import { newOperationId, type DeviceService } from './service.js'

/** Fallback manifest id while WP05's toolchain registry is not yet mounted. */
export const DEFAULT_TOOLCHAIN_MANIFEST_ID = 'default'
/** Stable release identity used when no packed manifest is configured. */
const DEFAULT_RELEASE_DIGEST = createHash('sha256').update('starhive-node-dev').digest('hex')

/** Structural slice of the v2 transport relay (`DeviceRelayService`). */
export interface DeviceRelayPort {
  query<Q extends DeviceQueryRequest & { op: RelayedQueryOp }>(
    deviceId: string,
    payload: Q,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<DeviceQuerySuccessFor<Q['op']>>
  sendAgentCommand(deviceId: string, command: AgentCommandPayload): AgentOperationView
  getAgentOperation(operationId: string): AgentOperationView | undefined
}

/** Structural AgentDefinition facts the managed-create path needs. */
export interface AgentDefinitionView {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly runtime: string
  readonly deviceId?: string
}

/** Structural slice of `AgentsService` used to resolve a managed definition. */
export interface AgentDefinitionDirectory {
  listDefinitions(filter?: {
    readonly deviceId?: string
    readonly runtime?: string
  }): readonly AgentDefinitionView[]
}

/**
 * In-memory discovery projection shared by `agents/list` and tty attach.
 *
 * `agentSessionId` is opaque and minted by node discovery; the only way to
 * resolve it to a tmux identity is a recent `agents.list` answer.
 */
export class AgentSessionDirectory {
  readonly #bySessionId = new Map<string, AgentSessionDto>()
  readonly #byInstanceId = new Map<string, AgentSessionDto>()

  remember(session: AgentSessionDto): void {
    this.#bySessionId.set(session.id, session)
    if (session.instanceId !== undefined) {
      this.#byInstanceId.set(session.instanceId, session)
      // Drop a previous observation of the same instance under another id.
      for (const [id, cached] of this.#bySessionId) {
        if (cached.instanceId === session.instanceId && id !== session.id) {
          this.#bySessionId.delete(id)
        }
      }
    }
  }

  get(agentSessionId: string): AgentSessionDto | undefined {
    return this.#bySessionId.get(agentSessionId)
  }

  getByInstance(instanceId: string): AgentSessionDto | undefined {
    return this.#byInstanceId.get(instanceId)
  }

  rename(instanceId: string, displayName: string): AgentSessionDto | undefined {
    const session = this.#byInstanceId.get(instanceId)
    if (session === undefined) return undefined
    const renamed = { ...session, displayName }
    this.remember(renamed)
    return renamed
  }
}


/** Stable API failure; details never carry raw SSH output or secrets. */
export class DeviceApiError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'DeviceApiError'
    this.code = code
    this.details = details
  }
}

export interface DeviceApiOptions {
  readonly devices: DeviceService
  readonly policy: PolicyService
  readonly principal: Principal
  /** v2 query/command relay; absent keeps the remote surfaces unsupported. */
  readonly relay?: DeviceRelayPort
  /** Control-side AgentDefinition directory (tty runtime lookup). */
  readonly agents?: AgentDefinitionDirectory
  /** Shared discovery projection; the api plugin reuses it for tty attach. */
  readonly agentSessions?: AgentSessionDirectory
  /** Persistent display-alias store; defaults to one bound to `devices.store`. */
  readonly aliases?: AgentAliasStore
  /** WP05 release inventory; defaults to the configured `sshReleaseDir`. */
  readonly toolchain?: ToolchainRegistry
}

/** Request-key shape used by every mutating device endpoint. */
const requestKeySchema = z.string().min(1).max(256)
const revisionSchema = z.number().int().nonnegative()

const emptySchema = z.object({}).strict()
const listSchema = z.object({ includePending: z.boolean().optional() }).strict()
const deviceSchema = z.object({ deviceId: deviceIdSchema }).strict()
/**
 * Internal seam for preconfigured key targets (acceptance/local deployments).
 * The public `devices/enroll` schema rejects `sshTargetRef` structurally.
 */
const enrollRefSchema = z
  .object({
    requestKey: requestKeySchema,
    sshTargetRef: z.string().min(1).max(128),
    name: displayNameSchema,
    /** Optional: WP05's manifest registry is not mounted yet; defaults apply. */
    toolchainManifestId: z.string().min(1).max(128).optional(),
  })
  .strict()
const approveSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    expectedRevision: revisionSchema,
    expectedFingerprint: z.string().min(1).max(256),
  })
  .strict()
const rejectSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    expectedRevision: revisionSchema,
    reason: z.string().min(1).max(512),
  })
  .strict()
const operationSchema = z.object({ operationId: operationIdSchema }).strict()
const retrySchema = z.object({ requestKey: requestKeySchema, operationId: operationIdSchema }).strict()
const upgradeSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    toolchainManifestId: z.string().min(1).max(128),
  })
  .strict()
const rollbackSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    releaseDigest: sha256HexSchema,
  })
  .strict()
const uninstallSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    purge: z.boolean(),
  })
  .strict()
const rotateSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    expectedFingerprint: z.string().min(1).max(256),
    policy: z.enum(['keep-key', 'new-key']).optional(),
  })
  .strict()
const metricsSchema = z
  .object({
    deviceId: deviceIdSchema,
    limit: z.number().int().min(1).max(120).optional(),
  })
  .strict()
const toolsSchema = z
  .object({ deviceId: deviceIdSchema, refresh: z.boolean().optional() })
  .strict()
const workspaceSelectSchema = z
  .object({ deviceId: deviceIdSchema, path: pathSchema })
  .strict()
const workspaceListSchema = deviceSchema
const fsListSchema = z
  .object({
    deviceId: deviceIdSchema,
    path: pathSchema,
    showHidden: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().min(1).optional(),
  })
  .strict()
const agentListSchema = z
  .object({ deviceId: deviceIdSchema, workspaceId: workspaceIdSchema })
  .strict()
const agentCreateSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    workspaceId: workspaceIdSchema,
    agentKind: z.enum(['claude', 'codex']),
  })
  .strict()
const agentGetSchema = z.object({ operationId: operationIdSchema }).strict()
const agentRenameSchema = z
  .object({
    requestKey: requestKeySchema,
    instanceId: instanceIdSchema,
    displayName: displayNameSchema,
  })
  .strict()
const agentTerminateSchema = z
  .object({
    requestKey: requestKeySchema,
    instanceId: instanceIdSchema,
    expectedGeneration: revisionSchema,
    reason: z.string().min(1).max(512).optional(),
  })
  .strict()
const agentSessionSchema = z.object({ agentSessionId: agentSessionIdSchema }).strict()

function parse<S extends z.ZodTypeAny>(schema: S, payload: unknown, endpoint: string): z.output<S> {
  const result = schema.safeParse(payload ?? {})
  if (!result.success) {
    throw new DeviceApiError('INVALID_REQUEST', `invalid payload for ${endpoint}`, {
      issues: result.error.issues,
    })
  }
  return result.data
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Control-minted managed-instance identity for one create command. */
function newInstanceId(): string {
  return `ins_${randomUUID().replaceAll('-', '')}`
}

/** Deterministic request hash for one already-validated input object. */
function requestHash(fields: Record<string, unknown>): string {
  return sha256(JSON.stringify(fields))
}

/**
 * Exact hash input list for public enrollment (M3).
 *
 * The password (and any password-derived value) must never appear here; tests
 * assert this key set structurally so a future field addition is visible.
 */
export function publicEnrollRequestHashFields(input: {
  readonly host: string
  readonly port: number
  readonly username: string
  readonly name: string
  readonly toolchainManifestId: string
}): Record<string, unknown> {
  return {
    endpoint: 'devices/enroll',
    host: normalizeSshHost(input.host),
    port: input.port,
    username: input.username,
    name: input.name,
    toolchainManifestId: input.toolchainManifestId,
  }
}

export class DeviceApiService {
  readonly devices: DeviceService
  readonly policy: PolicyService
  readonly principal: Principal
  /** Discovery projection shared with the tty attach surface. */
  readonly agentSessions: AgentSessionDirectory

  readonly #relay: DeviceRelayPort | undefined
  readonly #agents: AgentDefinitionDirectory | undefined
  readonly #aliases: AgentAliasStore

  #manifestLoaded = false
  #toolchain: ToolchainRegistry | undefined
  readonly #providedToolchain: ToolchainRegistry | undefined

  constructor(options: DeviceApiOptions) {
    this.devices = options.devices
    this.policy = options.policy
    this.principal = options.principal
    this.#relay = options.relay
    this.#agents = options.agents
    this.agentSessions = options.agentSessions ?? new AgentSessionDirectory()
    this.#aliases = options.aliases ?? new AgentAliasStore({ store: options.devices.store })
    this.#providedToolchain = options.toolchain
  }

  // -------------------------------------------------------------------------
  // policy
  // -------------------------------------------------------------------------

  #authorize(action: string, scope: Record<string, unknown> = {}): void {
    const decision = this.policy.authorize(this.principal, action, scope)
    if (!decision.allowed) {
      throw new DeviceApiError(decision.code ?? 'POLICY_DENIED', decision.reason, {
        action,
      })
    }
  }

  #requireV2(deviceId: string): NonNullable<ReturnType<DeviceService['getV2']>> {
    const device = this.devices.getV2(deviceId)
    if (device === undefined) {
      throw new DeviceApiError('DEVICE_NOT_FOUND', 'device does not exist', { deviceId })
    }
    return device
  }

  // -------------------------------------------------------------------------
  // enrolment / approval
  // -------------------------------------------------------------------------

  sshTargets(payload: unknown): { targets: DeviceService['config']['sshTargets'] } {
    parse(emptySchema, payload, 'ssh/targets')
    this.#authorize('device.deploy')
    // Only allowlisted public facts; private key paths never enter config here.
    return { targets: this.devices.config.sshTargets }
  }

  list(payload: unknown): unknown {
    const input = parse(listSchema, payload, 'devices/list')
    this.#authorize(input.includePending === true ? 'device.approve' : 'device.view')
    return this.devices.listV2(input.includePending === true)
  }

  get(payload: unknown): unknown {
    const input = parse(deviceSchema, payload, 'devices/get')
    this.#authorize('device.view')
    return this.#requireV2(input.deviceId)
  }

  /**
   * Public dynamic registration (host/port/username and optional password).
   *
   * The request hash covers only non-secret metadata
   * ({@link publicEnrollRequestHashFields}); the password is deliberately absent.
   * Leaving it out registers a key-mode target that connects with control's
   * default SSH identity, so passwordless access must already be configured.
   */
  enroll(payload: unknown): {
    deviceId: string
    enrollmentId: string
    operationId: string
  } {
    const input = parse(deviceEnrollRequestSchema, payload, 'devices/enroll')
    this.#authorize('device.deploy')
    const toolchainManifestId = input.toolchainManifestId ?? this.#defaultToolchainManifestId()
    const name = input.name ?? input.host
    return this.devices.enrollDynamic({
      requestKey: input.requestKey,
      requestHash: requestHash(
        publicEnrollRequestHashFields({
          host: input.host,
          port: input.port,
          username: input.username,
          name,
          toolchainManifestId,
        }),
      ),
      host: input.host,
      port: input.port,
      username: input.username,
      ...(input.password === undefined ? {} : { password: input.password }),
      name,
      toolchainManifestId,
    })
  }

  /**
   * Internal seam: enroll against a preconfigured key target.
   *
   * This is not the product surface (the web client never calls it); acceptance
   * harnesses use it for hosts where control already owns a passwordless key.
   */
  enrollRef(payload: unknown): {
    deviceId: string
    enrollmentId: string
    operationId: string
  } {
    const input = parse(enrollRefSchema, payload, 'devices/enroll-ref')
    this.#authorize('device.deploy')
    const toolchainManifestId = input.toolchainManifestId ?? this.#defaultToolchainManifestId()
    return this.devices.enroll({
      requestKey: input.requestKey,
      requestHash: requestHash({
        endpoint: 'devices/enroll-ref',
        sshTargetRef: input.sshTargetRef,
        name: input.name,
        toolchainManifestId,
      }),
      sshTargetRef: input.sshTargetRef,
      name: input.name,
      toolchainManifestId,
    })
  }

  /** First store or rotation of a password; the plaintext is never echoed. */
  credentialsSet(payload: unknown): {
    deviceId: string
    revision: number
    authMode: 'password'
  } {
    const input = parse(deviceCredentialSetSchema, payload, 'devices/credentials/set')
    this.#authorize('device.deploy')
    return this.devices.setCredential({
      requestKey: input.requestKey,
      requestHash: requestHash({
        endpoint: 'devices/credentials/set',
        deviceId: input.deviceId,
      }),
      deviceId: input.deviceId,
      password: input.password,
    })
  }

  /** Explicit removal; active deployments answer OPERATION_BUSY. */
  credentialsClear(payload: unknown): { deviceId: string; cleared: boolean } {
    const input = parse(deviceCredentialClearSchema, payload, 'devices/credentials/clear')
    this.#authorize('device.deploy')
    return this.devices.clearCredential(input.deviceId)
  }

  /** Toolchain manifests the enrollment UI may choose (WP05 registry stand-in). */
  manifests(payload: unknown): {
    manifests: Array<{
      id: string
      releaseDigest: string
      createdAt?: string
      target: ToolchainManifest['target']
      itemCount: number
    }>
    defaultId: string
  } {
    parse(emptySchema, payload, 'devices/manifests')
    this.#authorize('device.deploy')
    const manifests = this.#registry().list()
    return {
      manifests: manifests.map((manifest) => ({
        id: manifest.id,
        releaseDigest: manifest.releaseDigest,
        ...(manifest.createdAt === undefined ? {} : { createdAt: manifest.createdAt }),
        target: manifest.target,
        itemCount: manifest.items.length,
      })),
      defaultId: this.#registry().defaultId() ?? DEFAULT_TOOLCHAIN_MANIFEST_ID,
    }
  }

  approve(payload: unknown): unknown {
    const input = parse(approveSchema, payload, 'devices/approve')
    this.#authorize('device.approve')
    return this.devices.approve(input)
  }

  reject(payload: unknown): unknown {
    const input = parse(rejectSchema, payload, 'devices/reject')
    this.#authorize('device.approve')
    return this.devices.reject(input)
  }

  revoke(payload: unknown): unknown {
    const input = parse(rejectSchema, payload, 'devices/revoke')
    this.#authorize('device.revoke')
    return this.devices.revoke(input)
  }

  // -------------------------------------------------------------------------
  // deployments
  // -------------------------------------------------------------------------

  deploymentGet(payload: unknown): unknown {
    const input = parse(operationSchema, payload, 'deployments/get')
    this.#authorize('device.view')
    const operation = this.devices.deployments.get(input.operationId)
    if (operation === undefined) {
      throw new DeviceApiError('OPERATION_NOT_FOUND', 'deployment operation does not exist', {
        operationId: input.operationId,
      })
    }
    return operation
  }

  deploymentRetry(payload: unknown): unknown {
    const input = parse(retrySchema, payload, 'deployments/retry')
    this.#authorize('device.deploy')
    return this.devices.deployments
      .retry(
        input.operationId,
        input.requestKey,
        requestHash({ endpoint: 'deployments/retry', operationId: input.operationId }),
      )
      .operation
  }

  deploymentUpgrade(payload: unknown): unknown {
    const input = parse(upgradeSchema, payload, 'deployments/upgrade')
    this.#authorize('device.deploy')
    return this.devices.deployments
      .upgrade(
        input.deviceId,
        input.toolchainManifestId,
        input.requestKey,
        requestHash({
          endpoint: 'deployments/upgrade',
          deviceId: input.deviceId,
          toolchainManifestId: input.toolchainManifestId,
        }),
      )
      .operation
  }

  deploymentRollback(payload: unknown): unknown {
    const input = parse(rollbackSchema, payload, 'deployments/rollback')
    this.#authorize('device.deploy')
    return this.devices.deployments
      .rollback(
        input.deviceId,
        input.releaseDigest,
        input.requestKey,
        requestHash({
          endpoint: 'deployments/rollback',
          deviceId: input.deviceId,
          releaseDigest: input.releaseDigest,
        }),
      )
      .operation
  }

  deploymentUninstall(payload: unknown): unknown {
    const input = parse(uninstallSchema, payload, 'deployments/uninstall')
    this.#authorize('device.deploy')
    return this.devices.deployments
      .uninstall(
        input.deviceId,
        input.purge,
        input.requestKey,
        requestHash({
          endpoint: 'deployments/uninstall',
          deviceId: input.deviceId,
          purge: input.purge,
        }),
      )
      .operation
  }

  rotateIdentity(payload: unknown): unknown {
    const input = parse(rotateSchema, payload, 'devices/rotate-identity')
    this.#authorize('device.deploy')
    return this.devices.deployments
      .rotateIdentity(
        input.deviceId,
        input.expectedRevision,
        input.expectedFingerprint,
        input.requestKey,
        requestHash({
          endpoint: 'devices/rotate-identity',
          deviceId: input.deviceId,
          expectedRevision: input.expectedRevision,
          expectedFingerprint: input.expectedFingerprint.toLowerCase(),
          policy: input.policy ?? 'new-key',
        }),
        input.policy ?? 'new-key',
      )
      .operation
  }

  // -------------------------------------------------------------------------
  // read surfaces
  // -------------------------------------------------------------------------

  metrics(payload: unknown): unknown {
    const input = parse(metricsSchema, payload, 'devices/metrics')
    this.#authorize('device.view')
    if (this.devices.get(input.deviceId) === undefined) {
      throw new DeviceApiError('DEVICE_NOT_FOUND', 'device does not exist', {
        deviceId: input.deviceId,
      })
    }
    return this.devices.getMetrics(input.deviceId, input.limit)
  }

  toolsStatus(payload: unknown): { tools: ToolStatus[]; refreshed: boolean } {
    const input = parse(toolsSchema, payload, 'devices/tools-status')
    this.#authorize('device.view')
    const device = this.#requireV2(input.deviceId)
    if (input.refresh === true && device.connection.phase !== 'active') {
      throw new DeviceApiError('DEVICE_OFFLINE', 'tools can only be refreshed on an active device', {
        deviceId: input.deviceId,
        phase: device.connection.phase,
      })
    }
    // The node-side tools.status query lands with WP07; stored facts are
    // returned unchanged and `refreshed` never claims a remote check.
    return { tools: device.tools, refreshed: false }
  }

  workspaceRoots(payload: unknown): unknown {
    const input = parse(workspaceListSchema, payload, 'workspaces/roots')
    this.#authorize('fs.list')
    this.#requireV2(input.deviceId)
    return this.devices.getWorkspaceRoots(input.deviceId)
  }

  workspaceList(payload: unknown): { workspaces: ReturnType<DeviceService['listWorkspaces']> } {
    const input = parse(workspaceListSchema, payload, 'workspaces/list')
    this.#authorize('fs.list')
    this.#requireV2(input.deviceId)
    return { workspaces: this.devices.listWorkspaces(input.deviceId) }
  }

  /**
   * Resolve a remote path (`realpath` + dev/ino) and persist the workspace.
   *
   * A previously recorded workspace whose filesystem identity changed is
   * reported as `pathChanged` while the fresh identity is stored; the next
   * `agents/list` re-checks it on the node and may still answer `PATH_CHANGED`.
   */
  async workspaceSelect(payload: unknown): Promise<{
    workspace: WorkspaceDto
    canonicalPath: string
    rootId: string
    pathChanged: boolean
  }> {
    const input = parse(workspaceSelectSchema, payload, 'workspaces/select')
    this.#authorize('fs.list', { deviceId: input.deviceId })
    this.#requireV2(input.deviceId)
    const relay = this.#requireRelay()

    const resolved = await relay.query(input.deviceId, {
      op: 'workspace.resolve',
      path: input.path,
    })
    const existing = this.devices
      .listWorkspaces(input.deviceId)
      .find((workspace) => workspace.canonicalPath === resolved.canonicalPath)
    const pathChanged =
      existing !== undefined &&
      (existing.fsIdentity.dev !== resolved.fsIdentity.dev ||
        existing.fsIdentity.ino !== resolved.fsIdentity.ino)
    const workspace = this.devices.recordWorkspace({
      deviceId: input.deviceId,
      canonicalPath: resolved.canonicalPath,
      displayPath: input.path,
      rootId: resolved.rootId,
      fsIdentity: resolved.fsIdentity,
    })
    return {
      workspace,
      canonicalPath: resolved.canonicalPath,
      rootId: resolved.rootId,
      pathChanged,
    }
  }

  async fsList(payload: unknown): Promise<{
    canonicalPath: string
    parentPath: string | null
    entries: FsListEntry[]
    nextCursor?: string
  }> {
    const input = parse(fsListSchema, payload, 'fs/list')
    this.#authorize('fs.list', { deviceId: input.deviceId })
    this.#requireV2(input.deviceId)
    const relay = this.#requireRelay()
    const result = await relay.query(input.deviceId, {
      op: 'fs.list',
      path: input.path,
      showHidden: input.showHidden ?? false,
      limit: input.limit ?? 100,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    })
    return {
      canonicalPath: result.canonicalPath,
      parentPath: result.parentPath,
      entries: result.entries,
      ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
    }
  }

  // -------------------------------------------------------------------------
  // agent lifecycle (WP07 node capabilities, WP09b control surface)
  // -------------------------------------------------------------------------

  async agentList(payload: unknown): Promise<{
    agents: AgentSessionDto[]
    observedAt: string
    warnings: unknown[]
  }> {
    const input = parse(agentListSchema, payload, 'agents/sessions/list')
    this.#authorize('tty.view', { deviceId: input.deviceId })
    this.#requireV2(input.deviceId)
    this.#requireRelay()
    const workspace = this.#findWorkspace(input.deviceId, input.workspaceId)
    const result = await this.#loadAgents(input.deviceId, workspace)
    return {
      agents: result.agents,
      observedAt: result.observedAt,
      warnings: result.warnings,
    }
  }

  async agentCreate(payload: unknown): Promise<{
    operationId: string
    instanceId: string
    status: AgentOperationView['status']
  }> {
    const input = parse(agentCreateSchema, payload, 'agents/sessions/create')
    this.#authorize('tty.createShell', { deviceId: input.deviceId })
    this.#requireV2(input.deviceId)
    const relay = this.#requireRelay()
    const workspace = this.#findWorkspace(input.deviceId, input.workspaceId)
    const definition = this.#findAgentDefinition(input.deviceId, input.agentKind)
    const instanceId = newInstanceId()
    const operationId = newOperationId()
    const agentDefinitionId = agentIdSchema.parse(definition.id)
    const command: AgentCommandPayload = {
      operationId,
      requestKey: input.requestKey,
      requestHash: requestHash({
        endpoint: 'agents/sessions/create',
        deviceId: input.deviceId,
        workspaceId: input.workspaceId,
        agentKind: input.agentKind,
        agentDefinitionId,
        definitionRevision: definition.version,
      }),
      action: 'create',
      instanceId,
      agentDefinitionId,
      definitionRevision: definition.version,
      workspaceId: input.workspaceId,
      canonicalPath: workspace.canonicalPath,
      fsIdentity: workspace.fsIdentity,
      agentKind: input.agentKind,
      templateVersion: definition.version,
      releaseDigest: this.#releaseDigest(),
    }
    const operation = relay.sendAgentCommand(input.deviceId, command)
    return {
      operationId: operation.operationId,
      instanceId: operation.instanceId,
      status: operation.status,
    }
  }

  agentGet(payload: unknown): unknown {
    const input = parse(agentGetSchema, payload, 'agents/sessions/get')
    this.#authorize('device.view')
    const relay = this.#requireRelay()
    const operation = relay.getAgentOperation(input.operationId)
    if (operation === undefined) {
      throw new DeviceApiError('OPERATION_NOT_FOUND', 'agent operation does not exist', {
        operationId: input.operationId,
      })
    }
    return this.#overlayOperation(operation)
  }

  agentRename(payload: unknown): unknown {
    const input = parse(agentRenameSchema, payload, 'agents/sessions/rename')
    const session = this.agentSessions.getByInstance(input.instanceId)
    this.#authorize('tty.input', {
      deviceId: session?.deviceId ?? input.instanceId,
      ...(session === undefined ? {} : { streamId: session.streamId }),
    })
    this.#aliases.set(input.instanceId, input.displayName, principalActor(this.principal))
    const renamed = this.agentSessions.rename(input.instanceId, input.displayName)
    return {
      instanceId: input.instanceId,
      displayName: input.displayName,
      renamed: true,
      ...(renamed === undefined ? {} : { session: renamed }),
    }
  }

  agentTerminate(payload: unknown): {
    operationId: string
    instanceId: string
    status: AgentOperationView['status']
  } {
    const input = parse(agentTerminateSchema, payload, 'agents/sessions/terminate')
    const session = this.agentSessions.getByInstance(input.instanceId)
    if (session === undefined) {
      throw new DeviceApiError(
        'AGENT_INSTANCE_UNKNOWN',
        'instanceId is not a discovered managed session; refresh agents/list first',
        { instanceId: input.instanceId },
      )
    }
    this.#authorize('tty.terminate', {
      deviceId: session.deviceId,
      streamId: session.streamId,
    })
    this.#requireV2(session.deviceId)
    const relay = this.#requireRelay()
    const operationId = newOperationId()
    const command: AgentCommandPayload = {
      operationId,
      requestKey: input.requestKey,
      requestHash: requestHash({
        endpoint: 'agents/sessions/terminate',
        instanceId: input.instanceId,
        expectedGeneration: input.expectedGeneration,
      }),
      action: 'terminate',
      instanceId: input.instanceId,
      expectedGeneration: input.expectedGeneration,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    }
    const operation = relay.sendAgentCommand(session.deviceId, command)
    return {
      operationId: operation.operationId,
      instanceId: operation.instanceId,
      status: operation.status,
    }
  }

  // -------------------------------------------------------------------------
  // discovery resolution for tty attach (WP10)
  // -------------------------------------------------------------------------

  /**
   * Resolve an opaque `agentSessionId` to its discovery DTO.
   *
   * The cached `agents/list` answer is preferred; a miss re-lists the requested
   * workspace (or every recent workspace on the device) so a control restart
   * does not require an explicit refresh before attach.
   */
  async resolveAgentSession(input: {
    deviceId: string
    agentSessionId: string
    workspaceId?: string
  }): Promise<AgentSessionDto | undefined> {
    const cached = this.agentSessions.get(input.agentSessionId)
    if (
      cached !== undefined &&
      (input.workspaceId === undefined || cached.workspaceId === input.workspaceId)
    ) {
      return cached
    }
    this.#authorize('tty.view', { deviceId: input.deviceId })
    this.#requireV2(input.deviceId)
    const workspaces = this.devices
      .listWorkspaces(input.deviceId)
      .filter((workspace) => input.workspaceId === undefined || workspace.id === input.workspaceId)
    let lastError: unknown
    for (const workspace of workspaces) {
      try {
        const result = await this.#loadAgents(input.deviceId, workspace)
        const found = result.agents.find((session) => session.id === input.agentSessionId)
        if (found !== undefined) return found
      } catch (error) {
        lastError = error
      }
    }
    if (lastError !== undefined) throw lastError
    return undefined
  }

  #requireRelay(): DeviceRelayPort {
    if (this.#relay === undefined) {
      throw new DeviceApiError(
        'TRANSPORT_UNSUPPORTED',
        'device query relay is not mounted; this surface requires the v2 transport',
        {},
      )
    }
    return this.#relay
  }

  #findWorkspace(deviceId: string, workspaceId: string): WorkspaceDto {
    const workspace = this.devices
      .listWorkspaces(deviceId)
      .find((candidate) => candidate.id === workspaceId)
    if (workspace === undefined) {
      throw new DeviceApiError('WORKSPACE_NOT_FOUND', 'workspace is not registered on the device', {
        deviceId,
        workspaceId,
      })
    }
    return workspace
  }

  #findAgentDefinition(deviceId: string, kind: 'claude' | 'codex'): AgentDefinitionView {
    const definitions = (this.#agents?.listDefinitions({ deviceId }) ?? []).filter(
      (definition) => definition.runtime === 'tty',
    )
    if (definitions.length === 0) {
      throw new DeviceApiError(
        'AGENT_DEFINITION_NOT_FOUND',
        'no tty AgentDefinition is registered for this device',
        { deviceId },
      )
    }
    return (
      definitions.find((definition) => definition.name.toLowerCase().includes(kind)) ??
      (definitions[definitions.length - 1] as AgentDefinitionView)
    )
  }

  async #loadAgents(
    deviceId: string,
    workspace: WorkspaceDto,
  ): Promise<{
    agents: AgentSessionDto[]
    observedAt: string
    warnings: unknown[]
  }> {
    const relay = this.#requireRelay()
    const result = await relay.query(deviceId, {
      op: 'agents.list',
      workspaceId: workspace.id,
      canonicalPath: workspace.canonicalPath,
      fsIdentity: workspace.fsIdentity,
    })
    const aliases = this.#aliases.list()
    const agents = result.sessions.map((session) => {
      const displayName =
        session.instanceId === undefined ? undefined : aliases.get(session.instanceId)
      const projected =
        displayName === undefined ? session : { ...session, displayName }
      this.agentSessions.remember(projected)
      return projected
    })
    return {
      agents,
      observedAt: result.observedAt,
      warnings: result.warnings,
    }
  }

  #overlayOperation(operation: AgentOperationView): AgentOperationView {
    const session = operation.session
    if (session?.instanceId === undefined) return operation
    const displayName = this.#aliases.get(session.instanceId)
    if (displayName === undefined) return operation
    return { ...operation, session: { ...session, displayName } }
  }

  #loadManifest(): ToolchainManifest | undefined {
    return this.#registry().defaultManifest()
  }

  /** Resolve WP05's release inventory once; an absent release fails soft. */
  #registry(): ToolchainRegistry {
    if (this.#toolchain !== undefined) return this.#toolchain
    if (this.#providedToolchain !== undefined) {
      this.#toolchain = this.#providedToolchain
      return this.#toolchain
    }
    const directory = this.devices.config.sshReleaseDir
    if (!this.#manifestLoaded) {
      this.#manifestLoaded = true
      if (directory !== undefined) {
        try {
          this.#toolchain = new ToolchainRegistry({ directory })
        } catch {
          // An unreadable/absent release is not an enrollment blocker; the
          // synthetic default manifest id keeps the API usable.
          this.#toolchain = new ToolchainRegistry()
        }
      } else {
        this.#toolchain = new ToolchainRegistry()
      }
    }
    return this.#toolchain ?? new ToolchainRegistry()
  }

  #defaultToolchainManifestId(): string {
    return this.#loadManifest()?.id ?? DEFAULT_TOOLCHAIN_MANIFEST_ID
  }

  #releaseDigest(): string {
    return this.#loadManifest()?.releaseDigest ?? DEFAULT_RELEASE_DIGEST
  }

  /** Reserved opaque discovery id (WP07) kept in the API shape. */
  agentSession(payload: unknown): never {
    parse(agentSessionSchema, payload, 'agents/sessions/session')
    this.#authorize('tty.view')
    throw new DeviceApiError(
      'NOT_IMPLEMENTED',
      'agent session discovery waits for WP07',
      { endpoint: 'agents/sessions/session' },
    )
  }
}

/** Structural interface the RPC dispatcher consumes. */
export type DeviceApiPort = Pick<
  DeviceApiService,
  | 'sshTargets'
  | 'list'
  | 'get'
  | 'enroll'
  | 'enrollRef'
  | 'credentialsSet'
  | 'credentialsClear'
  | 'manifests'
  | 'approve'
  | 'reject'
  | 'revoke'
  | 'deploymentGet'
  | 'deploymentRetry'
  | 'deploymentUpgrade'
  | 'deploymentRollback'
  | 'deploymentUninstall'
  | 'rotateIdentity'
  | 'metrics'
  | 'toolsStatus'
  | 'workspaceRoots'
  | 'workspaceList'
  | 'workspaceSelect'
  | 'fsList'
  | 'agentList'
  | 'agentCreate'
  | 'agentGet'
  | 'agentRename'
  | 'agentTerminate'
>
