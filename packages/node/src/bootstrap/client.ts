/**
 * Bootstrap orchestration (gateway-plan §2.2): descriptor → identity → claim/
 * resume → trust validation → release install → PKI/config/boot → services.
 *
 * A rerun always reuses the same `installId`, `attemptId` and P-256 key. If a
 * previous response was lost, the client resumes the same claim with a new
 * challenge instead of redeeming or minting a second identity.
 *
 * @module @starhive/node/bootstrap/client
 */
import type {
  BootstrapChallenge,
  BootstrapClaimResult,
  BootstrapPublicDescriptor,
} from '@starhive/contracts'
import { validateClaimResult } from './claim.js'
import { BootstrapClientError, bootstrapErrorCode } from './errors.js'
import {
  installBootAssets,
  installPkiGeneration,
  installRelease,
  loadReleaseManifest,
  startServices,
  writeBrokerConfig,
  writeLaunchState,
  type StartResult,
} from './install.js'
import {
  createReleaseFetcher,
  type FetchedRelease,
  type ReleaseFetcher,
} from './release.js'
import {
  NOOP_LOGGER,
  acquireInstallLock,
  clearRepairCandidate,
  ensureInstallSlot,
  inspectExistingInstall,
  loadOrCreateIdentity,
  loadOrCreateRepairCandidate,
  persistRepairIdentity,
  readClaimCache,
  readRepairCandidateClaim,
  resolveDataDir,
  writeClaimCache,
  writeRepairCandidateClaim,
  type BootstrapIdentity,
  type BootstrapLogger,
  type ClaimCache,
} from './state.js'
import {
  parseChallenge,
  parseClaimResult,
  parseDescriptor,
  PinnedBootstrapHttp,
  trustDescriptor,
  buildClaimBody,
  buildResumeBody,
  type TrustedDescriptor,
} from './transport.js'

export interface BootstrapHttp {
  post<T>(path: string, body: unknown, parse: (value: unknown) => T): Promise<T>
}

export interface BootstrapRunOptions {
  readonly descriptorBase64: string
  /** Rendered argv credential; never logged or persisted. */
  readonly ticket?: string
  readonly dataDir?: string
  /** Artifact root containing `assets/boot.sh` and the unit templates. */
  readonly assetRoot?: string
  readonly migrateInstall?: boolean
  /** Explicit local repair: requires a recovery-purpose ticket (§7.5). */
  readonly repair?: boolean
  /** `false` installs files but does not start units (tests/dry run). */
  readonly start?: boolean
  readonly now?: () => number
  readonly logger?: BootstrapLogger
  readonly http?: BootstrapHttp
  readonly releaseFetcher?: ReleaseFetcher
}

export interface BootstrapRunResult {
  readonly controlInstanceId: string
  readonly installId: string
  readonly deviceId: string
  readonly enrollmentId: string
  readonly identityGeneration: number
  readonly releaseDigest: string
  readonly pkiGenerationPath: string
  readonly service: StartResult | undefined
  /** True for a recovery repair; the device is pending until approved. */
  readonly repaired?: boolean
}

const CLAIM_RETRY_CODES = new Set([
  'TICKET_INVALID',
  'CLAIM_CONFLICT',
  'CLAIM_RECOVERY_EXPIRED',
])

function httpFor(trusted: TrustedDescriptor, override?: BootstrapHttp): BootstrapHttp {
  return override ?? new PinnedBootstrapHttp(trusted)
}

async function challenge(http: BootstrapHttp): Promise<BootstrapChallenge> {
  return http.post('/challenges', undefined, parseChallenge)
}

function resumeBody(
  trusted: TrustedDescriptor,
  identity: BootstrapIdentity,
  challengeRow: BootstrapChallenge,
): Record<string, unknown> {
  return buildResumeBody({
    descriptor: trusted.descriptor,
    attemptId: identity.attemptId,
    installId: identity.installId,
    spkiDer: identity.spkiDer,
    privateKey: identity.privateKey,
    challengeId: challengeRow.challengeId,
  })
}

function claimBody(
  trusted: TrustedDescriptor,
  identity: BootstrapIdentity,
  challengeRow: BootstrapChallenge,
  ticket: string,
  purpose?: 'recovery',
): Record<string, unknown> {
  return buildClaimBody(
    {
      descriptor: trusted.descriptor,
      attemptId: identity.attemptId,
      installId: identity.installId,
      spkiDer: identity.spkiDer,
      privateKey: identity.privateKey,
      challengeId: challengeRow.challengeId,
    },
    ticket,
    purpose,
  )
}

async function resumeClaim(
  http: BootstrapHttp,
  trusted: TrustedDescriptor,
  identity: BootstrapIdentity,
): Promise<BootstrapClaimResult> {
  const row = await challenge(http)
  return http.post(
    `/claims/${identity.attemptId}/resume`,
    resumeBody(trusted, identity, row),
    parseClaimResult,
  )
}

