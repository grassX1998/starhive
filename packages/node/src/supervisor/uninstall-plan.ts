/**
 * Durable uninstall plan / tombstone (gateway-plan §7.6, WP10).
 *
 * The capsule directory is the one temporary location outside the broker root:
 *
 *   `$HOME/.local/state/starhive-maintenance/uninstall/<operationId>/`
 *
 * It is created 0700, holds the fixed cleanup whitelist and a local tombstone,
 * and is removed only after the control peer acknowledged the final result.
 * Nothing here accepts a caller-provided command, URL or path: every step is a
 * closed enum and every path is derived from the supervisor's own roots.
 *
 * @module @starhive/node/supervisor/uninstall-plan
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

export const UNINSTALL_PLAN_SCHEMA_VERSION = 1 as const
export const MAINTENANCE_STATE_DIR = 'starhive-maintenance'
export const UNINSTALL_DIR = 'uninstall'
export const UNINSTALL_PLAN_FILE = 'plan.json'
export const UNINSTALL_TOMBSTONE_FILE = 'tombstone.json'
export const UNINSTALL_RUNNER_FILE = 'capsule.mjs'
export const CAPSULE_IDENTITY_DIR = 'identity'

/** Closed, ordered cleanup plan; `remove-broker-root` is purge-only. */
export const UNINSTALL_STEPS = [
  'stop-broker',
  'disable-business-unit',
  'remove-current',
  'remove-broker-root',
  'verify-postconditions',
  'write-tombstone',
] as const
export type UninstallStep = (typeof UNINSTALL_STEPS)[number]

export const DEFAULT_UNINSTALL_STEPS: readonly UninstallStep[] = [
  'stop-broker',
  'disable-business-unit',
  'remove-current',
  'verify-postconditions',
  'write-tombstone',
]

export const PURGE_UNINSTALL_STEPS: readonly UninstallStep[] = [
  'stop-broker',
  'disable-business-unit',
  'remove-current',
  'remove-broker-root',
  'verify-postconditions',
  'write-tombstone',
]

export interface UninstallPaths {
  readonly home: string
  readonly dataDir: string
  readonly supervisorRoot: string
  readonly capsuleDir: string
  readonly planFile: string
  readonly tombstoneFile: string
  readonly runnerFile: string
  readonly identityDir: string
  readonly currentLink: string
  readonly businessUnit: string
  readonly tmuxUnit: string
}

/** TLS/identity material copied into the capsule before the broker root goes. */
export interface CapsuleIdentity {
  readonly caPath: string
  readonly certPath: string
  readonly keyPath: string
  readonly controlSpkiSha256: string
  readonly serverUrl: string
  readonly deviceId: string
  readonly enrollmentId: string
  readonly releaseDigest: string
  readonly supervisorVersion: string
  readonly bootId: string
  readonly maintenanceEpoch: string
}

export interface UninstallPlan {
  readonly schemaVersion: typeof UNINSTALL_PLAN_SCHEMA_VERSION
  readonly operationId: string
  readonly requestHash: string
  readonly identityGeneration: number
  readonly purge: boolean
  readonly createdAt: string
  readonly deadline: string
  /** Monotonic sequences decided before the capsule starts (control dedupes). */
  readonly eventPhaseSeq: number
  readonly resultPhaseSeq: number
  readonly steps: readonly UninstallStep[]
  readonly paths: UninstallPaths
  readonly identity: CapsuleIdentity
}

export type UninstallTombstonePhase =
  | 'tombstoned'
  | 'result-written'
  | 'acked'
  | 'cleanup-failed'

