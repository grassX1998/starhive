/**
 * Shared types and in-memory helpers for the device governance API surface.
 *
 * This leaf module owns no endpoint handling: it only declares the structural
 * ports the dispatcher and the domain handlers exchange, plus the
 * `AgentSessionDirectory` discovery projection and the stable API failure.
 *
 * @module @starhive/control/devices/api/types
 */
import type {
  AgentCommandPayload,
  AgentSessionDto,
  Principal,
} from '@starhive/contracts'
import type { PolicyService } from '../../core/policy/index.js'
import type {
  AgentOperationView,
  DeviceQueryRequest,
  DeviceQuerySuccessFor,
  RelayedQueryOp,
} from '../../transport/index.js'
import type { AgentAliasStore } from '../agent-metadata.js'
import type { PublishedManifestInventory } from '../release-catalog.js'
import type { DeviceService } from '../service.js'

/** Fallback manifest id while WP05's toolchain registry is not yet mounted. */
export const DEFAULT_TOOLCHAIN_MANIFEST_ID = 'default'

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
  /** Published-release picker rows (test/CLI seam). */
  readonly inventory?: () => PublishedManifestInventory
}
