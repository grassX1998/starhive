/**
 * Gateway deployment recovery intent (gateway-plan §5, step 2).
 *
 * Before any target-side side effect the control freezes what it is about to
 * do: operation id, owning control instance, from/to digests, config hash and
 * the rollback target. The same facts are mirrored into a target-side lock so
 * a restarted control can prove whether another worker may still be executing
 * on that target instead of guessing from the gateway row.
 *
 * Nothing here performs IO; it is the strict on-disk shape shared by the
 * service, the local provisioner and the SSH provisioner's remote helper.
 *
 * @module @starhive/control/gateways/intent
 */
import { createHash } from 'node:crypto'
import { canonicalJson, type GatewayConfig } from '@starhive/contracts'
import { z } from 'zod'

const DIGEST = /^[a-f0-9]{64}$/

export const digestField = z.string().regex(DIGEST)

/** Stages a persisted operation moves through. */
export const GATEWAY_OPERATION_STAGES = [
  'intent',
  'switching',
  'verifying',
  'recovering',
  'completed',
] as const
export type GatewayOperationStage = (typeof GATEWAY_OPERATION_STAGES)[number]

/**
 * Frozen intent. `toReleaseDigest` is the release the original operation was
 * moving to; `rollbackTargetDigest` is the frozen from digest that a directed
 * restore may switch back to (never a free pointer swap).
 */
export const gatewayOperationIntentSchema = z
  .object({
    schemaVersion: z.literal(1),
    operationId: z.string().min(1).max(128),
    gatewayId: z.string().min(1).max(128),
    kind: z.enum(['deploy', 'upgrade', 'rollback', 'set-config']),
    ownerControlInstanceId: z.string().min(1).max(128),
    fromReleaseDigest: digestField.nullable(),
    toReleaseDigest: digestField.nullable(),
    rollbackTargetDigest: digestField.nullable(),
    configSha256: digestField,
    stage: z.enum(GATEWAY_OPERATION_STAGES),
    createdAt: z.string().min(1),
    recoveryTargetDigest: digestField.optional(),
    recoveryErrorCode: z.string().min(1).max(64).optional(),
  })
  .strict()
export type GatewayOperationIntent = z.infer<typeof gatewayOperationIntentSchema>

/** Target-side mutex/ownership evidence. */
export const gatewayTargetOperationLockSchema = z
  .object({
    schemaVersion: z.literal(1),
    operationId: z.string().min(1).max(128),
    gatewayId: z.string().min(1).max(128),
    ownerControlInstanceId: z.string().min(1).max(128),
    kind: z.string().min(1).max(32),
    fromReleaseDigest: digestField.nullable(),
    toReleaseDigest: digestField.nullable(),
    configSha256: digestField,
    stage: z.enum(GATEWAY_OPERATION_STAGES),
    /**
     * Owner process identity. `local-managed` records the control process;
     * `ssh-managed` records the target-side worker process (remote pid and
     * kernel start time) because the control may die while the remote worker
     * keeps mutating. Liveness is always read where the pid lives.
     */
    controlPid: z.number().int().positive(),
    controlStartTime: z.string().min(1),
    createdAt: z.string().min(1),
    /** Epoch milliseconds; a liveness fallback only when no pid evidence exists. */
    deadline: z.number().int().positive(),
  })
  .strict()
export type GatewayTargetOperationLock = z.infer<typeof gatewayTargetOperationLockSchema>

export interface GatewayEvidenceCheck {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

export interface GatewayReleaseEvidence {
  readonly digest: string
  readonly verified: boolean
  readonly compatibleUpTo: readonly string[]
  readonly manifestDigest?: string
}

export interface GatewayTargetIdentityEvidence {
  readonly gatewayId: string
  readonly deploymentMode: string
  readonly ownerControlInstanceId?: string
}

/**
 * Everything recovery may rely on. `linkValid` only states that the recorded
 * links resolve to verified release directories; the running version is
 * proven by `health` plus the process/systemd evidence, never by readlink
 * alone.
 */
export interface GatewayTargetEvidence {
  readonly reachable: boolean
  readonly currentDigest?: string
  readonly previousDigest?: string
  readonly linkValid: boolean
  readonly identity?: GatewayTargetIdentityEvidence
  readonly identityError?: string
  readonly configSha256?: string
  readonly configError?: string
  readonly lock?: GatewayTargetOperationLock
  readonly lockError?: string
  /**
   * Remote-side liveness of the lock owner. `false` only when the recorded
   * pid is provably gone/reused; `undefined` means the target could not be
   * read and must not be treated as dead.
   */
  readonly lockWorkerAlive?: boolean
  readonly process?: {
    readonly pid: number
    readonly startTime: string
    readonly alive: boolean
    /** Release the running executable resolves to, never the current link. */
    readonly releaseDigest?: string
  }
  readonly systemdActive?: boolean
  readonly releases: readonly GatewayReleaseEvidence[]
  readonly health: {
    readonly state: 'ready' | 'failed' | 'unavailable'
    readonly rebootPersistent: boolean
    readonly checks: readonly GatewayEvidenceCheck[]
    readonly errorCode?: string
    readonly errorMessage?: string
  }
  readonly errorCode?: string
  readonly errorMessage?: string
}

/** Canonical hash of the exact config that must be on the target. */
export function gatewayConfigHash(config: GatewayConfig): string {
  return createHash('sha256').update(canonicalJson(config), 'utf8').digest('hex')
}

function parseJson(raw: string | null | undefined): unknown {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/** Strict reader: an absent/corrupt intent is never defaulted into a guess. */
export function parseGatewayOperationIntent(
  raw: string | null | undefined,
): GatewayOperationIntent | undefined {
  const parsed = gatewayOperationIntentSchema.safeParse(parseJson(raw))
  return parsed.success ? parsed.data : undefined
}

export function parseGatewayTargetOperationLock(
  raw: string | null | undefined,
): GatewayTargetOperationLock | undefined {
  const parsed = gatewayTargetOperationLockSchema.safeParse(parseJson(raw))
  return parsed.success ? parsed.data : undefined
}

/** Compact canonical encoding used both in SQLite and on the target. */
export function serializeIntent(intent: GatewayOperationIntent): string {
  return JSON.stringify(gatewayOperationIntentSchema.parse(intent))
}

export function serializeTargetOperationLock(lock: GatewayTargetOperationLock): string {
  return JSON.stringify(gatewayTargetOperationLockSchema.parse(lock))
}
