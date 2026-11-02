/**
 * Gateways domain service (gateway-plan §4, §9.1).
 *
 * Owns gateway entities, their deployment state machine and deployment
 * operations. A gateway is not a device: no `devices` row is created and the
 * device mutation slot is not used. Operations are persisted in
 * `gateway_operations` with a per-caller requestKey idempotency key.
 *
 * Deployment entry points:
 *   - `local-managed`: publish/activate on this host through WP03 layout (the
 *     provisioner does the IO; this service owns state and records);
 *   - `ssh-managed`: key-only SSH push to the same layout (stage-1 loopback
 *     acceptance);
 *   - `attached`: route metadata only; reports `unavailable` until stage 2.
 *
 * `ready` requires a real health check (status UDS + backend TCP). A start
 * alone is never promoted.
 *
 * @module @starhive/control/gateways/service
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  GATEWAY_DEPLOYMENT_MODES,
  gatewayConfigSchema,
  gatewayIdSchema,
  gatewayLimitsSchema,
  gatewayListenerSchema,
  type GatewayConfig,
  type GatewayDeploymentMode,
  type GatewayId,
  type GatewayLimits,
  type GatewayListener,
  type GatewayState,
  type Principal,
  type RouteId,
} from '@starhive/contracts'
import type { RepositoryHandle, StoreService } from '../core/store/index.js'
import type { ResolvedGatewaysConfig } from './config.js'
import {
  GATEWAYS_STATEMENTS,
  type GatewaysStatementName,
} from './repository.js'
import {
  assertGatewayCompatibleEdge,
  GatewayReleaseError,
  readGatewayReleaseManifest,
  readHomeRollbackEvidence,
  type GatewayReleaseManifest,
} from './release-installer.js'
import {
  gatewayConfigHash,
  parseGatewayOperationIntent,
  serializeIntent,
  type GatewayOperationIntent,
  type GatewayTargetEvidence,
} from './intent.js'
import {
  AttachedGatewayProvisioner,
  LocalGatewayProvisioner,
  SshGatewayProvisioner,
  targetLockIsLive,
  type GatewayDeploymentTarget,
  type GatewayProvisioner,
  type ProvisionInput,
  type ProvisionResult,
  type StatusResult,
} from './provisioning.js'

const requestKeyField = z.string().min(1).max(256)
const digestField = z.string().regex(/^[a-f0-9]{64}$/)
const hostField = z.string().min(1).max(255)

const createGatewaySchema = z
  .object({
    requestKey: requestKeyField,
    gatewayId: gatewayIdSchema,
    deploymentMode: z.enum(GATEWAY_DEPLOYMENT_MODES).optional(),
    routeId: z.string().min(3).max(64).optional(),
    listeners: z.array(gatewayListenerSchema).min(1).optional(),
    limits: gatewayLimitsSchema.optional(),
    host: hostField.optional(),
    sshUser: z.string().min(1).max(64).optional(),
    sshPort: z.number().int().min(1).max(65_535).optional(),
    hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]+$/).optional(),
    identityFile: z.string().min(1).max(512).optional(),
  })
  .strict()

const gatewayRefSchema = z.object({ gatewayId: gatewayIdSchema }).strict()
const deploySchema = z
  .object({ requestKey: requestKeyField, gatewayId: gatewayIdSchema, releaseDigest: digestField.optional() })
  .strict()
const rollbackSchema = z
  .object({
    requestKey: requestKeyField,
    gatewayId: gatewayIdSchema,
    releaseDigest: digestField.optional(),
  })
  .strict()
const setConfigSchema = z
  .object({
    requestKey: requestKeyField,
    gatewayId: gatewayIdSchema,
    routeId: z.string().min(3).max(64).optional(),
    listeners: z.array(gatewayListenerSchema).min(1).optional(),
    limits: gatewayLimitsSchema.optional(),
  })
  .strict()

/** Public gateway projection. Never contains key material or tokens. */
export interface GatewayAdminView {
  readonly id: string
  readonly deploymentMode: GatewayDeploymentMode
  readonly state: GatewayState
  readonly ownerControlInstanceId: string
  readonly routeId: string
  readonly listeners: readonly GatewayListener[]
  readonly limits: GatewayLimits
  readonly host?: string
  readonly sshUser?: string
  readonly sshPort?: number
  readonly identityFile?: string
  readonly currentReleaseDigest?: string
  readonly previousReleaseDigest?: string
  readonly rebootPersistent?: boolean
  readonly lastCheckedAt?: string
  readonly errorCode?: string
  readonly updatedAt: string
}

/** One deployment operation record. */
export interface GatewayOperationView {
  readonly operationId: string
  readonly gatewayId: string
  readonly kind: 'create' | 'deploy' | 'upgrade' | 'rollback' | 'set-config'
  readonly state: 'running' | 'succeeded' | 'failed'
  readonly requestKey: string
  readonly fromReleaseDigest?: string
  readonly toReleaseDigest?: string
  readonly errorCode?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface GatewayStatusView {
  readonly gateway: GatewayAdminView
  readonly state: 'ready' | 'failed' | 'unavailable'
  readonly releaseDigest?: string
  readonly rebootPersistent: boolean
  readonly checks: readonly { readonly name: string; readonly ok: boolean; readonly detail: string }[]
  readonly errorCode?: string
}

/** One startup recovery decision (never contains secret material). */
export interface GatewayRecoveryEntry {
  readonly gatewayId: string
  readonly operationId?: string
  readonly outcome:
    | 'not-switched-failed'
    | 'not-switched-ready'
    | 'switched-succeeded'
    | 'restored-frozen'
    | 'recovery-required'
    | 'worker-alive'
    | 'attached-skipped'
  readonly reason: string
}

export interface GatewayRecoveryReport {
  readonly scanned: number
  readonly entries: readonly GatewayRecoveryEntry[]
}

/** Dispatcher-facing port (implemented by {@link GatewayService}). */
export interface GatewayAdminPort {
  list(payload: unknown): { readonly gateways: GatewayAdminView[] }
  get(payload: unknown): { readonly gateway: GatewayAdminView; readonly operations: GatewayOperationView[] }
  create(payload: unknown): GatewayAdminView
  deploy(payload: unknown): Promise<{ readonly gateway: GatewayAdminView; readonly operation: GatewayOperationView }>
  upgrade(payload: unknown): Promise<{ readonly gateway: GatewayAdminView; readonly operation: GatewayOperationView }>
  rollback(payload: unknown): Promise<{ readonly gateway: GatewayAdminView; readonly operation: GatewayOperationView }>
  setConfig(payload: unknown): Promise<{ readonly gateway: GatewayAdminView; readonly operation: GatewayOperationView }>
  status(payload: unknown): Promise<GatewayStatusView>
}

/** Stable domain error; `details` never carries secret material. */
export class GatewayServiceError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'GatewayServiceError'
    this.code = code
    this.details = details
  }
}

export interface GatewayServiceOptions {
  readonly store: Pick<StoreService, 'withTx' | 'audit'>
  readonly repo: RepositoryHandle<typeof GATEWAYS_STATEMENTS>
  readonly config: ResolvedGatewaysConfig
  readonly principal: Principal
  readonly now?: () => number
  /** Provisioner override (tests). */
  readonly provisioners?: Partial<Record<GatewayDeploymentMode, GatewayProvisioner>>
}

const CLOSED_ERROR_CODES = new Set<string>([
  'TICKET_INVALID',
  'TICKET_ALREADY_REVEALED',
  'CLAIM_CONFLICT',
  'CLAIM_RECOVERY_EXPIRED',
  'INSTALL_SLOT_CONFLICT',
  'BOOTSTRAP_TRUST_MISMATCH',
  'ARTIFACT_DIGEST_MISMATCH',
  'DEVICE_PENDING',
  'OPERATION_BUSY',
  'RECOVERY_REQUIRED',
  'RATE_LIMITED',
  'INVALID_REQUEST',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'REQUEST_TOO_LARGE',
  'ENROLLMENT_UNAVAILABLE',
  'PKI_STATE_INVALID',
  'INTERNAL',
  'ROLLBACK_INCOMPATIBLE',
  'MANUAL_RECOVERY_REQUIRED',
  'OPERATION_CONFLICT',
  'MAINTENANCE_NOT_READY',
  'MAINTENANCE_NOT_SUPPORTED',
])

/** Map an internal provisioning code onto the closed DTO set. */
export function closedGatewayErrorCode(code: string | undefined): string | undefined {
  if (code === undefined) return undefined
  if (CLOSED_ERROR_CODES.has(code)) return code
  if (code.startsWith('RELEASE_') || code.includes('DIGEST')) return 'ARTIFACT_DIGEST_MISMATCH'
  if (code === 'HOST_KEY_CHANGED' || code === 'HOST_KEY_UNVERIFIED') return 'RECOVERY_REQUIRED'
  if (code === 'ATTACHED_NOT_SUPPORTED') return 'ENROLLMENT_UNAVAILABLE'
  if (code === 'GATEWAY_NOT_DEPLOYED' || code === 'NOT_FOUND') return 'NOT_FOUND'
  return 'INTERNAL'
}

