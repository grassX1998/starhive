/**
 * Managed agent lifecycle and discovery resolution (`agents/*` endpoints).
 *
 * @module @starhive/control/devices/api/agent-sessions
 */
import {
  agentIdSchema,
  type AgentCommandPayload,
  type AgentSessionDto,
  type Principal,
  type WorkspaceDto,
} from '@starhive/contracts'
import { principalActor } from '../../core/policy/index.js'
import type { AgentOperationView } from '../../transport/index.js'
import type { AgentAliasStore } from '../agent-metadata.js'
import type { PublishedManifestInventory } from '../release-catalog.js'
import { newOperationId, type DeviceService } from '../service.js'
import { findWorkspace, requireRelay, requireV2, type Authorize } from './access.js'
import {
  agentCreateSchema,
  agentGetSchema,
  agentListSchema,
  agentRenameSchema,
  agentSessionSchema,
  agentTerminateSchema,
  newInstanceId,
  parse,
  requestHash,
} from './schemas.js'
import {
  DeviceApiError,
  type AgentDefinitionDirectory,
  type AgentDefinitionView,
  type AgentSessionDirectory,
  type DeviceRelayPort,
} from './types.js'

export interface AgentTtyDeps {
  readonly devices: DeviceService
  readonly principal: Principal
  readonly relay: DeviceRelayPort | undefined
  readonly agents: AgentDefinitionDirectory | undefined
  readonly agentSessions: AgentSessionDirectory
  readonly aliases: AgentAliasStore
  readonly inventory: (() => PublishedManifestInventory) | undefined
  readonly authorize: Authorize
}

export async function agentList(deps: AgentTtyDeps, payload: unknown): Promise<{
  agents: AgentSessionDto[]
  observedAt: string
  warnings: unknown[]
}> {
  const input = parse(agentListSchema, payload, 'agents/sessions/list')
  deps.authorize('tty.view', { deviceId: input.deviceId })
  requireV2(deps.devices, input.deviceId)
  requireRelay(deps.relay)
  const workspace = findWorkspace(deps.devices, input.deviceId, input.workspaceId)
  const result = await loadAgents(deps, input.deviceId, workspace)
  return {
    agents: result.agents,
    observedAt: result.observedAt,
    warnings: result.warnings,
  }
}

export async function agentCreate(deps: AgentTtyDeps, payload: unknown): Promise<{
  operationId: string
  instanceId: string
  status: AgentOperationView['status']
}> {
  const input = parse(agentCreateSchema, payload, 'agents/sessions/create')
  deps.authorize('tty.createShell', { deviceId: input.deviceId })
  requireV2(deps.devices, input.deviceId)
  const relay = requireRelay(deps.relay)
  const workspace = findWorkspace(deps.devices, input.deviceId, input.workspaceId)
  const definition = findAgentDefinition(deps.agents, input.deviceId, input.agentKind)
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
    releaseDigest: releaseDigest(deps.inventory),
  }
  const operation = relay.sendAgentCommand(input.deviceId, command)
  return {
    operationId: operation.operationId,
    instanceId: operation.instanceId,
    status: operation.status,
  }
}

export function agentGet(deps: AgentTtyDeps, payload: unknown): unknown {
  const input = parse(agentGetSchema, payload, 'agents/sessions/get')
  deps.authorize('device.view')
  const relay = requireRelay(deps.relay)
  const operation = relay.getAgentOperation(input.operationId)
  if (operation === undefined) {
    throw new DeviceApiError('OPERATION_NOT_FOUND', 'agent operation does not exist', {
      operationId: input.operationId,
    })
  }
  return overlayOperation(deps.aliases, operation)
}

export function agentRename(deps: AgentTtyDeps, payload: unknown): unknown {
  const input = parse(agentRenameSchema, payload, 'agents/sessions/rename')
  const session = deps.agentSessions.getByInstance(input.instanceId)
  deps.authorize('tty.input', {
    deviceId: session?.deviceId ?? input.instanceId,
    ...(session === undefined ? {} : { streamId: session.streamId }),
  })
  deps.aliases.set(input.instanceId, input.displayName, principalActor(deps.principal))
  const renamed = deps.agentSessions.rename(input.instanceId, input.displayName)
  return {
    instanceId: input.instanceId,
    displayName: input.displayName,
    renamed: true,
    ...(renamed === undefined ? {} : { session: renamed }),
  }
}

