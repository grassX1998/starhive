/**
 * Shared types for the `starhive-api` dispatcher.
 *
 * Route factories depend on this module; it never imports the façade
 * (`../handlers.ts`) or any route factory, so the dependency direction stays
 * one-way (types → schemas/errors → domain routes → façade).
 */
import type { Principal } from '@starhive/contracts'
import type { AgentsService } from '../../agents/index.js'
import type { DeviceApiPort, DeviceService } from '../../devices/index.js'
import type { DshKitService } from '../../core/dshkit/index.js'
import type { FlowService } from '../../flow/index.js'
import type { MemoryService } from '../../memory/index.js'
import type { ReviewService } from '../../review/index.js'
import type { SessionsMgmtService } from '../../sessions-mgmt/index.js'
import type { StoreService } from '../../core/store/index.js'
import type { ScenarioService } from '../../scenarios/index.js'
import type { TaskService } from '../../tasks/index.js'
import type { TodoService } from '../../todo/index.js'
import type { VaultService } from '../../vaultsvc/index.js'
import type { EnrollmentAdminPort } from '../enrollment.js'
import type { GatewayApiPort } from '../gateways.js'
import type { TtyApiService } from '../tty.js'

/** Endpoint names; the web client mirrors this union in `src/api/client.ts`. */
export const STARHIVE_API_CHANNEL = '/starhive'

/** One RPC failure shape (matches ConnectionRpcFailure). */
export interface StarhiveApiFailure {
  readonly code: string
  readonly message: string
  readonly details: Record<string, unknown>
  /**
   * HTTP status for this failure, when the thrown error carries one (e.g.
   * `ClockUnsafeError.status = 503`). Omitted for ordinary adapter errors so
   * their legacy RPC envelope stays HTTP 200.
   */
  readonly status?: number
}

/** One RPC result shape (matches ConnectionRpcResult). */
export type StarhiveApiResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: StarhiveApiFailure }

/** Domain services the adapter reads; structural so tests can pass stubs. */
export interface StarhiveApiDeps {
  readonly devices: Pick<DeviceService, 'list' | 'get' | 'getMetrics'>
  /**
   * Device governance surface (enrollment/approval/deployment/workspace/agent
   * placeholders). Optional so adapter tests can omit it; production mounts it.
   */
  readonly deviceOps?: DeviceApiPort
  readonly agents: Pick<
    AgentsService,
    | 'listDefinitions'
    | 'listConversations'
    | 'getConversation'
    | 'getDefinition'
    | 'openConversation'
    | 'rename'
  >
  readonly tasks: Pick<TaskService, 'submit' | 'get' | 'list' | 'requestCancel' | 'resolve'>
  readonly scenarios: Pick<
    ScenarioService,
    | 'listScenarios'
    | 'getScenario'
    | 'upsertScenario'
    | 'deleteScenario'
    | 'listProjects'
    | 'upsertProject'
    | 'deleteProject'
    | 'registerResource'
    | 'listResources'
  >
  readonly todo: Pick<
    TodoService,
    'list' | 'get' | 'propose' | 'decide' | 'dispatchTodo'
  >
  readonly flow: Pick<
    FlowService,
    | 'publishDefinition'
    | 'getDefinition'
    | 'listDefinitions'
    | 'listDefinitionVersions'
    | 'deleteDefinition'
    | 'start'
    | 'getRun'
    | 'listRuns'
    | 'listTriggers'
    | 'fireTrigger'
  >
  readonly review?: Pick<ReviewService, 'configure' | 'list' | 'listResults'>
  /**
   * Session-management metadata (docs/21 §1.3). Optional so the adapter stays
   * usable in tests that only exercise other domains; the plugin injects it.
   */
  readonly sessionsMgmt?: Pick<
    SessionsMgmtService,
    | 'listProjects'
    | 'upsertProject'
    | 'deleteProject'
    | 'setProject'
    | 'listManaged'
    | 'recordClockReset'
  >
  readonly memory?: Pick<
    MemoryService,
    | 'listFacts'
    | 'getFact'
    | 'confirmCandidate'
    | 'rejectCandidate'
    | 'supersedeFact'
    | 'rebuildIndex'
    | 'listCandidates'
    | 'extractFromArchive'
    | 'listWatermarks'
  >
  readonly store: Pick<StoreService, 'listAudit'>
  readonly dshkit: Pick<DshKitService, 'readTranscript'>
  readonly vault: Pick<
    VaultService,
    'unlock' | 'lock' | 'status' | 'put' | 'list' | 'listGrants' | 'issue' | 'revoke' | 'useProxy'
  >
  readonly tty?: TtyApiService
  /**
   * Enrollment ticket management (gateway-plan §3, WP04b). Optional so adapter
   * tests stay small; production mounts it only when the bootstrap listener is
   * assembled.
   */
  readonly enrollmentAdmin?: EnrollmentAdminPort
  /**
   * Gateway management (gateway-plan §4, WP11). Optional so adapter tests stay
   * small; the default profile always mounts the gateways domain.
   */
  readonly gateways?: GatewayApiPort
}

/** Options fixed when the plugin applies. */
export interface StarhiveApiOptions {
  /** The M1 single web user principal resolved by core-policy. */
  readonly principal: Principal
  /**
   * Explicit origins allowed to reach the management surface through a
   * URL-rewriting carrier (DSH rewrites to `http://dsh.internal`). Absent or
   * empty keeps the strict same-origin fence.
   */
  readonly trustedOrigins?: readonly string[]
}

/** Per-request facts the dispatcher may use (never durable state). */
export interface StarhiveApiRequestContext {
  /** The real `Origin` request header, before any carrier URL rewrite. */
  readonly origin?: string
}

/** Handler signature accepted by `connection.rpc.handle`. */
export type StarhiveApiHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  peer: unknown,
  context?: StarhiveApiRequestContext,
) => Promise<StarhiveApiResult>

/** One endpoint implementation inside a route factory. */
export type RouteHandler = (
  payload: unknown,
  signal: AbortSignal,
  context: StarhiveApiRequestContext,
) => unknown | Promise<unknown>

/** Endpoint name → implementation. */
export type RouteTable = Record<string, RouteHandler>

/** Facts fixed once per dispatcher and shared by every route factory. */
export interface HandlerScope {
  readonly deps: StarhiveApiDeps
  readonly options: StarhiveApiOptions
  readonly principal: Principal
}
