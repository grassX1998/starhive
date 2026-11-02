/**
 * Device governance API surface (oracle-plan §4, WP08).
 *
 * This service owns the control-side rules the dispatcher must not know:
 * policy actions for the governance/fs/agent endpoints, request-hash derivation
 * for idempotent operations, durable agent-command relay, and the discovery
 * projection shared with tty attach. Only the opaque `agents/<id>/session`
 * lookup remains reserved (agent discovery uses the typed endpoints).
 *
 * The dispatcher in `api/handlers.ts` only parses the RPC envelope and forwards
 * here; this module validates each endpoint payload with strict zod schemas and
 * rejects policy denials with their stable `POLICY_*` code.
 *
 * The endpoint implementation is split into leaf modules under `./api/`; this
 * class stays the assembly point that holds the shared discovery projection and
 * alias store.
 *
 * @module @starhive/control/devices/api
 */
import type {
  AgentSessionDto,
  Principal,
  ToolStatus,
  WorkspaceDto,
  FsListEntry,
} from '@starhive/contracts'
import type { PolicyService } from '../core/policy/index.js'
import type { AgentOperationView } from '../transport/index.js'
import { AgentAliasStore } from './agent-metadata.js'
import type { PublishedManifestInventory } from './release-catalog.js'
import type { DeviceService } from './service.js'
import { createAuthorize, type Authorize } from './api/access.js'
import * as agentTty from './api/agent-sessions.js'
import * as governance from './api/governance.js'
import * as lifecycle from './api/lifecycle.js'
import * as queries from './api/queries.js'
import * as workspaces from './api/workspaces.js'
import {
  AgentSessionDirectory,
  DEFAULT_TOOLCHAIN_MANIFEST_ID,
  type AgentDefinitionDirectory,
  type DeviceApiOptions,
  type DeviceRelayPort,
} from './api/types.js'

export { AgentSessionDirectory, DEFAULT_TOOLCHAIN_MANIFEST_ID, DeviceApiError } from './api/types.js'
export type {
  AgentDefinitionDirectory,
  AgentDefinitionView,
  DeviceApiOptions,
  DeviceRelayPort,
} from './api/types.js'

export class DeviceApiService {
  readonly devices: DeviceService
  readonly policy: PolicyService
  readonly principal: Principal
  /** Discovery projection shared with the tty attach surface. */
  readonly agentSessions: AgentSessionDirectory

  readonly #relay: DeviceRelayPort | undefined
  readonly #agents: AgentDefinitionDirectory | undefined
  readonly #aliases: AgentAliasStore
  readonly #authorize: Authorize

  readonly #inventory: (() => PublishedManifestInventory) | undefined

  constructor(options: DeviceApiOptions) {
    this.devices = options.devices
    this.policy = options.policy
    this.principal = options.principal
    this.#relay = options.relay
    this.#agents = options.agents
    this.agentSessions = options.agentSessions ?? new AgentSessionDirectory()
    this.#aliases = options.aliases ?? new AgentAliasStore({ store: options.devices.store })
    this.#inventory = options.inventory
    this.#authorize = createAuthorize(options.policy, options.principal)
  }

  // -------------------------------------------------------------------------
  // enrolment / approval
  // -------------------------------------------------------------------------