function actorFor(principal: Principal): string {
  return principal.kind === 'web_user' ? principal.userId : 'web'
}

function scopeFor(principal: Principal): string {
  return `web_user:${principal.kind === 'web_user' ? principal.userId : 'web'}`
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function parse<S extends z.ZodTypeAny>(schema: S, payload: unknown, endpoint: string): z.output<S> {
  const result = schema.safeParse(payload)
  if (!result.success) {
    throw new GatewayServiceError('INVALID_REQUEST', `invalid payload for ${endpoint}`, {
      issues: result.error.issues,
    })
  }
  return result.data
}

function parseListeners(row: Record<string, unknown>): GatewayListener[] {
  const raw = JSON.parse(String(row.listeners_json)) as unknown
  return z.array(gatewayListenerSchema).min(1).parse(raw)
}

function parseLimits(row: Record<string, unknown>): GatewayLimits {
  return gatewayLimitsSchema.parse(JSON.parse(String(row.limits_json)))
}

/** In-process gateway service. */
export class GatewayService implements GatewayAdminPort {
  readonly #store: Pick<StoreService, 'withTx' | 'audit'>
  readonly #repo: RepositoryHandle<typeof GATEWAYS_STATEMENTS>
  readonly #config: ResolvedGatewaysConfig
  readonly #principal: Principal
  readonly #now: () => number
  readonly #provisioners = new Map<GatewayDeploymentMode, GatewayProvisioner>()
  readonly #locks = new Map<string, Promise<unknown>>()
  #recovering = false

  constructor(options: GatewayServiceOptions) {
    this.#store = options.store
    this.#repo = options.repo
    this.#config = options.config
    this.#principal = options.principal
    this.#now = options.now ?? Date.now
    if (options.provisioners !== undefined) {
      for (const [mode, provisioner] of Object.entries(options.provisioners)) {
        if (provisioner !== undefined) this.#provisioners.set(mode as GatewayDeploymentMode, provisioner)
      }
    }
  }

  // -------------------------------------------------------------------------
  // reads
  // -------------------------------------------------------------------------

  list(payload: unknown): { readonly gateways: GatewayAdminView[] } {
    parse(z.object({}).strict(), payload ?? {}, 'gateways/list')
    const rows = this.#repo.all('list_gateways')
    return { gateways: rows.map((row) => this.#view(row)) }
  }

  get(payload: unknown): {
    readonly gateway: GatewayAdminView
    readonly operations: GatewayOperationView[]
  } {
    const input = parse(gatewayRefSchema, payload, 'gateways/get')
    const row = this.#requireRow(input.gatewayId)
    return {
      gateway: this.#view(row),
      operations: this.#repo
        .all('list_gateway_operations', input.gatewayId, 20)
        .map((operation) => this.#operationView(operation)),
    }
  }

  // -------------------------------------------------------------------------
  // create
  // -------------------------------------------------------------------------

  create(payload: unknown): GatewayAdminView {
    const input = parse(createGatewaySchema, payload, 'gateways/create')
    const scope = scopeFor(this.#principal)
    const requestHash = sha256(
      JSON.stringify({
        endpoint: 'gateways/create',
        gatewayId: input.gatewayId,
        deploymentMode: input.deploymentMode ?? null,
        routeId: input.routeId ?? null,
        listeners: input.listeners ?? null,
        limits: input.limits ?? null,
        host: input.host ?? null,
        sshUser: input.sshUser ?? null,
        sshPort: input.sshPort ?? null,
        identityFile: input.identityFile ?? null,
      }),
    )
    const replay = this.#repo.get('get_gateway_operation_by_request', scope, input.requestKey)
    if (replay !== undefined) {
      if (String(replay.request_hash) !== requestHash) {
        throw new GatewayServiceError(
          'OPERATION_CONFLICT',
          'requestKey was already used with a different payload',
          { requestKey: input.requestKey },
        )
      }
      return this.#view(this.#requireRow(String(replay.gateway_id)))
    }

    const existing = this.#repo.get('get_gateway', input.gatewayId)
    if (existing !== undefined) {
      throw new GatewayServiceError('OPERATION_CONFLICT', 'gatewayId already exists', {
        gatewayId: input.gatewayId,
      })
    }
    const mode = input.deploymentMode ?? this.#config.defaultDeploymentMode
    const routeId = (input.routeId ?? this.#config.routeId) as RouteId
    if (!/^[a-z0-9][a-z0-9_-]{2,63}$/.test(routeId)) {
      throw new GatewayServiceError('INVALID_REQUEST', 'invalid routeId', { routeId })
    }
    const listeners =
      input.listeners === undefined
        ? this.#defaultListeners(routeId)
        : this.#validatedListeners(input.gatewayId, input.listeners, input.limits ?? this.#config.limits)
    const limits = input.limits ?? this.#config.limits
    // The strict gateway schema is re-applied here: SOCKS/open-proxy shapes and
    // client-supplied targets are already unrepresentable, and duplicate
    // binds/route-service pairs fail before persistence.
    this.#validatedListeners(input.gatewayId, listeners, limits)

    if (mode === 'ssh-managed') {
      if (input.host === undefined || input.sshUser === undefined) {
        throw new GatewayServiceError(
          'INVALID_REQUEST',
          'ssh-managed gateways require host and sshUser',
        )
      }
    }
    if (mode === 'attached' && input.host === undefined) {
      // Attached routes are metadata only; a route id is enough in stage 1.
    }

    const now = new Date(this.#now()).toISOString()
    const state: GatewayState = mode === 'attached' ? 'unavailable' : 'pending'
    const operationId = `gop_${sha256(`${scope}\0${input.requestKey}`).slice(0, 32)}`
    this.#store.withTx(() => {
      this.#repo.run(
        'insert_gateway',
        input.gatewayId,
        mode,
        state,
        this.#configOwner(),
        routeId,
        JSON.stringify(listeners),
        JSON.stringify(limits),
        input.host ?? null,
        input.sshUser ?? null,
        input.sshPort ?? null,
        input.hostKeyFingerprint ?? null,
        now,
        now,
      )
      this.#repo.run(
        'insert_gateway_operation',
        operationId,
        input.gatewayId,
        'create',
        scope,
        input.requestKey,
        requestHash,
        null,
        null,
        now,
        now,
      )
      this.#repo.run(
        'finish_gateway_operation',
        mode === 'attached' ? 'failed' : 'succeeded',
        mode === 'attached' ? 'RECOVERY_REQUIRED' : null,
        now,
        operationId,
      )
      if (input.identityFile !== undefined) {
        this.#repo.run('update_gateway_identity_file', input.identityFile, now, input.gatewayId)
      }
      this.#store.audit(actorFor(this.#principal), 'gateway.create', `gateway:${input.gatewayId}`, {
        deploymentMode: mode,
        routeId,
        state,
      })
    })
    return this.#view(this.#requireRow(input.gatewayId))
  }

  // -------------------------------------------------------------------------
  // deploy / upgrade / rollback / config
  // -------------------------------------------------------------------------

  async deploy(payload: unknown): Promise<{
    readonly gateway: GatewayAdminView
    readonly operation: GatewayOperationView
  }> {
    const input = parse(deploySchema, payload, 'gateways/deploy')
    return this.#runOperation('deploy', input, async (row, operationId) => {
      const state = String(row.state) as GatewayState
      if (!['pending', 'failed', 'unavailable'].includes(state)) {
        throw new GatewayServiceError('OPERATION_BUSY', 'the gateway is not in a deployable state', {
          gatewayId: input.gatewayId,
          state,
        })
      }
      const provisioner = this.#provisionerFor(String(row.deployment_mode) as GatewayDeploymentMode)
      if (String(row.deployment_mode) === 'attached') {
        return {
          run: async () => ({
            result: await provisioner.deploy(this.#provisionInput(row, operationId)),
          }),
        }
      }
      const release = this.#selectRelease(input.releaseDigest)
      return {
        run: async () => ({
          result: await provisioner.deploy(
            this.#provisionInput(row, operationId, release.directory),
          ),
        }),
        to: release.manifest.releaseDigest,
      }
    })
  }

  async upgrade(payload: unknown): Promise<{
    readonly gateway: GatewayAdminView
    readonly operation: GatewayOperationView
  }> {
    const input = parse(deploySchema, payload, 'gateways/upgrade')
    return this.#runOperation('upgrade', input, async (row, operationId) => {
      if (String(row.deployment_mode) === 'attached') {
        throw new GatewayServiceError('RECOVERY_REQUIRED', 'attached gateways are not managed by this control')
      }
      const state = String(row.state) as GatewayState
      if (state !== 'ready') {
        throw new GatewayServiceError('OPERATION_BUSY', 'only a ready gateway can be upgraded', {
          gatewayId: input.gatewayId,
          state,
        })
      }
      const provisioner = this.#provisionerFor(String(row.deployment_mode) as GatewayDeploymentMode)
      const release = this.#selectRelease(input.releaseDigest)
      // Upgrade precondition: the candidate must declare the running release
      // as a rollback target. An empty `compatibleUpTo` does not exempt; the
      // candidate is repacked with `--compatible` instead of edited in place.
      this.#assertCompatibleEdge(release.manifest, this.#digestOf(row.current_release_digest), {
        gatewayId: input.gatewayId,
        releaseDigest: release.manifest.releaseDigest,
      })
      return {
        run: async () => ({
          result: await provisioner.upgrade(
            this.#provisionInput(row, operationId, release.directory),
          ),
        }),
        to: release.manifest.releaseDigest,
      }
    })
  }

  async rollback(payload: unknown): Promise<{
    readonly gateway: GatewayAdminView
    readonly operation: GatewayOperationView
  }> {
    const input = parse(rollbackSchema, payload, 'gateways/rollback')
    return this.#runOperation('rollback', input, async (row, operationId) => {
      if (String(row.deployment_mode) === 'attached') {
        throw new GatewayServiceError('RECOVERY_REQUIRED', 'attached gateways are not managed by this control')
      }
      const state = String(row.state) as GatewayState
      if (state !== 'ready' && state !== 'failed') {
        throw new GatewayServiceError('OPERATION_BUSY', 'only a ready/failed gateway can be rolled back', {
          gatewayId: input.gatewayId,
          state,
        })
      }
      const previous = this.#digestOf(row.previous_release_digest)
      if (previous === undefined) {
        throw new GatewayServiceError('ROLLBACK_INCOMPATIBLE', 'no previous release is recorded')
      }
      if (input.releaseDigest !== undefined && input.releaseDigest !== previous) {
        throw new GatewayServiceError('ROLLBACK_INCOMPATIBLE', 'the requested digest is not the previous release', {
          requested: input.releaseDigest,
          previous,
        })
      }
      await this.#verifyRollbackCompatibility(row, previous)
      const provisioner = this.#provisionerFor(String(row.deployment_mode) as GatewayDeploymentMode)
      const provisionInput = this.#provisionInput(row, operationId)
      return {
        run: async () => ({
          // SSH activation must write the frozen digest explicitly; a remote
          // previous-pointer swap could activate a release the DB never verified.
          result:
            String(row.deployment_mode) === 'ssh-managed' && provisioner.restore !== undefined
              ? await provisioner.restore(provisionInput, previous)
              : await provisioner.rollback(provisionInput),
        }),
        to: previous,
        rollbackTarget: previous,
      }
    })
  }

  async setConfig(payload: unknown): Promise<{
    readonly gateway: GatewayAdminView
    readonly operation: GatewayOperationView
  }> {
    const input = parse(setConfigSchema, payload, 'gateways/set-config')
    return this.#runOperation('set-config', input, async (row, operationId) => {
      const routeId = (input.routeId ?? String(row.route_id)) as RouteId
      const listeners =
        input.listeners === undefined ? parseListeners(row) : input.listeners
      const limits = input.limits ?? parseLimits(row)
      const validated = this.#validatedListeners(String(row.gateway_id), listeners, limits)
      return {
        run: async () => {          this.#store.withTx(() => {
            this.#repo.run(
              'update_gateway_config',
              routeId,
              JSON.stringify(validated),
              JSON.stringify(limits),
              new Date(this.#now()).toISOString(),
              String(row.gateway_id),
            )
            this.#store.audit(
              actorFor(this.#principal),
              'gateway.set-config',
              `gateway:${String(row.gateway_id)}`,
              { routeId, listeners: validated },
            )
          })
          const updated = this.#requireRow(String(row.gateway_id))
          const state = String(updated.state) as GatewayState
          if (state !== 'ready') {
            // The desired config is persisted above; there is no live process to
            // restart yet, so the gateway state stays as it was (`pending`).
            return {
              result: { state: 'ready', rebootPersistent: false, checks: [] },
              applyGatewayState: false,
            }
          }
          const provisioner = this.#provisionerFor(String(updated.deployment_mode) as GatewayDeploymentMode)
          return {
            result: await provisioner.applyConfig(this.#provisionInput(updated, operationId)),
          }
        },
        config: {
          schemaVersion: 1,
          gatewayId: String(row.gateway_id) as GatewayId,
          listeners: validated,
          limits,
        },
        ...(this.#digestOf(row.current_release_digest) === undefined
          ? {}
          : { to: this.#digestOf(row.current_release_digest) }),
      }
    })
  }

  async status(payload: unknown): Promise<GatewayStatusView> {
    const input = parse(gatewayRefSchema, payload, 'gateways/status')
    const row = this.#requireRow(input.gatewayId)
    const target = this.#targetOf(row)
    const provisioner = this.#provisionerFor(target.deploymentMode)
    let result: StatusResult
    try {
      result = await provisioner.status(target, this.#digestOf(row.current_release_digest))
    } catch (error) {
      result = {
        state: 'unavailable',
        rebootPersistent: false,
        checks: [],
        errorCode: 'STATUS_UNAVAILABLE',
        errorMessage: error instanceof Error ? error.message : String(error),
      }
    }
    if (result.state === 'ready') {
      return {
        gateway: this.#view(targetRowWith(row, result)),
        state: result.state,
        ...(result.releaseDigest === undefined ? {} : { releaseDigest: result.releaseDigest }),
        rebootPersistent: result.rebootPersistent,
        checks: result.checks,
      }
    }
    return {
      gateway: this.#view(targetRowWith(row, result)),
      state: result.state,
      ...(result.releaseDigest === undefined ? {} : { releaseDigest: result.releaseDigest }),
      rebootPersistent: result.rebootPersistent,
      checks: result.checks,
      ...(result.errorCode === undefined
        ? {}
        : { errorCode: closedGatewayErrorCode(result.errorCode) }),
    }
  }

  /**
   * Step-2 startup recovery: after the control backend is ready, inspect every
   * running operation and every orphaned `deploying`/`upgrading` row once,
   * serially per gateway. No target mutation happens unless the frozen intent
   * and the actual target state prove a directed restore of the recorded
   * `from` release is safe.
   */
  async recoverInterrupted(
    input: { readonly limit?: number } = {},
  ): Promise<GatewayRecoveryReport> {
    if (this.#recovering || !this.#config.enabled) {
      return { scanned: 0, entries: [] }
    }
    this.#recovering = true
    const entries: GatewayRecoveryEntry[] = []
    const seen = new Set<string>()
    let scanned = 0
    try {
      const limit = Math.max(1, Math.min(input.limit ?? 25, 100))
      const operations = this.#repo.all('list_running_gateway_operations', limit)
      scanned = operations.length
      for (const operation of operations) {
        const gatewayId = String(operation.gateway_id)
        if (seen.has(gatewayId)) continue
        seen.add(gatewayId)
        const entry = await this.#withLock(gatewayId, () => this.#recoverOperation(operation))
        if (entry !== undefined) entries.push(entry)
      }
      for (const row of this.#repo.all('list_busy_gateways')) {
        const gatewayId = String(row.gateway_id)
        if (seen.has(gatewayId)) continue
        seen.add(gatewayId)
        scanned += 1
        const entry = await this.#withLock(gatewayId, () => this.#recoverOrphanBusy(row))
        if (entry !== undefined) entries.push(entry)
      }
      return { scanned, entries }
    } finally {
      this.#recovering = false
    }
  }

  async #recoverOperation(
    operation: Record<string, unknown>,
  ): Promise<GatewayRecoveryEntry | undefined> {
    const operationId = String(operation.operation_id)
    const gatewayId = String(operation.gateway_id)
    const row = this.#repo.get('get_gateway', gatewayId)
    if (row === undefined) {
      this.#finalizeRecoveryOperation(operationId, 'failed', 'RECOVERY_REQUIRED')
      return {
        gatewayId,
        operationId,
        outcome: 'recovery-required',
        reason: 'the gateway row is missing; the intent cannot be trusted',
      }
    }
    const intent = parseGatewayOperationIntent(
      typeof operation.intent_json === 'string' ? operation.intent_json : undefined,
    )
    if (
      intent === undefined ||
      intent.operationId !== operationId ||
      intent.gatewayId !== gatewayId
    ) {
      return this.#recoveryRequired(
        row,
        operationId,
        'the frozen recovery intent is missing or invalid',
      )
    }
    const mode = String(row.deployment_mode) as GatewayDeploymentMode
    if (mode === 'attached') {
      this.#finalizeRecovery(row, operationId, intent, {
        operationState: 'failed',
        errorCode: 'RECOVERY_REQUIRED',
        gatewayState: 'unavailable',
        outcome: 'attached-skipped',
        reason: 'attached gateways are never taken over by recovery',
      })
      return {
        gatewayId,
        operationId,
        outcome: 'attached-skipped',
        reason: 'attached gateways are never taken over by recovery',
      }
    }
    const owner = this.#configOwnerOrUndefined()
    if (owner === undefined || owner !== String(row.owner_control_instance_id)) {
      return this.#recoveryRequired(row, operationId, 'the gateway owner does not match this control')
    }
    let provisioner: GatewayProvisioner
    try {
      provisioner = this.#provisionerFor(mode)
    } catch (error) {
      return this.#recoveryRequired(
        row,
        operationId,
        `the deployment backend is unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    if (provisioner.inspect === undefined) {
      return this.#recoveryRequired(row, operationId, 'target inspection is not available')
    }
    const target = this.#targetOf(row)
    let evidence: GatewayTargetEvidence
    try {
      evidence = await provisioner.inspect(target)
    } catch (error) {
      return this.#recoveryRequired(
        row,
        operationId,
        `the target could not be inspected: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    if (!evidence.reachable) {
      return this.#recoveryRequired(
        row,
        operationId,
        `the target is unreachable: ${evidence.errorMessage ?? evidence.errorCode ?? 'unknown'}`,
      )
    }
    if (evidence.lockError !== undefined) {
      return this.#recoveryRequired(
        row,
        operationId,
        `the target operation lock is unreadable: ${evidence.lockError}`,
      )
    }
    const conflict = this.#ownershipConflict(row, intent, evidence)
    if (conflict !== undefined) {
      return this.#recoveryRequired(row, operationId, conflict)
    }
    if (
      evidence.lock !== undefined &&
      this.#targetLockIsLive(mode, evidence) &&
      evidence.lock.operationId !== operationId
    ) {
      return this.#workerAlive(row, operationId, evidence.lock.operationId)
    }
    if (evidence.lock?.operationId === operationId && this.#targetLockIsLive(mode, evidence)) {
      return this.#workerAlive(row, operationId, operationId)
    }

    const current = evidence.currentDigest
    const desiredRecovery = intent.recoveryTargetDigest
    if (intent.stage === 'recovering') {
      const frozen = desiredRecovery ?? intent.rollbackTargetDigest ?? undefined
      if (frozen === undefined) {
        return this.#recoveryRequired(row, operationId, 'the recovery target is missing from the intent')
      }
      if (current === frozen) {
        if (this.#evidenceConsistent(row, intent, evidence, frozen)) {
          this.#finalizeRecovery(row, operationId, intent, {
            operationState: 'failed',
            errorCode: intent.recoveryErrorCode ?? 'RECOVERY_REQUIRED',
            gatewayState: 'ready',
            deployment: { current: frozen, previous: evidence.previousDigest ?? intent.toReleaseDigest },
            rebootPersistent: evidence.health.rebootPersistent,
            checks: evidence.health.checks,
            outcome: 'restored-frozen',
            reason: 'the frozen release is active and healthy after the interrupted recovery',
          })
          return {
            gatewayId,
            operationId,
            outcome: 'restored-frozen',
            reason: 'the frozen release is active and healthy after the interrupted recovery',
          }
        }
        return this.#recoveryRequired(
          row,
          operationId,
          'the frozen release is active but not healthy; no further mutation is attempted',
        )
      }
      return this.#restoreFrozen(row, operationId, intent, provisioner, frozen, evidence)
    }

    if (current !== undefined && current === intent.toReleaseDigest) {
      if (this.#evidenceConsistent(row, intent, evidence, current)) {
        this.#finalizeRecovery(row, operationId, intent, {
          operationState: 'succeeded',
          gatewayState: 'ready',
          deployment: {
            current,
            previous: evidence.previousDigest ?? intent.fromReleaseDigest,
          },
          rebootPersistent: evidence.health.rebootPersistent,
          checks: evidence.health.checks,
          outcome: 'switched-succeeded',
          reason: 'the target already switched to the intended release and is healthy',
        })
        return {
          gatewayId,
          operationId,
          outcome: 'switched-succeeded',
          reason: 'the target already switched to the intended release and is healthy',
        }
      }
      return this.#recoverCandidateFailure(row, operationId, intent, provisioner, evidence)
    }

    const from = intent.fromReleaseDigest
    const notSwitched =
      current === (from ?? undefined) || (current === undefined && from === null)
    if (notSwitched) {
      if (from !== null && this.#evidenceConsistent(row, intent, evidence, from)) {
        this.#finalizeRecovery(row, operationId, intent, {
          operationState: 'failed',
          errorCode: 'INTERNAL',
          gatewayState: 'ready',
          deployment: {
            current: from,
            previous: evidence.previousDigest ?? undefined,
          },
          rebootPersistent: evidence.health.rebootPersistent,
          checks: evidence.health.checks,
          outcome: 'not-switched-ready',
          reason: 'the original operation stopped before switching; the recorded release is healthy',
        })
        return {
          gatewayId,
          operationId,
          outcome: 'not-switched-ready',
          reason: 'the original operation stopped before switching; the recorded release is healthy',
        }
      }
      this.#finalizeRecovery(row, operationId, intent, {
        operationState: 'failed',
        errorCode: 'INTERNAL',
        gatewayState: 'failed',
        errorCodeGateway: 'RECOVERY_REQUIRED',
        outcome: 'not-switched-failed',
        reason: 'the original operation stopped before switching and no healthy release is proven',
      })
      return {
        gatewayId,
        operationId,
        outcome: 'not-switched-failed',
        reason: 'the original operation stopped before switching and no healthy release is proven',
      }
    }
    return this.#recoveryRequired(
      row,
      operationId,
      `the target current release (${current ?? 'none'}) matches neither the frozen from nor to digest`,
    )
  }

  async #recoverCandidateFailure(
    row: Record<string, unknown>,
    operationId: string,
    intent: GatewayOperationIntent,
    provisioner: GatewayProvisioner,
    evidence: GatewayTargetEvidence,
  ): Promise<GatewayRecoveryEntry> {
    const from = intent.fromReleaseDigest
    const to = intent.toReleaseDigest
    const candidate = to === null
      ? undefined
      : evidence.releases.find((release) => release.digest === to)
    const frozenFrom = from === null
      ? undefined
      : evidence.releases.find((release) => release.digest === from)
    const failedChecks = evidence.health.checks.filter((check) => !check.ok)
    const backendOnly = failedChecks.length > 0 && failedChecks.every((check) => check.name.startsWith('backend:'))
    let compatible = false
    try {
      assertGatewayCompatibleEdge({
        fromManifest: candidate?.verified
          ? { releaseDigest: candidate.digest, compatibleUpTo: candidate.compatibleUpTo }
          : undefined,
        toDigest: from ?? undefined,
      })
      compatible = true
    } catch {
      compatible = false
    }
    if (
      from === null ||
      to === null ||
      failedChecks.length === 0 ||
      backendOnly ||
      candidate?.verified !== true ||
      frozenFrom?.verified !== true ||
      !compatible ||
      provisioner.restore === undefined
    ) {
      const reason = backendOnly
        ? 'the control backends are not ready; the release is not judged broken'
        : 'the switched release cannot be proven a safe directed restore target'
      return this.#recoveryRequired(row, operationId, reason)
    }
    // Record the recovery target before the first mutation so a crash during
    // the restore never swings the pointer back to the failed candidate.
    const recovered: GatewayOperationIntent = {
      ...intent,
      stage: 'recovering',
      recoveryTargetDigest: from,
      recoveryErrorCode: closedGatewayErrorCode(evidence.health.errorCode) ?? 'RECOVERY_REQUIRED',
    }
    this.#store.withTx(() => {
      this.#repo.run(
        'update_gateway_operation_stage',
        'recovering',
        serializeIntent(recovered),
        new Date(this.#now()).toISOString(),
        operationId,
      )
      this.#store.audit(actorFor(this.#principal), 'gateway.recovery.restore-started', `gateway:${String(row.gateway_id)}`, {
        operationId,
        fromReleaseDigest: from,
        toReleaseDigest: to,
      })
    })
    return this.#restoreFrozen(row, operationId, recovered, provisioner, from, evidence)
  }

  async #restoreFrozen(
    row: Record<string, unknown>,
    operationId: string,
    intent: GatewayOperationIntent,
    provisioner: GatewayProvisioner,
    frozen: string,
    evidence: GatewayTargetEvidence,
  ): Promise<GatewayRecoveryEntry> {
    if (provisioner.restore === undefined) {
      return this.#recoveryRequired(row, operationId, 'directed restore is not available')
    }
    const input = this.#provisionInput(row, operationId)
    let locked = false
    let result: ProvisionResult
    const frozenEvidence = evidence.releases.find((release) => release.digest === frozen)
    const candidateEvidence =
      intent.toReleaseDigest === null
        ? undefined
        : evidence.releases.find((release) => release.digest === intent.toReleaseDigest)
    let compatible = false
    try {
      assertGatewayCompatibleEdge({
        fromManifest: candidateEvidence?.verified
          ? {
              releaseDigest: candidateEvidence.digest,
              compatibleUpTo: candidateEvidence.compatibleUpTo,
            }
          : undefined,
        toDigest: frozen,
      })
      compatible = true
    } catch {
      compatible = false
    }
    if (frozenEvidence?.verified !== true || !compatible) {
      return this.#recoveryRequired(
        row,
        operationId,
        'the frozen restore target is missing, corrupt or not declared compatible',
      )
    }
    try {
      if (provisioner.beginIntent !== undefined) {
        await provisioner.beginIntent(input, intent)
        locked = true
      }
      result = await provisioner.restore(input, frozen)
    } catch (error) {
      await this.#releaseRecoveryLock(provisioner, input, locked)
      return this.#recoveryRequired(
        row,
        operationId,
        `the directed restore failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    await this.#releaseRecoveryLock(provisioner, input, locked)
    if (result.state === 'ready') {
      this.#finalizeRecovery(row, operationId, intent, {
        operationState: 'failed',
        errorCode: intent.recoveryErrorCode ?? 'RECOVERY_REQUIRED',
        gatewayState: 'ready',
        deployment: { current: frozen, previous: intent.toReleaseDigest },
        rebootPersistent: result.rebootPersistent,
        checks: result.checks,
        outcome: 'restored-frozen',
        reason: 'the frozen release was restored and is healthy',
      })
      return {
        gatewayId: String(row.gateway_id),
        operationId,
        outcome: 'restored-frozen',
        reason: 'the frozen release was restored and is healthy',
      }
    }
    return this.#recoveryRequired(
      row,
      operationId,
      'the frozen release was restored but did not pass health checks',
    )
  }

  async #releaseRecoveryLock(
    provisioner: GatewayProvisioner,
    input: ProvisionInput,
    locked: boolean,
  ): Promise<void> {
    if (locked && provisioner.endIntent !== undefined) {
      await provisioner.endIntent(input).catch(() => undefined)
    }
  }

  async #recoverOrphanBusy(row: Record<string, unknown>): Promise<GatewayRecoveryEntry | undefined> {
    const gatewayId = String(row.gateway_id)
    const mode = String(row.deployment_mode) as GatewayDeploymentMode
    if (mode === 'attached') return undefined
    const owner = this.#configOwnerOrUndefined()
    if (owner === undefined || owner !== String(row.owner_control_instance_id)) {
      return this.#recoveryRequired(row, undefined, 'the gateway owner does not match this control')
    }
    let provisioner: GatewayProvisioner
    try {
      provisioner = this.#provisionerFor(mode)
    } catch {
      return this.#recoveryRequired(row, undefined, 'the deployment backend is unavailable')
    }
    if (provisioner.inspect === undefined) {
      return this.#recoveryRequired(row, undefined, 'target inspection is not available')
    }
    let evidence: GatewayTargetEvidence
    try {
      evidence = await provisioner.inspect(this.#targetOf(row))
    } catch (error) {
      return this.#recoveryRequired(
        row,
        undefined,
        `the target could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!evidence.reachable) {
      return this.#recoveryRequired(
        row,
        undefined,
        `the target is unreachable: ${evidence.errorMessage ?? evidence.errorCode ?? 'unknown'}`,
      )
    }
    if (evidence.lockError !== undefined) {
      return this.#recoveryRequired(
        row,
        undefined,
        `the target operation lock is unreadable: ${evidence.lockError}`,
      )
    }
    if (evidence.lock !== undefined && this.#targetLockIsLive(mode, evidence)) {
      return this.#recoveryRequired(
        row,
        undefined,
        'the target lock still proves a live worker',
      )
    }
    const recorded = this.#digestOf(row.current_release_digest)
    const consistent =
      recorded !== undefined &&
      evidence.currentDigest === recorded &&
      evidence.health.state === 'ready' &&
      evidence.linkValid &&
      evidence.identity?.gatewayId === gatewayId &&
      evidence.identity?.deploymentMode === mode &&
      (evidence.identity?.ownerControlInstanceId === undefined ||
        evidence.identity.ownerControlInstanceId === String(row.owner_control_instance_id)) &&
      evidence.process?.alive === true &&
      evidence.process.releaseDigest === recorded
    if (consistent) {
      const now = new Date(this.#now()).toISOString()
      this.#store.withTx(() => {
        this.#repo.run(
          'update_gateway_deployment',
          evidence.currentDigest ?? null,
          evidence.previousDigest ?? this.#digestOf(row.previous_release_digest) ?? null,
          evidence.health.rebootPersistent ? 1 : 0,
          JSON.stringify(evidence.health.checks),
          now,
          gatewayId,
        )
        this.#repo.run('update_gateway_state', 'ready', now, null, now, gatewayId)
        this.#store.audit(actorFor(this.#principal), 'gateway.recovery.orphan-ready', `gateway:${gatewayId}`, {
          currentReleaseDigest: evidence.currentDigest ?? null,
        })
      })
      return {
        gatewayId,
        outcome: 'not-switched-ready',
        reason: 'an orphaned busy slot was cleared from healthy target evidence',
      }
    }
    return this.#recoveryRequired(row, undefined, 'an orphaned busy slot has no trustworthy target evidence')
  }

  /**
   * Lock liveness is read where the recorded pid lives. Local locks name the
   * control process; SSH locks name a target-side worker and carry the remote
   * liveness result. Unknown remote evidence is treated as live: a restarted
   * control must never steal a target it could not inspect.
   */
  #targetLockIsLive(mode: GatewayDeploymentMode, evidence: GatewayTargetEvidence): boolean {
    if (evidence.lock === undefined) return false
    if (mode === 'ssh-managed') return evidence.lockWorkerAlive !== false
    return targetLockIsLive(evidence.lock)
  }

  #ownershipConflict(
    row: Record<string, unknown>,
    intent: GatewayOperationIntent,
    evidence: GatewayTargetEvidence,
  ): string | undefined {
    const gatewayId = String(row.gateway_id)
    const expectedOwner = String(row.owner_control_instance_id)
    if (evidence.identity !== undefined) {
      if (evidence.identity.gatewayId !== gatewayId) {
        return 'the target identity belongs to another gateway'
      }
      if (evidence.identity.deploymentMode !== String(row.deployment_mode)) {
        return 'the target identity uses another deployment mode'
      }
      if (
        evidence.identity.ownerControlInstanceId !== undefined &&
        evidence.identity.ownerControlInstanceId !== expectedOwner
      ) {
        return 'the target identity is owned by another control instance'
      }
    } else if (evidence.currentDigest !== undefined) {
      return 'a release is active but the target identity is missing'
    }
    if (evidence.currentDigest !== undefined) {
      if (evidence.configSha256 === undefined) {
        return 'the target config pointer is missing'
      }
      if (evidence.configSha256 !== intent.configSha256) {
        return 'the target config does not match the frozen intent'
      }
    }
    if (
      evidence.lock !== undefined &&
      evidence.lock.ownerControlInstanceId !== expectedOwner
    ) {
      return 'the target operation lock belongs to another control instance'
    }
    return undefined
  }

  #evidenceConsistent(
    row: Record<string, unknown>,
    intent: GatewayOperationIntent,
    evidence: GatewayTargetEvidence,
    expectedCurrent: string,
  ): boolean {
    return (
      evidence.reachable &&
      evidence.linkValid &&
      evidence.currentDigest === expectedCurrent &&
      evidence.health.state === 'ready' &&
      evidence.identity?.gatewayId === String(row.gateway_id) &&
      evidence.identity?.deploymentMode === String(row.deployment_mode) &&
      (evidence.identity?.ownerControlInstanceId === undefined ||
        evidence.identity.ownerControlInstanceId === String(row.owner_control_instance_id)) &&
      evidence.configSha256 === intent.configSha256 &&
      // The live process must execute the release the frozen state expects;
      // an alive-but-old process is never promoted to success.
      evidence.process?.alive === true &&
      evidence.process.releaseDigest === expectedCurrent
    )
  }

  #recoveryRequired(
    row: Record<string, unknown>,
    operationId: string | undefined,
    reason: string,
  ): GatewayRecoveryEntry {
    const now = new Date(this.#now()).toISOString()
    const gatewayId = String(row.gateway_id)
    this.#store.withTx(() => {
      if (operationId !== undefined) {
        this.#repo.run(
          'finish_gateway_operation',
          'failed',
          'RECOVERY_REQUIRED',
          now,
          operationId,
        )
      }
      this.#repo.run('update_gateway_state', 'failed', now, 'RECOVERY_REQUIRED', now, gatewayId)
      this.#store.audit(actorFor(this.#principal), 'gateway.recovery.required', `gateway:${gatewayId}`, {
        operationId: operationId ?? null,
        reason,
      })
    })
    return {
      gatewayId,
      ...(operationId === undefined ? {} : { operationId }),
      outcome: 'recovery-required',
      reason,
    }
  }

  #workerAlive(
    row: Record<string, unknown>,
    operationId: string,
    lockOperationId: string,
  ): GatewayRecoveryEntry {
    const now = new Date(this.#now()).toISOString()
    const gatewayId = String(row.gateway_id)
    this.#store.withTx(() => {
      // Keep the slot occupied: the lock proves a worker may still be running.
      this.#repo.run(
        'update_gateway_error',
        String(row.state),
        'RECOVERY_REQUIRED',
        (row.last_status_json ?? null) as string | null,
        now,
        gatewayId,
      )
      this.#store.audit(actorFor(this.#principal), 'gateway.recovery.worker-alive', `gateway:${gatewayId}`, {
        operationId,
        lockOperationId,
      })
    })
    return {
      gatewayId,
      operationId,
      outcome: 'worker-alive',
      reason: `target lock ${lockOperationId} is still live; no mutation is attempted`,
    }
  }

  #finalizeRecoveryOperation(
    operationId: string,
    state: 'succeeded' | 'failed',
    errorCode: string | null,
  ): void {
    this.#repo.run(
      'finish_gateway_operation',
      state,
      errorCode,
      new Date(this.#now()).toISOString(),
      operationId,
    )
  }

  #finalizeRecovery(
    row: Record<string, unknown>,
    operationId: string,
    intent: GatewayOperationIntent,
    options: {
      operationState: 'succeeded' | 'failed'
      errorCode?: string
      gatewayState: GatewayState
      errorCodeGateway?: string
      deployment?: { current: string; previous: string | null | undefined }
      rebootPersistent?: boolean
      checks?: readonly { readonly name: string; readonly ok: boolean; readonly detail: string }[]
      outcome: GatewayRecoveryEntry['outcome']
      reason: string
    },
  ): void {
    const now = new Date(this.#now()).toISOString()
    const gatewayId = String(row.gateway_id)
    this.#store.withTx(() => {
      this.#finalizeRecoveryOperation(
        operationId,
        options.operationState,
        options.errorCode ?? null,
      )
      if (options.deployment !== undefined) {
        this.#repo.run(
          'update_gateway_deployment',
          options.deployment.current,
          options.deployment.previous ?? null,
          options.rebootPersistent === undefined
            ? ((row.reboot_persistent ?? null) as number | null)
            : options.rebootPersistent
              ? 1
              : 0,
          options.checks === undefined
            ? ((row.last_status_json ?? null) as string | null)
            : JSON.stringify(options.checks),
          now,
          gatewayId,
        )
      }
      this.#repo.run(
        'update_gateway_state',
        options.gatewayState,
        options.gatewayState === 'ready' ? now : String(row.last_checked_at ?? ''),
        options.errorCodeGateway ?? null,
        now,
        gatewayId,
      )
      this.#store.audit(actorFor(this.#principal), `gateway.recovery.${options.outcome}`, `gateway:${gatewayId}`, {
        operationId,
        kind: intent.kind,
        fromReleaseDigest: intent.fromReleaseDigest,
        toReleaseDigest: intent.toReleaseDigest,
        recoveryTargetDigest: intent.recoveryTargetDigest ?? null,
        reason: options.reason,
      })
    })
  }

  #configOwnerOrUndefined(): string | undefined {
    try {
      return this.#configOwner()
    } catch {
      return undefined
    }
  }

  #configOf(row: Record<string, unknown>): GatewayConfig {
    return {
      schemaVersion: 1,
      gatewayId: String(row.gateway_id) as GatewayId,
      listeners: parseListeners(row),
      limits: parseLimits(row),
    }
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  #configOwner(): string {
    // The durable control-instance id is minted by the PKI/bootstrap path and
    // persisted in the same gateways repository. A gateway is never created
    // under a placeholder owner: the enrollment preflight compares this value.
    const instance = this.#repo.get('get_control_instance')
    const instanceId = instance?.instance_id
    if (typeof instanceId !== 'string' || instanceId.length === 0) {
      throw new GatewayServiceError(
        'PKI_STATE_INVALID',
        'control instance identity is not initialized',
      )
    }
    return instanceId
  }

  #requireRow(gatewayId: string) {
    const row = this.#repo.get('get_gateway', gatewayId)
    if (row === undefined) {
      throw new GatewayServiceError('NOT_FOUND', 'gateway does not exist', { gatewayId })
    }
    return row
  }

  #digestOf(value: unknown): string | undefined {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : undefined
  }

  #defaultListeners(routeId: RouteId): GatewayListener[] {
    return [
      {
        bind: this.#config.bindHost,
        port: this.#config.bootstrapPort,
        routeId,
        service: 'bootstrap',
        target: { host: '127.0.0.1', port: this.#config.controlBootstrapPort },
      },
      {
        bind: this.#config.bindHost,
        port: this.#config.mtlsPort,
        routeId,
        service: 'mtls',
        target: { host: '127.0.0.1', port: this.#config.controlMtlsPort },
      },
    ]
  }

  #validatedListeners(
    gatewayId: string,
    listeners: readonly GatewayListener[],
    limits: GatewayLimits,
  ): GatewayListener[] {
    const parsed = gatewayConfigSchema.safeParse({
      schemaVersion: 1,
      gatewayId,
      listeners: [...listeners],
      limits,
    })
    if (!parsed.success) {
      throw new GatewayServiceError(
        'INVALID_REQUEST',
        `gateway config is invalid: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
        { issues: parsed.error.issues },
      )
    }
    return parsed.data.listeners
  }

  #releaseCandidates(): {
    candidates: Array<{ directory: string; manifest: GatewayReleaseManifest }>
    errors: string[]
  } {
    const candidates: Array<{ directory: string; manifest: GatewayReleaseManifest }> = []
    const errors: string[] = []
    for (const directory of this.#config.releaseDirectories) {
      try {
        candidates.push({ directory, manifest: readGatewayReleaseManifest(directory) })
      } catch (error) {
        errors.push(`${directory}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { candidates, errors }
  }

  #selectRelease(digest: string | undefined): {
    directory: string
    manifest: GatewayReleaseManifest
  } {
    const { candidates, errors } = this.#releaseCandidates()
    if (candidates.length === 0) {
      throw new GatewayServiceError(
        'RELEASE_MISSING',
        'no packed gateway release is configured',
        { releaseDirectories: this.#config.releaseDirectories, errors },
      )
    }
    if (digest !== undefined) {
      const match = candidates.find((candidate) => candidate.manifest.releaseDigest === digest)
      if (match === undefined) {
        throw new GatewayServiceError('NOT_FOUND', 'the requested release digest is not configured', {
          releaseDigest: digest,
        })
      }
      return match
    }
    if (candidates.length > 1) {
      throw new GatewayServiceError(
        'INVALID_REQUEST',
        'multiple gateway releases are configured; releaseDigest is required',
        { releaseDigests: candidates.map((candidate) => candidate.manifest.releaseDigest) },
      )
    }
    return candidates[0] as { directory: string; manifest: GatewayReleaseManifest }
  }

  /** Map the shared compatibility decision onto the closed gateway error set. */
  #assertCompatibleEdge(
    fromManifest: GatewayReleaseManifest,
    toDigest: string | undefined,
    details: Record<string, unknown>,
  ): void {
    try {
      assertGatewayCompatibleEdge({ fromManifest, toDigest: this.#digestOf(toDigest) })
    } catch (error) {
      if (!(error instanceof GatewayReleaseError)) throw error
      throw new GatewayServiceError('ROLLBACK_INCOMPATIBLE', error.message, details)
    }
  }

  /**
   * Rollback gate: read and fully verify the actual current/previous
   * releases, require the frozen current digest, and require the target to be
   * declared compatible. This runs before the gateway slot is occupied.
   */
  async #verifyRollbackCompatibility(
    row: Record<string, unknown>,
    targetDigest: string,
  ): Promise<void> {
    const details = {
      gatewayId: String(row.gateway_id),
      targetDigest,
    }
    try {
      if (String(row.deployment_mode) === 'local-managed') {
        const home = this.#config.gatewayHome
        if (home === undefined) {
          throw new GatewayReleaseError(
            'ROLLBACK_INCOMPATIBLE',
            'the local-managed gateway HOME is not configured',
          )
        }
        await readHomeRollbackEvidence({
          home,
          expectedCurrentDigest: this.#digestOf(row.current_release_digest),
          expectedTargetDigest: targetDigest,
        })
        return
      }
      // ssh-managed: local `releaseDirectories` are not target evidence. Read
      // the actual remote current/previous links and verify both release trees
      // before the slot is occupied; activation is then a directed restore of
      // the frozen target digest (never a remote previous-pointer swap).
      const provisioner = this.#provisionerFor('ssh-managed')
      if (provisioner.inspect === undefined || provisioner.restore === undefined) {
        throw new GatewayReleaseError(
          'ROLLBACK_INCOMPATIBLE',
          'the ssh-managed target cannot prove and activate a directed rollback',
        )
      }
      const evidence = await provisioner.inspect(this.#targetOf(row))
      if (!evidence.reachable) {
        throw new GatewayReleaseError(
          'ROLLBACK_INCOMPATIBLE',
          `the ssh-managed target could not be inspected: ${
            evidence.errorMessage ?? evidence.errorCode ?? 'unknown'
          }`,
        )
      }
      if (evidence.lockError !== undefined) {
        throw new GatewayReleaseError(
          'ROLLBACK_INCOMPATIBLE',
          `the remote operation lock is unreadable: ${evidence.lockError}`,
        )
      }
      const expectedCurrent = this.#digestOf(row.current_release_digest)
      if (expectedCurrent === undefined || evidence.currentDigest !== expectedCurrent) {
        throw new GatewayReleaseError(
          'ROLLBACK_INCOMPATIBLE',
          `the remote current release (${evidence.currentDigest ?? 'none'}) does not match the recorded ${expectedCurrent ?? 'none'}`,
        )
      }
      if (evidence.previousDigest !== targetDigest) {
        throw new GatewayReleaseError(
          'ROLLBACK_INCOMPATIBLE',
          `the remote previous release (${evidence.previousDigest ?? 'none'}) does not match the frozen target ${targetDigest}`,
        )
      }
      const currentEvidence = evidence.releases.find(
        (release) => release.digest === expectedCurrent,
      )
      const targetEvidence = evidence.releases.find(
        (release) => release.digest === targetDigest,
      )
      if (currentEvidence?.verified !== true) {
        throw new GatewayReleaseError(
          'ROLLBACK_INCOMPATIBLE',
          'the remote current release tree could not be verified',
        )
      }
      if (targetEvidence?.verified !== true) {
        throw new GatewayReleaseError(
          'ROLLBACK_INCOMPATIBLE',
          'the remote rollback target tree could not be verified',
        )
      }
      assertGatewayCompatibleEdge({
        fromManifest: {
          releaseDigest: currentEvidence.digest,
          compatibleUpTo: currentEvidence.compatibleUpTo,
        },
        toDigest: targetDigest,
      })
    } catch (error) {
      if (!(error instanceof GatewayReleaseError)) throw error
      throw new GatewayServiceError('ROLLBACK_INCOMPATIBLE', error.message, details)
    }
  }

  #provisionerFor(mode: GatewayDeploymentMode): GatewayProvisioner {
    const existing = this.#provisioners.get(mode)
    if (existing !== undefined) return existing
    let created: GatewayProvisioner
    if (mode === 'local-managed') {
      if (this.#config.gatewayHome === undefined) {
        throw new GatewayServiceError('INVALID_REQUEST', 'local-managed deployment requires HOME')
      }
      created = new LocalGatewayProvisioner({
        home: this.#config.gatewayHome,
        systemctlBinary: this.#config.systemctlBinary,
        serviceManager: this.#config.serviceManager,
        healthTimeoutMs: this.#config.healthTimeoutMs,
      })
    } else if (mode === 'ssh-managed') {
      created = new SshGatewayProvisioner({
        knownHostsPath: this.#config.gatewayKnownHostsPath,
        ...(this.#config.identityFile === undefined
          ? {}
          : { identityFile: this.#config.identityFile }),
        sshBinary: this.#config.sshBinary,
        scpBinary: this.#config.scpBinary,
        sshKeyscanBinary: this.#config.sshKeyscanBinary,
        sshTimeoutMs: this.#config.sshTimeoutMs,
        transferTimeoutMs: this.#config.transferTimeoutMs,
        healthTimeoutMs: this.#config.healthTimeoutMs,
      })
    } else {
      created = new AttachedGatewayProvisioner()
    }
    this.#provisioners.set(mode, created)
    return created
  }

  #targetOf(row: Record<string, unknown>): GatewayDeploymentTarget {
    const mode = String(row.deployment_mode) as GatewayDeploymentMode
    return {
      gatewayId: String(row.gateway_id) as GatewayId,
      deploymentMode: mode,
      routeId: String(row.route_id) as RouteId,
      listeners: parseListeners(row),
      limits: parseLimits(row),
      ...(typeof row.host === 'string' ? { host: row.host } : {}),
      ...(typeof row.ssh_user === 'string' ? { sshUser: row.ssh_user } : {}),
      ...(typeof row.ssh_port === 'number' ? { sshPort: row.ssh_port } : {}),
      ...(typeof row.identity_file === 'string' ? { identityFile: row.identity_file } : {}),
      ...(typeof row.host_key_fingerprint === 'string'
        ? { hostKeyFingerprint: row.host_key_fingerprint }
        : {}),
    }
  }

  #provisionInput(
    row: Record<string, unknown>,
    operationId: string,
    releaseDirectory?: string,
  ): {
    target: GatewayDeploymentTarget
    config: GatewayConfig
    releaseDirectory?: string
    operationId: string
    ownerControlInstanceId: string
  } {
    const target = this.#targetOf(row)
    return {
      target,
      config: {
        schemaVersion: 1,
        gatewayId: target.gatewayId,
        listeners: [...target.listeners],
        limits: target.limits,
      },
      ...(releaseDirectory === undefined ? {} : { releaseDirectory }),
      operationId,
      ownerControlInstanceId: String(row.owner_control_instance_id),
    }
  }

  #view(row: Record<string, unknown>): GatewayAdminView {
    const lastCheckedAt = row.last_checked_at
    const errorCode = row.error_code
    return {
      id: String(row.gateway_id),
      deploymentMode: String(row.deployment_mode) as GatewayDeploymentMode,
      state: String(row.state) as GatewayState,
      ownerControlInstanceId: String(row.owner_control_instance_id),
      routeId: String(row.route_id),
      listeners: parseListeners(row),
      limits: parseLimits(row),
      ...(typeof row.host === 'string' ? { host: row.host } : {}),
      ...(typeof row.ssh_user === 'string' ? { sshUser: row.ssh_user } : {}),
      ...(typeof row.ssh_port === 'number' ? { sshPort: row.ssh_port } : {}),
      ...(typeof row.identity_file === 'string' ? { identityFile: row.identity_file } : {}),
      ...(this.#digestOf(row.current_release_digest) === undefined
        ? {}
        : { currentReleaseDigest: String(row.current_release_digest) }),
      ...(this.#digestOf(row.previous_release_digest) === undefined
        ? {}
        : { previousReleaseDigest: String(row.previous_release_digest) }),
      ...(row.reboot_persistent === null || row.reboot_persistent === undefined
        ? {}
        : { rebootPersistent: Number(row.reboot_persistent) === 1 }),
      ...(typeof lastCheckedAt === 'string' ? { lastCheckedAt } : {}),
      ...(typeof errorCode === 'string' && errorCode.length > 0 ? { errorCode } : {}),
      updatedAt: String(row.updated_at),
    }
  }

  #operationView(row: Record<string, unknown>): GatewayOperationView {
    const from = this.#digestOf(row.from_release_digest)
    const to = this.#digestOf(row.to_release_digest)
    const errorCode = row.error_code
    return {
      operationId: String(row.operation_id),
      gatewayId: String(row.gateway_id),
      kind: String(row.kind) as GatewayOperationView['kind'],
      state: String(row.state) as GatewayOperationView['state'],
      requestKey: String(row.request_key),
      ...(from === undefined ? {} : { fromReleaseDigest: from }),
      ...(to === undefined ? {} : { toReleaseDigest: to }),
      ...(typeof errorCode === 'string' && errorCode.length > 0
        ? { errorCode: closedGatewayErrorCode(errorCode) }
        : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }

  async #runOperation(
    kind: 'deploy' | 'upgrade' | 'rollback' | 'set-config',
    input: { readonly requestKey: string; readonly gatewayId: string },
    prepare: (
      row: Record<string, unknown>,
      operationId: string,
    ) =>
      | Promise<{
          run: () => Promise<{
            result: ProvisionResult
            to?: string
            applyGatewayState?: boolean
          }>
          to?: string
          config?: GatewayConfig
          rollbackTarget?: string
        }>
      | {
          run: () => Promise<{
            result: ProvisionResult
            to?: string
            applyGatewayState?: boolean
          }>
          to?: string
          config?: GatewayConfig
          rollbackTarget?: string
        },
  ): Promise<{ gateway: GatewayAdminView; operation: GatewayOperationView }> {
    if (!this.#config.enabled && kind !== 'set-config') {
      throw new GatewayServiceError(
        'RECOVERY_REQUIRED',
        'gateway provisioning is disabled by configuration',
      )
    }
    const scope = scopeFor(this.#principal)
    const requestHash = sha256(
      JSON.stringify({ kind, gatewayId: input.gatewayId, payload: input }),
    )
    const replay = this.#repo.get('get_gateway_operation_by_request', scope, input.requestKey)
    if (replay !== undefined) {
      if (String(replay.request_hash) !== requestHash) {
        throw new GatewayServiceError(
          'OPERATION_CONFLICT',
          'requestKey was already used with a different payload',
          { requestKey: input.requestKey },
        )
      }
      return {
        gateway: this.#view(this.#requireRow(input.gatewayId)),
        operation: this.#operationView(replay),
      }
    }
    const row = this.#requireRow(input.gatewayId)
    this.#assertSlotFree(row)
    const operationId = `gop_${sha256(`${scope}\0${input.requestKey}`).slice(0, 32)}`
    // Every gate/validation runs before the slot is occupied: a rejected
    // preflight leaves the gateway row untouched and never leaves a permanent
    // `deploying`/`upgrading` residue.
    const prepared = await prepare(row, operationId)

    const now = new Date(this.#now()).toISOString()
    const from = this.#digestOf(row.current_release_digest)
    const busyState = kind === 'deploy' ? 'deploying' : 'upgrading'
    const intentConfig = prepared.config ?? this.#configOf(row)
    const intent: GatewayOperationIntent = {
      schemaVersion: 1,
      operationId,
      gatewayId: input.gatewayId,
      kind,
      ownerControlInstanceId: String(row.owner_control_instance_id),
      fromReleaseDigest: from ?? null,
      toReleaseDigest: this.#digestOf(prepared.to) ?? null,
      rollbackTargetDigest:
        this.#digestOf(prepared.rollbackTarget) ?? from ?? null,
      configSha256: gatewayConfigHash(intentConfig),
      stage: 'intent',
      createdAt: now,
    }
    this.#store.withTx(() => {
      // CAS on the occupied slot: re-read inside the write transaction so a
      // concurrent writer (another control instance) cannot race the gate.
      const fresh = this.#requireRow(input.gatewayId)
      if (
        this.#isBusy(fresh) ||
        String(fresh.state) !== String(row.state) ||
        String(fresh.updated_at) !== String(row.updated_at) ||
        this.#digestOf(fresh.current_release_digest) !== this.#digestOf(row.current_release_digest) ||
        this.#digestOf(fresh.previous_release_digest) !== this.#digestOf(row.previous_release_digest)
      ) {
        throw new GatewayServiceError(
          'OPERATION_BUSY',
          'the gateway slot changed before the operation could start',
          { gatewayId: input.gatewayId, state: String(fresh.state) },
        )
      }
      this.#repo.run(
        'insert_gateway_operation',
        operationId,
        input.gatewayId,
        kind,
        scope,
        input.requestKey,
        requestHash,
        from ?? null,
        null,
        now,
        now,
      )
      // Freeze the recovery intent in the same transaction that occupies the
      // slot, before any target-side side effect exists.
      this.#repo.run(
        'set_gateway_operation_intent',
        intent.toReleaseDigest,
        intent.ownerControlInstanceId,
        intent.stage,
        intent.configSha256,
        intent.rollbackTargetDigest,
        serializeIntent(intent),
        now,
        operationId,
      )
      if (kind !== 'set-config') {
        this.#repo.run(
          'update_gateway_error',
          busyState,
          null,
          row.last_status_json ?? null,
          now,
          input.gatewayId,
        )
      }
      this.#store.audit(actorFor(this.#principal), `gateway.${kind}.started`, `gateway:${input.gatewayId}`, {
        operationId,
        fromReleaseDigest: from ?? null,
      })
    })

    const run = async (): Promise<{ gateway: GatewayAdminView; operation: GatewayOperationView }> => {
      let result: ProvisionResult
      let targetDigest: string | undefined
      let applyGatewayState = true
      let locked = false
      const provisioner = this.#provisionerFor(
        String(row.deployment_mode) as GatewayDeploymentMode,
      )
      const lockInput: ProvisionInput = {
        ...this.#provisionInput(row, operationId),
        ...(prepared.config === undefined ? {} : { config: prepared.config }),
      }
      // A pending set-config only persists desired config; there is no target
      // mutation to guard and no target lock is written.
      const locksTarget = kind !== 'set-config' || String(row.state) === 'ready'
      try {
      try {
        if (locksTarget && provisioner.beginIntent !== undefined) {
          try {
            await provisioner.beginIntent(lockInput, intent)
            locked = true
          } catch (error) {
            throw new GatewayServiceError(
              'RECOVERY_REQUIRED',
              `the target intent lock was refused: ${
                error instanceof Error ? error.message : String(error)
              }`,
              { gatewayId: input.gatewayId, operationId },
            )
          }
        }
        const applied = await prepared.run()
        result = applied.result
        targetDigest = applied.to ?? result.releaseDigest
        applyGatewayState = applied.applyGatewayState ?? true
      } catch (error) {
        const code = error instanceof GatewayServiceError ? error.code : 'INTERNAL'
        const finishedAt = new Date(this.#now()).toISOString()
        // Defensive: a preflight error thrown after the slot was occupied must
        // restore the previous state (only while this operation still owns the
        // busy slot), never leave the gateway permanently busy.
        const preflight =
          error instanceof GatewayServiceError &&
          ['OPERATION_BUSY', 'OPERATION_CONFLICT', 'ROLLBACK_INCOMPATIBLE', 'INVALID_REQUEST', 'RECOVERY_REQUIRED'].includes(code)
        this.#store.withTx(() => {
          this.#repo.run(
            'finish_gateway_operation',
            'failed',
            closedGatewayErrorCode(code) ?? 'INTERNAL',
            finishedAt,
            operationId,
          )
          if (!preflight) {
            this.#repo.run(
              'update_gateway_error',
              'failed',
              closedGatewayErrorCode(code) ?? 'INTERNAL',
              row.last_status_json ?? null,
              finishedAt,
              input.gatewayId,
            )
          } else if (kind !== 'set-config') {
            const current = this.#repo.get('get_gateway', input.gatewayId)
            if (current !== undefined && String(current.state) === busyState) {
              this.#repo.run(
                'update_gateway_error',
                String(row.state),
                typeof row.error_code === 'string' ? row.error_code : null,
                row.last_status_json ?? null,
                finishedAt,
                input.gatewayId,
              )
            }
          }
          this.#store.audit(
            actorFor(this.#principal),
            `gateway.${kind}.failed`,
            `gateway:${input.gatewayId}`,
            { operationId, code, stateChanged: !preflight },
          )
        })
        throw error
      }

      const finishedAt = new Date(this.#now()).toISOString()
      const operationSucceeded = result.state === 'ready' && result.errorCode === undefined
      const gatewayState: GatewayState =
        result.state === 'ready'
          ? 'ready'
          : result.state === 'unavailable'
            ? 'unavailable'
            : 'failed'
      const dtoError = closedGatewayErrorCode(result.errorCode)
      this.#store.withTx(() => {
        this.#repo.run(
          'finish_gateway_operation',
          operationSucceeded ? 'succeeded' : 'failed',
          dtoError ?? null,
          finishedAt,
          operationId,
        )
        if (targetDigest !== undefined) {
          this.#repo.run(
            'update_gateway_deployment',
            result.releaseDigest ??
              (operationSucceeded ? targetDigest : this.#digestOf(row.current_release_digest) ?? null),
            result.previousReleaseDigest ??
              (result.releaseDigest === undefined ? null : this.#digestOf(row.current_release_digest) ?? null),
            result.rebootPersistent ? 1 : 0,
            JSON.stringify(result.checks),
            finishedAt,
            input.gatewayId,
          )
        }
        if (applyGatewayState) {
          this.#repo.run(
            'update_gateway_state',
            gatewayState,
            result.state === 'ready' ? finishedAt : String(row.last_checked_at ?? ''),
            dtoError ?? null,
            finishedAt,
            input.gatewayId,
          )
        }
        this.#store.audit(
          actorFor(this.#principal),
          operationSucceeded ? `gateway.${kind}.succeeded` : `gateway.${kind}.failed`,
          `gateway:${input.gatewayId}`,
          {
            operationId,
            state: result.state,
            releaseDigest: result.releaseDigest ?? null,
            errorCode: result.errorCode ?? null,
            checks: result.checks,
          },
        )
      })
      return {
        gateway: this.#view(this.#requireRow(input.gatewayId)),
        operation: this.#operationView(
          this.#repo.get('get_gateway_operation', operationId) as Record<string, unknown>,
        ),
      }
      } finally {
        if (locked && provisioner.endIntent !== undefined) {
          // A lost release only leaves a stale lock; recovery re-reads the
          // kernel start time before trusting or clearing it.
          await provisioner.endIntent(lockInput).catch(() => undefined)
        }
      }
    }

    return this.#withLock(input.gatewayId, run)
  }

  #isBusy(row: Record<string, unknown>): boolean {
    return String(row.state) === 'deploying' || String(row.state) === 'upgrading'
  }

  #assertSlotFree(row: Record<string, unknown>): void {
    if (this.#recovering) {
      throw new GatewayServiceError(
        'OPERATION_BUSY',
        'gateway recovery is in progress; new mutations are refused',
        { gatewayId: String(row.gateway_id) },
      )
    }
    if (!this.#isBusy(row)) return
    throw new GatewayServiceError('OPERATION_BUSY', 'another gateway operation is running', {
      gatewayId: String(row.gateway_id),
      state: String(row.state),
    })
  }

  #withLock<T>(gatewayId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(gatewayId) ?? Promise.resolve()
    const next = previous.then(run, run)
    // Keep the lock chain non-rejecting: a failed operation still releases the
    // slot, and the caller's rejection is the only visible error.
    const lock = next.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (this.#locks.get(gatewayId) === lock) this.#locks.delete(gatewayId)
    })
    this.#locks.set(gatewayId, lock)
    return next
  }
}

/** Row shape used by `update_gateway_identity_file` (see repository). */
function targetRowWith(row: Record<string, unknown>, result: StatusResult): Record<string, unknown> {
  if (result.state === 'ready') return row
  return {
    ...row,
    state: result.state === 'unavailable' ? 'unavailable' : 'failed',
    error_code: result.errorCode === undefined ? row.error_code : closedGatewayErrorCode(result.errorCode),
    last_checked_at: new Date().toISOString(),
  }
}

export type { GatewaysStatementName }
