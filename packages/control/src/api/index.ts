/**
 * `starhive-api` — control's thin web-facing RPC bridge (M1).
 *
 * It registers one authenticated Connection Fetch route (`/api/starhive`)
 * whose endpoints validate contracts input and forward to the domain services.
 * It owns no state and no business rules; removing the plugin removes the whole
 * web command surface (docs/21 §1.3).
 *
 * Transport shape (source evidence in `packages/web/README.md`):
 *   - the browser calls `ctx.connection.rpc.call('/api', 'starhive', payload)`,
 *     which POSTs `{type:'client-request', rpcId, method:'starhive', payload}`
 *     to `/api/starhive`;
 *   - this plugin owns that exact path through Connection's public
 *     `HostConnectionFetch.register` (`dsh-client-connection/lib/types/rpc.d.ts`),
 *     the same registry Connection composes under `/api`. Exact Fetch routes
 *     admit only the owner Peer, which is the M1 browser principal.
 *
 * Why not `ctx.connection.rpc.handle(channel, handler)`? In DSH 6.4.4 that
 * registry resolves `webServer` through the **providing service's** fiber
 * (`ctx[symbols.shadow]` anchor), so an external plugin cannot register a
 * channel even when it injects `webServer` itself. The exact Fetch route is the
 * supported sibling mechanism and needs no `webServer` access.
 *
 * Principal note (M1): browser Peers carry `{ kind: 'owner' }` and no per-user
 * token (`dsh-client-connection/lib/types/client/index.d.ts`,
 * `dsh-typert-protocol/lib/types/types.d.ts:363-391`). The bridge therefore
 * resolves one configured web user at apply time: with `webUserToken` it calls
 * `policy.authenticate('web_user', { token })`; otherwise it uses the
 * configured `webUserId` directly. Multi-user credentials are out of M1 scope.
 *
 * @module @starhive/control/api
 */
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Principal } from '@starhive/contracts'
import type { AgentsService } from '../agents/index.js'
import type { DshKitService } from '../core/dshkit/index.js'
import type { PolicyService } from '../core/policy/index.js'
import type { StoreService } from '../core/store/index.js'
import {
  AgentSessionDirectory,
  DEFAULT_TOOLCHAIN_MANIFEST_ID,
  DeviceApiService,
  artifactsManifestInventory,
  type PublishedReleaseSource,
} from '../devices/index.js'
import type { DeviceService } from '../devices/index.js'
import type { FlowService } from '../flow/index.js'
import type { MemoryService } from '../memory/index.js'
import type { ReviewService } from '../review/index.js'
import type { ScenarioService } from '../scenarios/index.js'
import type { SessionsMgmtService } from '../sessions-mgmt/index.js'
import type { TaskService } from '../tasks/index.js'
import type { TodoService } from '../todo/index.js'
import { DeviceRelayService, type TransportService } from '../transport/index.js'
import { VaultService } from '../vaultsvc/index.js'
import { openGatewaysRepository } from '../gateways/instance.js'
import type { GatewayService } from '../gateways/index.js'
import {
  createEnrollmentRevealFetch,
  EnrollmentAdminService,
  ENROLLMENT_REVEAL_PATH,
  openEnrollmentAdminRepository,
} from './enrollment.js'
import { GatewayApiService } from './gateways.js'
import {
  createStarhiveApiHandler,
  type StarhiveApiHandler,
  type StarhiveApiResult,
} from './handlers.js'
import { TtyApiService } from './tty.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-api'

/** The bridge activates only where the Connection host half is mounted. */
export const inject = [
  'connection',
  'starhive.store',
  'starhive.policy',
  'starhive.dshkit',
  'starhive.devices',
  'starhive.tasks',
  'starhive.agents',
  'starhive.scenarios',
  'starhive.todo',
  'starhive.flow',
  'starhive.review',
  'starhive.memory',
  'starhive.sessions-mgmt',
  'starhive.vault',
  'starhive.transport',
  'starhive.gateways',
]

/** Exact Fetch route owned by this plugin below Connection's `/api` mount. */
export const STARHIVE_API_PATH = '/api/starhive'

/** Client envelope channel/endpoint (mirrors `src/api/client.ts`). */
export const STARHIVE_API_CHANNEL = '/api'
export const STARHIVE_API_ENDPOINT = 'starhive'