  list(payload: unknown): unknown {
    return governance.list(
      { devices: this.devices, authorize: this.#authorize, inventory: this.#inventory },
      payload,
    )
  }

  get(payload: unknown): unknown {
    return governance.get(
      { devices: this.devices, authorize: this.#authorize, inventory: this.#inventory },
      payload,
    )
  }

  /** Published release rows the upgrade/enrollment pickers may choose. */
  manifests(payload: unknown): PublishedManifestInventory {
    return governance.manifests(
      { devices: this.devices, authorize: this.#authorize, inventory: this.#inventory },
      payload,
    )
  }

  approve(payload: unknown): unknown {
    return governance.approve(
      { devices: this.devices, authorize: this.#authorize, inventory: this.#inventory },
      payload,
    )
  }

  reject(payload: unknown): unknown {
    return governance.reject(
      { devices: this.devices, authorize: this.#authorize, inventory: this.#inventory },
      payload,
    )
  }

  revoke(payload: unknown): unknown {
    return governance.revoke(
      { devices: this.devices, authorize: this.#authorize, inventory: this.#inventory },
      payload,
    )
  }

  // -------------------------------------------------------------------------
  // deployments
  // -------------------------------------------------------------------------

  deploymentGet(payload: unknown): unknown {
    return lifecycle.deploymentGet(
      { devices: this.devices, authorize: this.#authorize },
      payload,
    )
  }

  deploymentRetry(payload: unknown): unknown {
    return lifecycle.deploymentRetry(
      { devices: this.devices, authorize: this.#authorize },
      payload,
    )
  }

  deploymentUpgrade(payload: unknown): unknown {
    return lifecycle.deploymentUpgrade(
      { devices: this.devices, authorize: this.#authorize },
      payload,
    )
  }

  deploymentRollback(payload: unknown): unknown {
    return lifecycle.deploymentRollback(
      { devices: this.devices, authorize: this.#authorize },
      payload,
    )
  }

  deploymentUninstall(payload: unknown): unknown {
    return lifecycle.deploymentUninstall(
      { devices: this.devices, authorize: this.#authorize },
      payload,
    )
  }

  rotateIdentity(payload: unknown): unknown {
    return lifecycle.rotateIdentity(
      { devices: this.devices, authorize: this.#authorize },
      payload,
    )
  }

  // -------------------------------------------------------------------------
  // read surfaces
  // -------------------------------------------------------------------------

  metrics(payload: unknown): unknown {
    return queries.metrics({ devices: this.devices, authorize: this.#authorize }, payload)
  }

  toolsStatus(payload: unknown): { tools: ToolStatus[]; refreshed: boolean } {
    return queries.toolsStatus({ devices: this.devices, authorize: this.#authorize }, payload)
  }

  workspaceRoots(payload: unknown): unknown {
    return workspaces.workspaceRoots(
      { devices: this.devices, relay: this.#relay, authorize: this.#authorize },
      payload,
    )
  }

  workspaceList(payload: unknown): { workspaces: ReturnType<DeviceService['listWorkspaces']> } {
    return workspaces.workspaceList(
      { devices: this.devices, relay: this.#relay, authorize: this.#authorize },
      payload,
    )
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
    return workspaces.workspaceSelect(
      { devices: this.devices, relay: this.#relay, authorize: this.#authorize },
      payload,
    )
  }

  async fsList(payload: unknown): Promise<{
    canonicalPath: string
    parentPath: string | null
    entries: FsListEntry[]
    nextCursor?: string
  }> {
    return workspaces.fsList(
      { devices: this.devices, relay: this.#relay, authorize: this.#authorize },
      payload,
    )
  }

  // -------------------------------------------------------------------------
  // agent lifecycle (WP07 node capabilities, WP09b control surface)
  // -------------------------------------------------------------------------

  async agentList(payload: unknown): Promise<{
    agents: AgentSessionDto[]
    observedAt: string
    warnings: unknown[]
  }> {
    return agentTty.agentList(this.#agentDeps(), payload)
  }

  async agentCreate(payload: unknown): Promise<{
    operationId: string
    instanceId: string
    status: AgentOperationView['status']
  }> {
    return agentTty.agentCreate(this.#agentDeps(), payload)
  }

  agentGet(payload: unknown): unknown {
    return agentTty.agentGet(this.#agentDeps(), payload)
  }

  agentRename(payload: unknown): unknown {
    return agentTty.agentRename(this.#agentDeps(), payload)
  }

  agentTerminate(payload: unknown): {
    operationId: string
    instanceId: string
    status: AgentOperationView['status']
  } {
    return agentTty.agentTerminate(this.#agentDeps(), payload)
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
    return agentTty.resolveAgentSession(this.#agentDeps(), input)
  }

  #agentDeps(): agentTty.AgentTtyDeps {
    return {
      devices: this.devices,
      principal: this.principal,
      relay: this.#relay,
      agents: this.#agents,
      agentSessions: this.agentSessions,
      aliases: this.#aliases,
      inventory: this.#inventory,
      authorize: this.#authorize,
    }
  }

  #defaultToolchainManifestId(): string {
    return this.#inventory?.().defaultId ?? DEFAULT_TOOLCHAIN_MANIFEST_ID
  }

  /** Reserved opaque discovery id (WP07) kept in the API shape. */
  agentSession(payload: unknown): never {
    return agentTty.agentSession(this.#agentDeps(), payload)
  }
}

/** Structural interface the RPC dispatcher consumes. */
export type DeviceApiPort = Pick<
  DeviceApiService,
  | 'list'
  | 'get'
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