export interface UninstallTombstone {
  readonly schemaVersion: typeof UNINSTALL_PLAN_SCHEMA_VERSION
  readonly operationId: string
  readonly requestHash: string
  readonly purge: boolean
  readonly phase: UninstallTombstonePhase
  readonly completedSteps: readonly UninstallStep[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly result?: unknown
  readonly resultMessageId?: string
  readonly ackedAt?: string
  readonly error?: { readonly code: string; readonly detail: string }
}

/** Default `$HOME/.local/state/starhive-maintenance`. */
export function defaultMaintenanceStateRoot(home: string): string {
  return join(home, '.local', 'state', MAINTENANCE_STATE_DIR)
}

export function uninstallPaths(options: {
  readonly home: string
  readonly dataDir: string
  readonly supervisorRoot: string
  readonly stateRoot: string
  readonly operationId: string
}): UninstallPaths {
  const capsuleDir = join(options.stateRoot, UNINSTALL_DIR, options.operationId)
  return {
    home: options.home,
    dataDir: options.dataDir,
    supervisorRoot: options.supervisorRoot,
    capsuleDir,
    planFile: join(capsuleDir, UNINSTALL_PLAN_FILE),
    tombstoneFile: join(capsuleDir, UNINSTALL_TOMBSTONE_FILE),
    runnerFile: join(capsuleDir, UNINSTALL_RUNNER_FILE),
    identityDir: join(capsuleDir, CAPSULE_IDENTITY_DIR),
    currentLink: join(options.dataDir, 'current'),
    businessUnit: join(options.home, '.config', 'systemd', 'user', 'starhive-broker.service'),
    tmuxUnit: join(options.home, '.config', 'systemd', 'user', 'starhive-broker-tmux.service'),
  }
}

/** Same-directory temp file + fsync + rename + directory fsync. */
export function writeDurableJson(path: string, value: unknown, mode = 0o600): void {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const fd = openSync(temporary, 'wx', mode)
  try {
    writeSync(fd, `${JSON.stringify(value)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
  const dirFd = openSync(directory, 'r')
  try {
    fsyncSync(dirFd)
  } finally {
    closeSync(dirFd)
  }
}

export function writeUninstallPlan(plan: UninstallPlan): void {
  writeDurableJson(plan.paths.planFile, plan)
}

export function readUninstallPlan(path: string): UninstallPlan | undefined {
  if (!existsSync(path)) return undefined
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsePlan(raw)
  } catch {
    return undefined
  }
}

function isStep(value: unknown): value is UninstallStep {
  return typeof value === 'string' && (UNINSTALL_STEPS as readonly string[]).includes(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function parsePlan(value: unknown): UninstallPlan | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.schemaVersion !== UNINSTALL_PLAN_SCHEMA_VERSION) return undefined
  const paths = raw.paths
  const identity = raw.identity
  if (typeof paths !== 'object' || paths === null) return undefined
  if (typeof identity !== 'object' || identity === null) return undefined
  const p = paths as Record<string, unknown>
  const i = identity as Record<string, unknown>
  if (
    !isString(raw.operationId) ||
    !isString(raw.requestHash) ||
    !Number.isSafeInteger(raw.identityGeneration) ||
    typeof raw.purge !== 'boolean' ||
    !isString(raw.createdAt) ||
    !isString(raw.deadline) ||
    !Number.isSafeInteger(raw.eventPhaseSeq) ||
    !Number.isSafeInteger(raw.resultPhaseSeq) ||
    !Array.isArray(raw.steps) ||
    !raw.steps.every(isStep)
  ) {
    return undefined
  }
  const required = [
    'home',
    'dataDir',
    'supervisorRoot',
    'capsuleDir',
    'planFile',
    'tombstoneFile',
    'runnerFile',
    'identityDir',
    'currentLink',
    'businessUnit',
    'tmuxUnit',
  ] as const
  for (const key of required) {
    if (!isString(p[key])) return undefined
  }
  const identityFields = [
    'caPath',
    'certPath',
    'keyPath',
    'controlSpkiSha256',
    'serverUrl',
    'deviceId',
    'enrollmentId',
    'releaseDigest',
    'supervisorVersion',
    'bootId',
    'maintenanceEpoch',
  ] as const
  for (const key of identityFields) {
    if (!isString(i[key])) return undefined
  }
  return {
    schemaVersion: UNINSTALL_PLAN_SCHEMA_VERSION,
    operationId: raw.operationId,
    requestHash: raw.requestHash,
    identityGeneration: Number(raw.identityGeneration),
    purge: raw.purge,
    createdAt: raw.createdAt,
    deadline: raw.deadline,
    eventPhaseSeq: Number(raw.eventPhaseSeq),
    resultPhaseSeq: Number(raw.resultPhaseSeq),
    steps: raw.steps,
    paths: p as unknown as UninstallPaths,
    identity: i as unknown as CapsuleIdentity,
  }
}

export function readTombstone(path: string): UninstallTombstone | undefined {
  if (!existsSync(path)) return undefined
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const value = raw as Record<string, unknown>
    if (
      value.schemaVersion !== UNINSTALL_PLAN_SCHEMA_VERSION ||
      !isString(value.operationId) ||
      !isString(value.requestHash) ||
      typeof value.purge !== 'boolean' ||
      !isString(value.phase) ||
      !Array.isArray(value.completedSteps) ||
      !value.completedSteps.every(isStep) ||
      !isString(value.createdAt) ||
      !isString(value.updatedAt)
    ) {
      return undefined
    }
    return value as unknown as UninstallTombstone
  } catch {
    return undefined
  }
}

export function writeTombstone(path: string, tombstone: UninstallTombstone): void {
  writeDurableJson(path, tombstone)
}

export function clearCapsuleDirectory(capsuleDir: string): void {
  rmSync(capsuleDir, { recursive: true, force: true })
}