/** Enrollment origin policy shared by the RPC dispatcher and reveal route. */
export interface EnrollmentApiConfig {
  /**
   * Explicit management origins accepted as trusted even when a carrier
   * rewrites the request URL (DSH rewrites it to `http://dsh.internal`).
   * Keep empty unless the deployment deliberately accepts that entry.
   */
  trustedOrigins?: string[]
}

/** Plugin config: the M1 single web-user principal. */
export interface Config {
  /** Principal userId used when no token is configured. */
  webUserId?: string
  /** Optional policy static token; when present it is authenticated at apply. */
  webUserToken?: string
  /** Enrollment-origin allowlist; never implies a general private-net trust. */
  enrollment?: EnrollmentApiConfig
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  webUserId: Schema.string().default('web').description('M1 single web user id'),
  webUserToken: Schema.string()
    .required(false)
    .description('policy static token; authenticates webUserId at apply time'),
  enrollment: Schema.object({
    trustedOrigins: Schema.array(Schema.string())
      .default([])
      .description('explicit origins trusted for enrollment reveal behind a URL-rewriting carrier'),
  }).default({ trustedOrigins: [] }),
})

/** Structural slice of the Host Connection service this plugin uses. */
interface ConnectionHostLike {
  readonly fetch: {
    register(route: {
      readonly path: string
      readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
      readonly requestBody: 'buffered' | 'streaming'
      readonly fetch: (request: Request) => Promise<Response>
    }): () => Promise<void>
  }
}

/** The Connection client-request envelope this route consumes. */
const clientRequestEnvelopeSchema = z.object({
  type: z.literal('client-request'),
  rpcId: z.string(),
  method: z.string(),
  payload: z.unknown(),
})

/** Inner payload selected by the web wrapper. */
const apiCallSchema = z
  .object({
    endpoint: z.string().min(1),
    payload: z.unknown().optional(),
  })
  .strict()

function get<T>(ctx: Context, serviceName: string): T {
  const service = ctx.get(serviceName) as T | undefined
  if (service === undefined) {
    throw new Error(`starhive-api requires the "${serviceName}" service`)
  }
  return service
}

/** Resolve the single M1 web principal (token path records a policy audit). */
function resolvePrincipal(policy: PolicyService, config: Config): Principal {
  const userId = config.webUserId ?? 'web'
  if (config.webUserToken !== undefined) {
    return policy.authenticate('web_user', { token: config.webUserToken })
  }
  return { kind: 'web_user', userId }
}

function serverResponse(rpcId: string, result: StarhiveApiResult): Response {
  const status = result.ok ? 200 : (result.error.status ?? 200)
  return Response.json({ type: 'server-response', rpcId, result }, { status })
}

/** Build the Fetch handler for one already-fixed dispatcher. */
export function createRouteFetch(handler: StarhiveApiHandler): (request: Request) => Promise<Response> {
  return async (request) => {
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return Response.json(
        { type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'invalid_request', message: 'body is not JSON', details: {} } } },
        { status: 400 },
      )
    }
    const envelope = clientRequestEnvelopeSchema.safeParse(raw)
    if (!envelope.success || envelope.data.method !== STARHIVE_API_ENDPOINT) {
      return Response.json(
        { type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'invalid_request', message: 'invalid client-request envelope', details: {} } } },
        { status: 400 },
      )
    }
    const call = apiCallSchema.safeParse(envelope.data.payload)
    if (!call.success) {
      return serverResponse(envelope.data.rpcId, {
        ok: false,
        error: {
          code: 'invalid_request',
          message: 'invalid starhive call payload',
          details: { issues: call.error.issues },
        },
      })
    }
    const result = await handler(
      call.data.endpoint,
      call.data.payload ?? {},
      request.signal,
      undefined,
      { origin: request.headers.get('origin') ?? undefined },
    )
    return serverResponse(envelope.data.rpcId, result)
  }
}

/**
 * Plugin entry: resolve the principal once, then own the exact Fetch route.
 * The registration is owned by this fiber and disappears on unload.
 */