async function claimOrResume(
  http: BootstrapHttp,
  trusted: TrustedDescriptor,
  identity: BootstrapIdentity,
  ticket: string | undefined,
  logger: BootstrapLogger,
  purpose?: 'recovery',
): Promise<BootstrapClaimResult> {
  if (ticket !== undefined) {
    try {
      const row = await challenge(http)
      return await http.post(
        '/claims',
        claimBody(trusted, identity, row, ticket, purpose),
        parseClaimResult,
      )
    } catch (error) {
      if (!CLAIM_RETRY_CODES.has(bootstrapErrorCode(error))) throw error
      logger.warn('ticket could not be redeemed; trying claim resume', {
        code: bootstrapErrorCode(error),
      })
    }
  }
  logger.info('resuming the persisted claim attempt')
  return resumeClaim(http, trusted, identity)
}

function parseCachedClaim(
  value: unknown,
  descriptor: BootstrapPublicDescriptor,
  identity: BootstrapIdentity,
  label: string,
): BootstrapClaimResult | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BootstrapClientError('IDENTITY_CORRUPT', `${label} is malformed`)
  }
  const cache = value as Record<string, unknown>
  if (
    cache.schemaVersion !== 1 ||
    cache.controlInstanceId !== descriptor.instanceId ||
    cache.installId !== identity.installId ||
    cache.attemptId !== identity.attemptId
  ) {
    throw new BootstrapClientError('IDENTITY_CORRUPT', `${label} belongs to another install`)
  }
  return parseClaimResult(cache.result)
}

function cachedClaim(
  dataDir: string,
  descriptor: BootstrapPublicDescriptor,
  identity: BootstrapIdentity,
): BootstrapClaimResult | undefined {
  return parseCachedClaim(readClaimCache(dataDir), descriptor, identity, 'claim cache')
}

function cachedRepairClaim(
  dataDir: string,
  descriptor: BootstrapPublicDescriptor,
  identity: BootstrapIdentity,
): BootstrapClaimResult | undefined {
  return parseCachedClaim(
    readRepairCandidateClaim(dataDir),
    descriptor,
    identity,
    'repair claim cache',
  )
}

function claimCacheRecord(
  descriptor: BootstrapPublicDescriptor,
  identity: BootstrapIdentity,
  result: BootstrapClaimResult,
  now: () => number,
): ClaimCache {
  return {
    schemaVersion: 1,
    controlInstanceId: descriptor.instanceId,
    installId: identity.installId,
    attemptId: identity.attemptId,
    receivedAt: new Date(now()).toISOString(),
    result,
  }
}

function cacheClaim(
  dataDir: string,
  descriptor: BootstrapPublicDescriptor,
  identity: BootstrapIdentity,
  result: BootstrapClaimResult,
  now: () => number,
): void {
  writeClaimCache(dataDir, claimCacheRecord(descriptor, identity, result, now))
}

function cacheRepairClaim(
  dataDir: string,
  descriptor: BootstrapPublicDescriptor,
  identity: BootstrapIdentity,
  result: BootstrapClaimResult,
  now: () => number,
): void {
  writeRepairCandidateClaim(dataDir, claimCacheRecord(descriptor, identity, result, now))
}

/**
 * Repair only the local identity from a recovery-purpose ticket (§7.5).
 * A join ticket is rejected by control; this path never creates a device,
 * fetches a release or starts services. The result is a pending enrollment.
 *
 * The candidate attempt id/key is persisted **before** the first request and
 * resumed idempotently: a lost response, power cut or process exit replays the
 * same attempt (claim → resume) instead of minting a second identity. The
 * current identity is replaced only after the claim validates.
 */
async function runRepair(
  options: BootstrapRunOptions,
  trusted: TrustedDescriptor,
  dataDir: string,
  now: () => number,
  logger: BootstrapLogger,
): Promise<BootstrapRunResult> {
  ensureInstallSlot(dataDir, trusted.descriptor.instanceId)
  const lock = acquireInstallLock(dataDir)
  try {
    const candidate = loadOrCreateRepairCandidate(
      dataDir,
      trusted.descriptor.instanceId,
      now,
    )
    const identity = candidate.identity
    if (candidate.created && options.ticket === undefined) {
      throw new BootstrapClientError(
        'TICKET_INVALID',
        'repair requires a recovery-purpose enrollment ticket',
      )
    }
    logger.info('repair candidate ready', {
      installId: identity.installId,
      attemptId: identity.attemptId,
      resumed: !candidate.created,
    })

    const http = httpFor(trusted, options.http)
    let claim = cachedRepairClaim(dataDir, trusted.descriptor, identity)
    if (claim === undefined) {
      claim = await claimOrResume(
        http,
        trusted,
        identity,
        options.ticket,
        logger,
        'recovery',
      )
      // Persist immediately: the certificate is already issued on control.
      cacheRepairClaim(dataDir, trusted.descriptor, identity, claim, now)
    } else {
      logger.info('using the persisted repair claim result')
    }
    validateClaimResult(claim, trusted, identity, now())
    installPkiGeneration(dataDir, claim.identityGeneration, claim, identity)
    writeBrokerConfig(dataDir, claim, identity)
    persistRepairIdentity(dataDir, identity)
    clearRepairCandidate(dataDir)
    logger.warn('identity repaired locally; the device is pending re-approval', {
      deviceId: claim.deviceId,
      enrollmentId: claim.enrollmentId,
      identityGeneration: claim.identityGeneration,
    })
    return {
      controlInstanceId: claim.config.controlInstanceId,
      installId: identity.installId,
      deviceId: claim.deviceId,
      enrollmentId: claim.enrollmentId,
      identityGeneration: claim.identityGeneration,
      releaseDigest: '',
      pkiGenerationPath: `pki/generations/${claim.identityGeneration}`,
      service: undefined,
      repaired: true,
    }
  } finally {
    lock.release()
  }
}

