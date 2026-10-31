/**
 * Local recovery entry (gateway-plan §7.6/§7.7, WP10).
 *
 * One fixed, non-shell whitelist is exposed to the operator:
 *
 *   - `repair-identity`   — re-run the WP09 recovery bootstrap (needs ticket);
 *   - `resume-uninstall`  — continue a durable capsule plan/tombstone;
 *   - `clear-tombstone`   — explicit manual removal after local review.
 *
 * There is no arbitrary command/script action. `resume-uninstall` never
 * restores business automatically: it only finishes the already-started
 * cleanup, verifies postconditions and writes the durable receipt.
 *
 * @module @starhive/node/bootstrap/recovery
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BootstrapClientError } from './errors.js'
import {
  defaultMaintenanceStateRoot,
  readTombstone,
  readUninstallPlan,
  uninstallPaths,
  UNINSTALL_DIR,
  type UninstallTombstone,
} from '../supervisor/uninstall-plan.js'

export const RECOVERY_ACTIONS = [
  'repair-identity',
  'resume-uninstall',
  'clear-tombstone',
] as const
export type RecoveryAction = (typeof RECOVERY_ACTIONS)[number]

export interface RecoveryActionView {
  readonly action: RecoveryAction
  readonly available: boolean
  readonly detail?: string
  readonly operationId?: string
  readonly tombstonePhase?: UninstallTombstone['phase']
}

export interface RecoveryInspection {
  readonly dataDir: string
  readonly stateRoot: string
  readonly actions: readonly RecoveryActionView[]
}

function listCapsuleOperations(stateRoot: string): string[] {
  const root = join(stateRoot, UNINSTALL_DIR)
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^[A-Za-z0-9_-]{1,128}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
}

/** Read-only inspection used by `--recovery`; never mutates local state. */
export function inspectRecovery(options: {
  readonly dataDir: string
  readonly stateRoot?: string
}): RecoveryInspection {
  const stateRoot = options.stateRoot ?? defaultMaintenanceStateRoot(homedir())
  const operations = listCapsuleOperations(stateRoot)
  const actions: RecoveryActionView[] = [
    {
      action: 'repair-identity',
      available: existsSync(join(options.dataDir, 'identity')),
      detail: 'requires a recovery-purpose ticket (WP09 bootstrap --repair)',
    },
  ]
  if (operations.length === 0) {
    actions.push({
      action: 'resume-uninstall',
      available: false,
      detail: 'no capsule plan on this device',
    })
    actions.push({
      action: 'clear-tombstone',
      available: false,
      detail: 'no tombstone on this device',
    })
  } else {
    for (const operationId of operations) {
      const tombstone = readCapsuleTombstone({ stateRoot, operationId })
      actions.push({
        action: 'resume-uninstall',
        available:
          tombstone === undefined ||
          tombstone.phase === 'tombstoned' ||
          tombstone.phase === 'result-written',
        operationId,
        ...(tombstone === undefined ? {} : { tombstonePhase: tombstone.phase }),
        detail:
          tombstone === undefined
            ? 'durable plan exists without a parsed tombstone'
            : `capsule phase ${tombstone.phase}`,
      })
      actions.push({
        action: 'clear-tombstone',
        available: tombstone !== undefined && tombstone.phase !== 'acked',
        operationId,
        ...(tombstone === undefined ? {} : { tombstonePhase: tombstone.phase }),
        detail: 'manual removal after local verification; never restores business',
      })
    }
  }
  return { dataDir: options.dataDir, stateRoot, actions }
}

function capsulePlanPath(stateRoot: string, operationId: string): string {
  const paths = uninstallPaths({
    home: homedir(),
    dataDir: '',
    supervisorRoot: '',
    stateRoot,
    operationId,
  })
  return paths.planFile
}

function capsuleTombstonePath(stateRoot: string, operationId: string): string {
  const paths = uninstallPaths({
    home: homedir(),
    dataDir: '',
    supervisorRoot: '',
    stateRoot,
    operationId,
  })
  return paths.tombstoneFile
}

function readCapsuleTombstone(options: {
  readonly stateRoot: string
  readonly operationId: string
}): UninstallTombstone | undefined {
  return readTombstone(capsuleTombstonePath(options.stateRoot, options.operationId))
}

/**
 * Resume one durable capsule plan. The capsule itself remains the executor;
 * this entry only gives a power-cut device a manual way to finish it.
 */
export async function resumeUninstall(options: {
  readonly dataDir: string
  readonly stateRoot?: string
  readonly operationId?: string
  readonly logger?: { info(message: string, meta?: unknown): void }
}): Promise<{ readonly operationId: string; readonly ok: boolean }> {
  const stateRoot = options.stateRoot ?? defaultMaintenanceStateRoot(homedir())
  const operations = listCapsuleOperations(stateRoot)
  const operationId = options.operationId ?? operations[operations.length - 1]
  if (operationId === undefined || !operations.includes(operationId)) {
    throw new BootstrapClientError('RECOVERY_REQUIRED', 'no uninstall capsule plan to resume')
  }
  const plan = readUninstallPlan(capsulePlanPath(stateRoot, operationId))
  if (plan === undefined) {
    throw new BootstrapClientError('RECOVERY_REQUIRED', 'uninstall capsule plan is unreadable')
  }
  const { createDefaultUninstallHost, runUninstallCapsule } = await import(
    '../supervisor/uninstall.js'
  )
  const host = createDefaultUninstallHost({ dataDir: plan.paths.dataDir, stateRoot })
  let ok = true
  await runUninstallCapsule({
    plan,
    host,
    hooks: {
      phaseSeq: plan.resultPhaseSeq,
      emitEvent: () => {},
      emitResult: () => {},
      commit: () => {},
    },
  }).then((outcome) => {
    ok = outcome.ok
  })
  // Finish the durable receipt too. A network failure leaves the tombstone
  // result-written so the next capsule/resume resends the identical result.
  let acknowledged = false
  if (ok) {
    try {
      const { runUninstallCapsuleProcess } = await import('../supervisor/capsule-transport.js')
      acknowledged = (await runUninstallCapsuleProcess({ planFile: plan.paths.planFile })) === 0
    } catch {
      acknowledged = false
    }
  }
  options.logger?.info('uninstall capsule resumed locally', {
    operationId,
    ok,
    acknowledged,
  })
  return { operationId, ok }
}

/** Explicit manual tombstone removal; business is never restored. */
export function clearTombstone(options: {
  readonly stateRoot?: string
  readonly operationId: string
}): void {
  const stateRoot = options.stateRoot ?? defaultMaintenanceStateRoot(homedir())
  if (!listCapsuleOperations(stateRoot).includes(options.operationId)) {
    throw new BootstrapClientError('RECOVERY_REQUIRED', 'no uninstall capsule for this operation')
  }
  const path = capsuleTombstonePath(stateRoot, options.operationId)
  if (!existsSync(path)) {
    throw new BootstrapClientError('RECOVERY_REQUIRED', 'no tombstone to clear')
  }
  rmSync(path, { force: true })
}

export function isRecoveryAction(value: string): value is RecoveryAction {
  return (RECOVERY_ACTIONS as readonly string[]).includes(value)
}