export function apply(ctx: Context, config: Config): void {
  const portal = get<ConnectionHostLike>(ctx, 'connection')
  const policy = get<PolicyService>(ctx, 'starhive.policy')
  const dshkit = get<DshKitService>(ctx, 'starhive.dshkit')
  const deviceService = get<DeviceService>(ctx, 'starhive.devices')
  const tasks = get<TaskService>(ctx, 'starhive.tasks')
  const agents = get<AgentsService>(ctx, 'starhive.agents')
  const scenarios = get<ScenarioService>(ctx, 'starhive.scenarios')
  const todo = get<TodoService>(ctx, 'starhive.todo')
  const flow = get<FlowService>(ctx, 'starhive.flow')
  const review = get<ReviewService>(ctx, 'starhive.review')
  const memory = get<MemoryService>(ctx, 'starhive.memory')
  const sessionsMgmt = get<SessionsMgmtService>(ctx, 'starhive.sessions-mgmt')
  const vault = get<VaultService>(ctx, 'starhive.vault')
  const store = get<StoreService>(ctx, 'starhive.store')
  const transport = get<TransportService>(ctx, 'starhive.transport')
  const gateways = get<GatewayService>(ctx, 'starhive.gateways')

  const principal = resolvePrincipal(policy, config)
  // Shared discovery projection: agents/list fills it, tty attach reads it.
  const agentSessions = new AgentSessionDirectory()
  const relay = new DeviceRelayService({
    transport,
    onAgentResult: (result) => {
      if (result.session !== undefined) agentSessions.remember(result.session)
    },
  })
  relay.start()
  ctx.effect(() => () => relay.stop(), 'starhive-api: device query/command relay')

  // The artifacts plugin may provide after this plugin applies; rescan the
  // live service instead of deciding the inventory source once.
  let publishedArtifacts: PublishedReleaseSource | undefined
  ctx.inject(['starhive.artifacts'], (injected) => {
    publishedArtifacts = injected.get('starhive.artifacts') as
      | PublishedReleaseSource
      | undefined
    injected.effect(() => () => {
      publishedArtifacts = undefined
    })
  })
  const deviceOps = new DeviceApiService({
    devices: deviceService,
    policy,
    principal,
    relay,
    agents,
    agentSessions,
    inventory: () => {
      const initialReleaseDigest = transport.enrollmentService?.initialReleaseDigest
      if (publishedArtifacts === undefined) {
        return {
          manifests: [],
          defaultId: DEFAULT_TOOLCHAIN_MANIFEST_ID,
          ...(initialReleaseDigest === undefined ? {} : { initialReleaseDigest }),
        }
      }
      return artifactsManifestInventory(publishedArtifacts, initialReleaseDigest)
    },
  })
  const tty = new TtyApiService({
    store,
    policy,
    transport,
    devices: deviceService,
    agents,
    resolveAgentSession: (input) => deviceOps.resolveAgentSession(input),
  })

  // Enrollment tickets exist only when the secure bootstrap listener is
  // assembled. Preflight mirrors the approved prototype: a usable gateway
  // route and published install material must both exist before minting.
  const enrollmentService = transport.enrollmentService
  const enrollmentAdmin =
    enrollmentService === undefined
      ? undefined
      : new EnrollmentAdminService({
          enrollment: enrollmentService,
          store,
          repo: openEnrollmentAdminRepository(store),
          principal,
          now: Date.now,
          routeReady: () => {
            const gateways = openGatewaysRepository(store)
            const gateway = gateways.get(
              'find_gateway_by_route',
              enrollmentService.controlInstanceId,
              enrollmentService.routeId,
            )
            return gateway !== undefined && String(gateway.state) === 'ready'
          },
          releaseReady: () => {
            const descriptor = enrollmentService.buildPublicDescriptor()
            return (
              descriptor.installScriptSha256 !== undefined &&
              descriptor.bootstrapArtifactSha256 !== undefined
            )
          },
          claimDevice: (ticketId) => {
            const gateways = openGatewaysRepository(store)
            const claim = gateways.get('get_claim_by_ticket', ticketId)
            const deviceId = claim?.device_id
            return typeof deviceId === 'string' && deviceId.length > 0 ? deviceId : undefined
          },
          recoveryBinding: (deviceId, installId) => {
            const gateways = openGatewaysRepository(store)
            const claim = gateways.get(
              'get_claim_by_install_slot',
              enrollmentService.controlInstanceId,
              installId,
            )
            if (
              claim === undefined ||
              String(claim.device_id) !== deviceId ||
              typeof claim.enrollment_id !== 'string'
            ) {
              return undefined
            }
            const admission = deviceService.getAdmission(deviceId)
            if (
              admission === undefined ||
              admission.approvalState !== 'approved' ||
              admission.enrollmentId !== claim.enrollment_id
            ) {
              return undefined
            }
            return {
              enrollmentId: admission.enrollmentId,
              approvalRevision: admission.approvalRevision,
            }
          },
        })

  const handler = createStarhiveApiHandler(
    {
      devices: deviceService,
      deviceOps,
      agents,
      tasks,
      scenarios,
      todo,
      flow,
      review,
      memory,
      sessionsMgmt,
      vault,
      store,
      dshkit,
      tty,
      gateways: new GatewayApiService(gateways),
      ...(enrollmentAdmin === undefined ? {} : { enrollmentAdmin }),
    },
    {
      principal,
      trustedOrigins: config.enrollment?.trustedOrigins ?? [],
    },
  )

  const disposeRoute = portal.fetch.register({
    path: STARHIVE_API_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: createRouteFetch(handler),
  })
  // Registration is owned by the Connection service's fiber; also remove it
  // when this bridge unloads so the command surface dies with the plugin.
  ctx.effect(() => () => void disposeRoute(), 'starhive-api: /api/starhive route')

  // One-shot command reveal: a dedicated octet-stream route outside the
  // generic RPC envelope/DTO/log path. Connection applies the same owner-Peer
  // authentication and browser trust fence as the dispatcher route.
  if (enrollmentAdmin !== undefined) {
    const disposeReveal = portal.fetch.register({
      path: ENROLLMENT_REVEAL_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: createEnrollmentRevealFetch(enrollmentAdmin, {
        trustedOrigins: config.enrollment?.trustedOrigins ?? [],
      }),
    })
    ctx.effect(
      () => () => void disposeReveal(),
      'starhive-api: enrollment-reveal route',
    )
  }

  // The secure gateway withholds the business queue until every durable
  // consumer is registered; this plugin is the last one in the default profile.
  transport.markConsumersReady?.()

  const line = `[starhive-api] registered ${STARHIVE_API_PATH} for ${String(principal.kind)}`
  ctx.logger.info(line)
  // Cordis' default logger exporter only buffers; mirror to stdout for boot
  // evidence, like the contracts seat.
  console.log(line)
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, Config, apply }