function defaultAssetRoot(): string {
  const env = process.env.STARHIVE_BOOTSTRAP_ASSET_ROOT
  if (env === undefined || env.length === 0) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_MISSING', 'asset root is not configured')
  }
  return env
}

/** Run the complete bootstrap flow. The ticket lives only in this call stack. */
export async function runBootstrap(options: BootstrapRunOptions): Promise<BootstrapRunResult> {
  const logger = options.logger ?? NOOP_LOGGER
  const now = options.now ?? Date.now
  const descriptor = parseDescriptor(options.descriptorBase64)
  const trusted = trustDescriptor(descriptor, now())
  const dataDir = resolveDataDir(options.dataDir)

  if (options.repair === true) {
    return runRepair(options, trusted, dataDir, now, logger)
  }

  if (options.migrateInstall === true) {
    // WP14 owns the actual migration. Verify the local facts and stop before
    // consuming a ticket or touching the current identity.
    const facts = inspectExistingInstall(dataDir)
    logger.warn('migration preflight verified owner/state/key; full migration is WP14', {
      controlInstanceId: facts.controlInstanceId,
      installId: facts.installId,
      attemptId: facts.attemptId,
      hasDeviceKey: facts.hasDeviceKey,
    })
    throw new BootstrapClientError(
      'MIGRATION_NOT_IMPLEMENTED',
      'migration preflight passed; full migration lands in WP14',
    )
  }

  ensureInstallSlot(dataDir, descriptor.instanceId)
  const lock = acquireInstallLock(dataDir)
  try {
    const identity = loadOrCreateIdentity(dataDir)
    logger.info('bootstrap identity ready', {
      installId: identity.installId,
      attemptId: identity.attemptId,
    })

    const http = httpFor(trusted, options.http)
    let claim = cachedClaim(dataDir, descriptor, identity)
    if (claim === undefined) {
      claim = await claimOrResume(http, trusted, identity, options.ticket, logger)
      cacheClaim(dataDir, descriptor, identity, claim, now)
      logger.info('claim issued', {
        deviceId: claim.deviceId,
        enrollmentId: claim.enrollmentId,
        identityGeneration: claim.identityGeneration,
      })
    } else {
      logger.info('using the persisted claim result')
    }
    validateClaimResult(claim, trusted, identity, now())

    const grant = claim.initialReleaseGrant
    if (grant.releaseDigest === null) {
      throw new BootstrapClientError('RELEASE_MISSING', 'initial grant has no release')
    }
    const fetcher = options.releaseFetcher ?? createReleaseFetcher()
    let fetched: FetchedRelease
    try {
      fetched = await fetcher.fetch({ descriptor, claim, identity, dataDir })
    } catch (error) {
      if (error instanceof BootstrapClientError) throw error
      throw new BootstrapClientError('RELEASE_FETCH_UNAVAILABLE', 'release could not be fetched')
    }
    const manifest = loadReleaseManifest(fetched.rootDir, claim, descriptor)
    installRelease(dataDir, fetched.rootDir, manifest)
    logger.info('release installed', { releaseDigest: manifest.releaseDigest })
    installPkiGeneration(dataDir, claim.identityGeneration, claim, identity)
    writeBrokerConfig(dataDir, claim, identity, manifest.releaseDigest)
    installBootAssets(dataDir, options.assetRoot ?? defaultAssetRoot())
    writeLaunchState(dataDir, manifest.releaseDigest, grant.operationId)
    logger.info('device files installed')

    const service =
      options.start === false ? undefined : startServices(dataDir, logger)
    return {
      controlInstanceId: claim.config.controlInstanceId,
      installId: identity.installId,
      deviceId: claim.deviceId,
      enrollmentId: claim.enrollmentId,
      identityGeneration: claim.identityGeneration,
      releaseDigest: manifest.releaseDigest,
      pkiGenerationPath: `pki/generations/${claim.identityGeneration}`,
      service,
    }
  } finally {
    lock.release()
  }
}