export function agentTerminate(deps: AgentTtyDeps, payload: unknown): {
  operationId: string
  instanceId: string
  status: AgentOperationView['status']
} {
  const input = parse(agentTerminateSchema, payload, 'agents/sessions/terminate')
  const session = deps.agentSessions.getByInstance(input.instanceId)
  if (session === undefined) {
    throw new DeviceApiError(
      'AGENT_INSTANCE_UNKNOWN',
      'instanceId is not a discovered managed session; refresh agents/list first',
      { instanceId: input.instanceId },
    )
  }
  deps.authorize('tty.terminate', {
    deviceId: session.deviceId,
    streamId: session.streamId,
  })
  requireV2(deps.devices, session.deviceId)
  const relay = requireRelay(deps.relay)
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

/**
 * Resolve an opaque `agentSessionId` to its discovery DTO.
 *
 * The cached `agents/list` answer is preferred; a miss re-lists the requested
 * workspace (or every recent workspace on the device) so a control restart
 * does not require an explicit refresh before attach.
 */
export async function resolveAgentSession(
  deps: AgentTtyDeps,
  input: {
    deviceId: string
    agentSessionId: string
    workspaceId?: string
  },
): Promise<AgentSessionDto | undefined> {
  const cached = deps.agentSessions.get(input.agentSessionId)
  if (
    cached !== undefined &&
    (input.workspaceId === undefined || cached.workspaceId === input.workspaceId)
  ) {
    return cached
  }
  deps.authorize('tty.view', { deviceId: input.deviceId })
  requireV2(deps.devices, input.deviceId)
  const workspaces = deps.devices
    .listWorkspaces(input.deviceId)
    .filter((workspace) => input.workspaceId === undefined || workspace.id === input.workspaceId)
  let lastError: unknown
  for (const workspace of workspaces) {
    try {
      const result = await loadAgents(deps, input.deviceId, workspace)
      const found = result.agents.find((session) => session.id === input.agentSessionId)
      if (found !== undefined) return found
    } catch (error) {
      lastError = error
    }
  }
  if (lastError !== undefined) throw lastError
  return undefined
}

/** Reserved opaque discovery id (WP07) kept in the API shape. */
export function agentSession(deps: AgentTtyDeps, payload: unknown): never {
  parse(agentSessionSchema, payload, 'agents/sessions/session')
  deps.authorize('tty.view')
  throw new DeviceApiError(
    'NOT_IMPLEMENTED',
    'agent session discovery waits for WP07',
    { endpoint: 'agents/sessions/session' },
  )
}

function findAgentDefinition(
  agents: AgentDefinitionDirectory | undefined,
  deviceId: string,
  kind: 'claude' | 'codex',
): AgentDefinitionView {
  const definitions = (agents?.listDefinitions({ deviceId }) ?? []).filter(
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

async function loadAgents(
  deps: AgentTtyDeps,
  deviceId: string,
  workspace: WorkspaceDto,
): Promise<{
  agents: AgentSessionDto[]
  observedAt: string
  warnings: unknown[]
}> {
  const relay = requireRelay(deps.relay)
  const result = await relay.query(deviceId, {
    op: 'agents.list',
    workspaceId: workspace.id,
    canonicalPath: workspace.canonicalPath,
    fsIdentity: workspace.fsIdentity,
  })
  const aliases = deps.aliases.list()
  const agents = result.sessions.map((session) => {
    const displayName =
      session.instanceId === undefined ? undefined : aliases.get(session.instanceId)
    const projected =
      displayName === undefined ? session : { ...session, displayName }
    deps.agentSessions.remember(projected)
    return projected
  })
  return {
    agents,
    observedAt: result.observedAt,
    warnings: result.warnings,
  }
}

function overlayOperation(
  aliases: AgentAliasStore,
  operation: AgentOperationView,
): AgentOperationView {
  const session = operation.session
  if (session?.instanceId === undefined) return operation
  const displayName = aliases.get(session.instanceId)
  if (displayName === undefined) return operation
  return { ...operation, session: { ...session, displayName } }
}

function releaseDigest(inventory: (() => PublishedManifestInventory) | undefined): string {
  return inventory?.().manifests[0]?.releaseDigest ?? '0'.repeat(64)
}