export { createStarhiveApiHandler } from './handlers.js'
export type {
  StarhiveApiDeps,
  StarhiveApiFailure,
  StarhiveApiHandler,
  StarhiveApiOptions,
  StarhiveApiRequestContext,
  StarhiveApiResult,
} from './handlers.js'
export {
  TtyApiError,
  TtyApiService,
  type TtyApiOptions,
  type TtyAttachInput,
  type TtyAttachResult,
  type TtyAttachV2Input,
  type TtyControlInput,
  type TtyControlResult,
  type TtyDeviceView,
  type TtyDetachInput,
  type TtyDetachResult,
  type TtyInputInput,
  type TtyInputResult,
  type TtySessionView,
  type TtySessionsResult,
  type TtyStreamInput,
  type TtyStreamResult,
  type TtyTerminateInput,
  type TtyTerminateResult,
  type TtyTransportPort,
} from './tty.js'

export {
  createEnrollmentRevealFetch,
  EnrollmentAdminError,
  EnrollmentAdminService,
  ENROLLMENT_REVEAL_PATH,
  openEnrollmentAdminRepository,
} from './enrollment.js'
export { GatewayApiService } from './gateways.js'
export type { GatewayApiPort } from './gateways.js'
export type {
  EnrollmentAdminOptions,
  EnrollmentAdminPort,
  EnrollmentCommandReveal,
  EnrollmentTicketCreated,
  EnrollmentTicketCreatedDto,
  EnrollmentTicketPort,
  EnrollmentTicketPublicDto,
  EnrollmentTicketRecord,
} from './enrollment.js'
