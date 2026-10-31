/**
 * Device-side uninstall executor + cleanup capsule (gateway-plan §7.6, WP10).
 *
 * Default (`purge=false`) sequence:
 *
 *   broker quiesce → stop the broker child → disable the business unit →
 *   unlink `current` → durable tombstone → hand off to an independent capsule
 *   → verify observable postconditions → write the final receipt → control ack.
 *
 * The capsule is the *only* temporary directory outside the broker root and can
 * continue after the root/main unit are gone. It never deletes the workspace,
 * user CLI configuration or an external tmux server. Explicit `purge` is
 * refused unless a live reference snapshot proves there is no managed session,
 * socket or unknown process still referencing the install.
 *
 * All steps are a closed enum; nothing here accepts a caller-provided command,
 * URL or arbitrary path. Every transition is journalled durably and repeated
 * execution reuses the same capsule/result (idempotent after a power cut).
 *
 * @module @starhive/node/supervisor/uninstall
 */
import { execFile, execFileSync, spawn, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type GatewayErrorCode,
  type OtaOperationState,
} from '@starhive/contracts'
import type { NodeCoreLogger } from '../core/config.js'
import {
  OperationRegistry,
  type OperationCommand,
  type OperationExecutionContext,
  type OperationExecutor,
  type OperationResult,
} from './operations.js'
import {
  SupervisorStore,
  TERMINAL_INTENT_STATES,
  type SupervisorIntent,
} from './state-store.js'
import {
  DEFAULT_UNINSTALL_STEPS,
  PURGE_UNINSTALL_STEPS,
  UNINSTALL_PLAN_SCHEMA_VERSION,
  clearCapsuleDirectory,
  defaultMaintenanceStateRoot,
  readTombstone,
  uninstallPaths,
  writeDurableJson,
  writeTombstone,
  type CapsuleIdentity,
  type UninstallPaths,
  type UninstallPlan,
  type UninstallStep,
  type UninstallTombstone,
} from './uninstall-plan.js'

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

const CAPSULE_JOURNAL_SCHEMA_VERSION = 1
const DEFAULT_QUIESCE_TIMEOUT_MS = 10_000

/** Live device facts. Any non-zero managed/unknown count blocks purge. */
export interface UninstallReferenceFacts {
  readonly managedSessions: number
  readonly managedSockets: number
  readonly managedProcesses: number
  readonly unknownProcesses: number
}

/** Side effects the executor needs; production host is real, tests inject. */
export interface UninstallHost {
  inspectReferences(): UninstallReferenceFacts
  readTombstone(path: string): UninstallTombstone | undefined
  writeTombstone(path: string, tombstone: UninstallTombstone): void
  prepareCapsule(plan: UninstallPlan): void
  launchCapsule(plan: UninstallPlan): Promise<{ ok: boolean; pid?: number; error?: string }>
  quiesce(timeoutMs: number): Promise<{ ok: true } | { ok: false; code: string }>
  stopBroker(): Promise<{ stopped: boolean }>
  disableBusinessUnit(plan: UninstallPlan): Promise<{ ok: boolean; code?: string }>
  removeBusinessCurrent(plan: UninstallPlan): Promise<{ ok: boolean; code?: string }>
  removeBrokerRoot(plan: UninstallPlan): Promise<{ ok: boolean; code?: string }>
  verifyPostconditions(plan: UninstallPlan): {
    readonly ok: boolean
    readonly failures: readonly string[]
  }
  cleanupCapsule(plan: UninstallPlan): void
  deleteTemporaryIdentity(plan: UninstallPlan): void
}

export interface UninstallJournal {
  readonly schemaVersion: number
  readonly uninstallPhase?:
    | 'tombstoned'
    | 'capsule-launched'
    | 'result-written'
    | 'recovery-required'
  readonly plan?: UninstallPlan
  readonly completedSteps?: readonly UninstallStep[]
  readonly capsuleLaunchedAt?: string
  readonly capsulePid?: number
  readonly capsuleRanInline?: boolean
  readonly resultWritten?: boolean
  readonly failure?: { readonly code: string; readonly detail: string }
}

export interface UninstallExecutorOptions {
  readonly dataDir: string
  readonly supervisorRoot: string
  readonly home?: string
  readonly stateRoot?: string
  readonly host?: UninstallHost
  /** Run the capsule in this process (tests / explicit local resume). */
  readonly inlineCapsule?: boolean
  /** Sinks used when resuming from a restart (handler contexts supply their own). */
  readonly emitEvent?: (
    intent: SupervisorIntent,
    event: {
      readonly phase: OtaOperationState
      readonly phaseSeq: number
      readonly detail?: string
      readonly errorCode?: GatewayErrorCode
    },
  ) => void
  readonly emitResult?: (intent: SupervisorIntent, result: OperationResult) => void
  readonly now?: () => Date
  readonly logger?: NodeCoreLogger
  readonly quiesceTimeoutMs?: number
  readonly supervisorVersion?: string
  readonly maintenanceEpoch?: string
  /** Test seam for the default host. */
  readonly spawn?: (command: string, args: readonly string[], options: SpawnOptions) => unknown
}

export type CapsuleOutcome = {
  readonly ok: boolean
  readonly completedSteps: readonly UninstallStep[]
  readonly tombstone: UninstallTombstone
}

function readJournal(intent: SupervisorIntent): UninstallJournal {
  const raw = intent.journal
  if (raw.schemaVersion !== CAPSULE_JOURNAL_SCHEMA_VERSION) {
    return { schemaVersion: CAPSULE_JOURNAL_SCHEMA_VERSION }
  }
  return raw as unknown as UninstallJournal
}

function nowIso(now: () => Date): string {
  return now().toISOString()
}

function buildPlan(options: {
  intent: SupervisorIntent
  command: OperationCommand
  paths: UninstallPaths
  identity: CapsuleIdentity
  now: Date
}): UninstallPlan {
  const purge = options.command.purge === true
  const baseSeq = Math.max(1, options.intent.phaseSeq)
  return {
    schemaVersion: UNINSTALL_PLAN_SCHEMA_VERSION,
    operationId: options.intent.operationId,
    requestHash: options.intent.requestHash,
    identityGeneration: options.intent.identityGeneration,
    purge,
    createdAt: options.now.toISOString(),
    deadline: options.command.deadline ?? new Date(options.now.getTime() + 24 * 60 * 60 * 1_000).toISOString(),
    eventPhaseSeq: baseSeq + 1,
    resultPhaseSeq: baseSeq + 2,
    steps: purge ? PURGE_UNINSTALL_STEPS : DEFAULT_UNINSTALL_STEPS,
    paths: options.paths,
    identity: options.identity,
  }
}

function emptyTombstone(plan: UninstallPlan, at: string): UninstallTombstone {
  return {
    schemaVersion: UNINSTALL_PLAN_SCHEMA_VERSION,
    operationId: plan.operationId,
    requestHash: plan.requestHash,
    purge: plan.purge,
    phase: 'tombstoned',
    completedSteps: [],
    createdAt: at,
    updatedAt: at,
  }
}

/** Result after the capsule proved every observable postcondition. */
function capsuleSuccess(plan: UninstallPlan): OperationResult {
  return {
    status: 'succeeded',
    phase: 'awaiting_final_receipt',
    cleanupState: 'pending',
    detail: 'planned broker removal verified; capsule receipt written',
  }
}

function capsuleFailure(code: GatewayErrorCode, detail: string): OperationResult {
  return {
    status: 'recovery_required',
    phase: 'recovery_required',
    errorCode: code,
    cleanupState: 'pending',
    detail: detail.slice(0, 512),
  }
}

export interface CapsuleHooks {
  readonly phaseSeq: number
  emitEvent(event: {
    readonly phase: OtaOperationState
    readonly phaseSeq: number
    readonly detail?: string
    readonly errorCode?: GatewayErrorCode
  }): void
  emitResult(result: OperationResult): void
  commit(
    state: string,
    phaseSeq: number,
    journal: Record<string, unknown>,
    options?: { readonly durable?: boolean },
  ): void
}

/**
 * Execute (or continue) the fixed capsule whitelist. Safe to call repeatedly:
 * completed steps come from the durable tombstone, and a written result is
 * re-emitted instead of re-running the deletion.
 */
export async function runUninstallCapsule(options: {
  readonly plan: UninstallPlan
  readonly host: UninstallHost
  readonly hooks: CapsuleHooks
  readonly now?: () => Date
  readonly logger?: NodeCoreLogger
}): Promise<CapsuleOutcome> {
  const { plan, host, hooks } = options
  const now = options.now ?? (() => new Date())
  const logger = options.logger ?? NOOP_LOGGER
  const tombstonePath = plan.paths.tombstoneFile
  const existing = host.readTombstone(tombstonePath)
  let tombstone = existing ?? emptyTombstone(plan, nowIso(now))

  if (tombstone.result !== undefined && tombstone.phase === 'result-written') {
    // §7.6: receipt lost → resend the same durable result, never re-delete.
    hooks.emitResult(tombstone.result as OperationResult)
    return { ok: true, completedSteps: tombstone.completedSteps, tombstone }
  }
  if (tombstone.phase === 'cleanup-failed') {
    const error = tombstone.error
    hooks.emitResult(capsuleFailure(
      (error?.code === 'OPERATION_BUSY' ? 'OPERATION_BUSY' : 'MANUAL_RECOVERY_REQUIRED'),
      error?.detail ?? 'capsule cleanup failed',
    ))
    return { ok: false, completedSteps: tombstone.completedSteps, tombstone }
  }

  const completed = new Set<UninstallStep>(tombstone.completedSteps)
  const persist = (): void => {
    tombstone = {
      ...tombstone,
      completedSteps: [...completed],
      updatedAt: nowIso(now),
    }
    host.writeTombstone(tombstonePath, tombstone)
  }
  const fail = (code: GatewayErrorCode, detail: string): CapsuleOutcome => {
    tombstone = {
      ...tombstone,
      phase: 'cleanup-failed',
      completedSteps: [...completed],
      error: { code, detail: detail.slice(0, 512) },
      updatedAt: nowIso(now),
    }
    host.writeTombstone(tombstonePath, tombstone)
    hooks.emitResult(capsuleFailure(code, detail))
    hooks.commit('recovery_required', hooks.phaseSeq, {
      schemaVersion: CAPSULE_JOURNAL_SCHEMA_VERSION,
      uninstallPhase: 'recovery-required',
      plan,
      completedSteps: [...completed],
      failure: { code, detail: detail.slice(0, 512) },
    }, { durable: true })
    logger.error('[starhive-supervisor] uninstall capsule failed', { code })
    return { ok: false, completedSteps: [...completed], tombstone }
  }

  for (const step of plan.steps) {
    if (completed.has(step)) continue
    if (step === 'stop-broker') {
      const result = await host.stopBroker()
      if (!result.stopped) return fail('OPERATION_BUSY', 'broker could not be stopped safely')
    }
    if (step === 'disable-business-unit') {
      const result = await host.disableBusinessUnit(plan)
      if (!result.ok) {
        return fail('MANUAL_RECOVERY_REQUIRED', result.code ?? 'business unit disable failed')
      }
    }
    if (step === 'remove-current') {
      const result = await host.removeBusinessCurrent(plan)
      if (!result.ok) {
        return fail('MANUAL_RECOVERY_REQUIRED', result.code ?? 'current link removal failed')
      }
    }
    if (step === 'remove-broker-root') {
      // Re-check live references immediately before deletion; never trust a
      // snapshot taken when the command was accepted.
      const facts = host.inspectReferences()
      if (
        facts.unknownProcesses > 0 ||
        facts.managedSessions + facts.managedSockets + facts.managedProcesses > 0
      ) {
        return fail('OPERATION_BUSY', 'purge references changed before removal')
      }
      const result = await host.removeBrokerRoot(plan)
      if (!result.ok) {
        return fail('MANUAL_RECOVERY_REQUIRED', result.code ?? 'broker root removal failed')
      }
    }
    if (step === 'verify-postconditions') {
      const report = host.verifyPostconditions(plan)
      if (!report.ok) {
        return fail(
          'MANUAL_RECOVERY_REQUIRED',
          `postcondition failed: ${report.failures.join(', ')}`.slice(0, 512),
        )
      }
    }
    if (step === 'write-tombstone') {
      // The tombstone is fsynced by `writeTombstone`; marking it here is the
      // durable "broker removal planned and observed" fact.
      tombstone = { ...tombstone, phase: 'result-written' }
    }
    completed.add(step)
    persist()
  }

  const result = capsuleSuccess(plan)
  tombstone = {
    ...tombstone,
    phase: 'result-written',
    completedSteps: [...completed],
    result,
    updatedAt: nowIso(now),
  }
  host.writeTombstone(tombstonePath, tombstone)
  hooks.commit('awaiting_final_receipt', hooks.phaseSeq, {
    schemaVersion: CAPSULE_JOURNAL_SCHEMA_VERSION,
    uninstallPhase: 'result-written',
    plan,
    completedSteps: [...completed],
    resultWritten: true,
  }, { durable: true })
  hooks.emitResult(result)
  return { ok: true, completedSteps: [...completed], tombstone }
}

export class UninstallExecutor implements OperationExecutor {
  readonly kind = 'uninstall' as const
  readonly #options: UninstallExecutorOptions
  readonly #store: SupervisorStore
  readonly #logger: NodeCoreLogger
  readonly #now: () => Date
  readonly #host: UninstallHost
  readonly #stateRoot: string

  constructor(options: UninstallExecutorOptions & { readonly store: SupervisorStore }) {
    this.#options = options
    this.#store = options.store
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#now = options.now ?? (() => new Date())
    this.#stateRoot =
      options.stateRoot ?? defaultMaintenanceStateRoot(options.home ?? homedir())
    this.#host = options.host ?? createDefaultUninstallHost({
      dataDir: options.dataDir,
      stateRoot: this.#stateRoot,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
    })
  }

  async execute(command: OperationCommand, context: OperationExecutionContext): Promise<void> {
    const intent = this.#store.getIntent(command.operationId) ?? context.intent
    if (TERMINAL_INTENT_STATES.has(intent.state)) return
    const journal = readJournal(intent)
    if (journal.uninstallPhase === undefined) {
      await this.#preflight(command, intent, context)
      return
    }
    await this.#continue(intent, context, journal)
  }

  /** Restart recovery; uses the executor's own sinks when called outside intake. */
  async resumeIntent(intent: SupervisorIntent): Promise<void> {
    const current = this.#store.getIntent(intent.operationId) ?? intent
    if (TERMINAL_INTENT_STATES.has(current.state)) return
    const journal = readJournal(current)
    const context = this.#contextFor(current)
    if (journal.uninstallPhase === undefined) {
      const command: OperationCommand = {
        operationId: current.operationId,
        requestHash: current.requestHash,
        kind: current.kind,
        expectedCurrentDigest: current.expectedCurrentDigest,
        targetDigest: current.targetDigest,
        manifestDigest: current.manifestDigest,
        expectedStateVersion: current.expectedStateVersion,
        identityGeneration: current.identityGeneration,
        ...(typeof current.journal.purge === 'boolean' ? { purge: current.journal.purge } : {}),
      }
      await this.#preflight(command, current, context)
      return
    }
    await this.#continue(current, context, journal)
  }

  /** Acknowledge the final receipt and remove the capsule/temp identity. */
  acknowledgeCapsule(operationId: string): boolean {
    const intent = this.#store.getIntent(operationId)
    if (intent === undefined) return false
    const journal = readJournal(intent)
    const plan = journal.plan
    if (plan === undefined) return false
    const tombstone = this.#host.readTombstone(plan.paths.tombstoneFile)
    if (tombstone === undefined) return false
    const acked: UninstallTombstone = {
      ...tombstone,
      phase: 'acked',
      ackedAt: nowIso(this.#now),
      updatedAt: nowIso(this.#now),
    }
    this.#host.writeTombstone(plan.paths.tombstoneFile, acked)
    this.#host.deleteTemporaryIdentity(plan)
    this.#host.cleanupCapsule(plan)
    return true
  }

  // -------------------------------------------------------------------------
  // pre-capsule phases
  // -------------------------------------------------------------------------

  async #preflight(
    command: OperationCommand,
    intent: SupervisorIntent,
    context: OperationExecutionContext,
  ): Promise<void> {
    const at = this.#now()
    const plan = buildPlan({
      intent,
      command,
      paths: uninstallPaths({
        home: this.#options.home ?? homedir(),
        dataDir: this.#options.dataDir,
        supervisorRoot: this.#options.supervisorRoot,
        stateRoot: this.#stateRoot,
        operationId: intent.operationId,
      }),
      identity: this.#capsuleIdentity(),
      now: at,
    })

    // §7.6: purge checks real references on the device; a cached control count
    // is never accepted as proof.
    if (plan.purge) {
      const facts = this.#host.inspectReferences()
      if (facts.unknownProcesses > 0) {
        await this.#failBeforeCapsule(context, 'OPERATION_BUSY',
          'purge blocked: an unknown process may reference the install')
        return
      }
      if (facts.managedSessions + facts.managedSockets + facts.managedProcesses > 0) {
        await this.#failBeforeCapsule(context, 'OPERATION_BUSY',
          'purge blocked: managed tmux sessions or sockets are still running')
        return
      }
    }

    // Plan + tombstone are durable before any destructive step.
    this.#host.prepareCapsule(plan)
    let tombstone = emptyTombstone(plan, at.toISOString())
    this.#host.writeTombstone(plan.paths.tombstoneFile, tombstone)

    const quiesce = await this.#host.quiesce(
      this.#options.quiesceTimeoutMs ?? DEFAULT_QUIESCE_TIMEOUT_MS,
    )
    if (!quiesce.ok) {
      this.#host.cleanupCapsule(plan)
      await this.#failBeforeCapsule(context, 'OPERATION_BUSY',
        `broker could not quiesce: ${quiesce.code}`)
      return
    }
    const stopped = await this.#host.stopBroker()
    if (!stopped.stopped) {
      this.#host.cleanupCapsule(plan)
      await this.#failBeforeCapsule(context, 'OPERATION_BUSY',
        'broker did not stop at a safe point')
      return
    }
    const completed: UninstallStep[] = ['stop-broker']
    tombstone = { ...tombstone, completedSteps: [...completed], updatedAt: at.toISOString() }
    this.#host.writeTombstone(plan.paths.tombstoneFile, tombstone)

    const unit = await this.#host.disableBusinessUnit(plan)
    if (!unit.ok) {
      await this.#failCapsulePhase(context, plan, tombstone, 'MANUAL_RECOVERY_REQUIRED',
        unit.code ?? 'business unit remained enabled')
      return
    }
    completed.push('disable-business-unit')
    tombstone = { ...tombstone, completedSteps: [...completed], updatedAt: at.toISOString() }
    this.#host.writeTombstone(plan.paths.tombstoneFile, tombstone)

    const current = await this.#host.removeBusinessCurrent(plan)
    if (!current.ok) {
      await this.#failCapsulePhase(context, plan, tombstone, 'MANUAL_RECOVERY_REQUIRED',
        current.code ?? 'current release link could not be removed')
      return
    }
    completed.push('remove-current')
    tombstone = { ...tombstone, completedSteps: [...completed], updatedAt: at.toISOString() }
    this.#host.writeTombstone(plan.paths.tombstoneFile, tombstone)

    const seq = plan.eventPhaseSeq
    context.commit('awaiting_final_receipt', seq, {
      schemaVersion: CAPSULE_JOURNAL_SCHEMA_VERSION,
      uninstallPhase: 'tombstoned',
      plan,
      completedSteps: [...completed],
    }, { durable: true })
    context.emitEvent({
      phase: 'awaiting_final_receipt',
      phaseSeq: seq,
      detail: 'broker stopped; independent cleanup capsule owns the final receipt',
    })

    if (this.#options.inlineCapsule === true) {
      await this.#runInline(plan, intent, context)
      return
    }
    const launched = await this.#host.launchCapsule(plan)
    if (!launched.ok) {
      this.#logger.warn('[starhive-supervisor] capsule launch failed', {
        operationId: plan.operationId,
      })
      await this.#failCapsulePhase(context, plan, tombstone, 'MANUAL_RECOVERY_REQUIRED',
        launched.error ?? 'capsule could not start')
      return
    }
    const launchedAt = this.#now().toISOString()
    this.#store.recordIntentPhaseDurably(
      intent.operationId,
      'awaiting_final_receipt',
      seq,
      {
        schemaVersion: CAPSULE_JOURNAL_SCHEMA_VERSION,
        uninstallPhase: 'capsule-launched',
        plan,
        completedSteps: [...completed],
        capsuleLaunchedAt: launchedAt,
        ...(launched.pid === undefined ? {} : { capsulePid: launched.pid }),
      },
    )
  }

  async #continue(
    intent: SupervisorIntent,
    context: OperationExecutionContext,
    journal: UninstallJournal,
  ): Promise<void> {
    const plan = journal.plan
    if (plan === undefined) {
      await this.#failBeforeCapsule(context, 'MANUAL_RECOVERY_REQUIRED',
        'uninstall intent has no durable plan; manual recovery is required')
      return
    }
    if (journal.uninstallPhase === 'recovery-required') {
      // Never auto-restore business after a cleanup failure. Re-report the
      // stable local error until an operator resolves it.
      const code = journal.failure?.code === 'OPERATION_BUSY'
        ? 'OPERATION_BUSY'
        : 'MANUAL_RECOVERY_REQUIRED'
      context.emitResult(capsuleFailure(code,
        journal.failure?.detail ?? 'uninstall capsule requires manual recovery'))
      return
    }
    if (journal.uninstallPhase === 'result-written') {
      const tombstone = this.#host.readTombstone(plan.paths.tombstoneFile)
      if (tombstone?.result !== undefined) {
        context.emitResult({
          ...(tombstone.result as OperationResult),
          phaseSeq: plan.resultPhaseSeq,
        })
        return
      }
    }
    if (this.#options.inlineCapsule === true || journal.capsuleRanInline === true) {
      await this.#runInline(plan, intent, context)
      return
    }
    if (journal.capsuleLaunchedAt !== undefined) {
      // A detached capsule was already started; do not start a second one.
      context.emitEvent({
        phase: 'awaiting_final_receipt',
        phaseSeq: plan.eventPhaseSeq + 1,
        detail: 'cleanup capsule already launched; waiting for the final receipt',
      })
      return
    }
    const launched = await this.#host.launchCapsule(plan)
    if (!launched.ok) {
      await context.emitResult(capsuleFailure('MANUAL_RECOVERY_REQUIRED',
        launched.error ?? 'capsule could not start'))
    }
  }

  async #runInline(
    plan: UninstallPlan,
    intent: SupervisorIntent,
    context: OperationExecutionContext,
  ): Promise<void> {
    const seq = plan.resultPhaseSeq
    await runUninstallCapsule({
      plan,
      host: this.#host,
      now: this.#now,
      logger: this.#logger,
      hooks: {
        phaseSeq: seq,
        emitEvent: (event) => context.emitEvent(event),
        emitResult: (result) => context.emitResult(result),
        commit: (state, phaseSeq, journal, options) =>
          context.commit(state, phaseSeq, journal, options),
      },
    })
  }

  async #failBeforeCapsule(
    context: OperationExecutionContext,
    code: GatewayErrorCode,
    detail: string,
  ): Promise<void> {
    const seq = Math.max(context.intent.phaseSeq, 0) + 1
    context.commit('failed', seq, {
      schemaVersion: CAPSULE_JOURNAL_SCHEMA_VERSION,
      uninstallPhase: 'recovery-required',
      failure: { code, detail: detail.slice(0, 512) },
    }, { durable: true })
    context.emitResult({
      status: 'failed',
      phase: 'failed',
      errorCode: code,
      cleanupState: 'pending',
      detail: detail.slice(0, 512),
    })
  }

  async #failCapsulePhase(
    context: OperationExecutionContext,
    plan: UninstallPlan,
    tombstone: UninstallTombstone,
    code: GatewayErrorCode,
    detail: string,
  ): Promise<void> {
    const at = this.#now().toISOString()
    const failed: UninstallTombstone = {
      ...tombstone,
      phase: 'cleanup-failed',
      error: { code, detail: detail.slice(0, 512) },
      updatedAt: at,
    }
    this.#host.writeTombstone(plan.paths.tombstoneFile, failed)
    context.emitResult(capsuleFailure(code, detail))
    const seq = plan.resultPhaseSeq
    context.commit('recovery_required', seq, {
      schemaVersion: CAPSULE_JOURNAL_SCHEMA_VERSION,
      uninstallPhase: 'recovery-required',
      plan,
      completedSteps: failed.completedSteps,
      failure: { code, detail: detail.slice(0, 512) },
    }, { durable: true })
  }

  #contextFor(intent: SupervisorIntent): OperationExecutionContext {
    return {
      store: this.#store,
      intent,
      emitEvent: (event) => this.#options.emitEvent?.(intent, event),
      emitResult: (result) => this.#options.emitResult?.(intent, result),
      commit: (state, phaseSeq, journal, options) => {
        if (options?.durable === true) {
          this.#store.recordIntentPhaseDurably(intent.operationId, state, phaseSeq, journal)
        } else {
          this.#store.recordIntentPhase(intent.operationId, state, phaseSeq, journal)
        }
      },
    }
  }

  #capsuleIdentity(): CapsuleIdentity {
    const dataDir = this.#options.dataDir
    const config = readConfig(dataDir)
    return {
      caPath: join(dataDir, 'pki', 'current', 'ca.crt'),
      certPath: join(dataDir, 'pki', 'current', 'device.crt'),
      keyPath: join(dataDir, 'pki', 'current', 'device.key'),
      controlSpkiSha256: configString(config, 'bootstrapServerSpkiSha256'),
      serverUrl: configString(config, 'mtlsUrl'),
      deviceId: configString(config, 'deviceId'),
      enrollmentId: configString(config, 'enrollmentId'),
      releaseDigest: this.#store.getMeta('currentDigest') ?? '',
      supervisorVersion: this.#options.supervisorVersion ?? '0.0.0',
      bootId: randomBootId(),
      maintenanceEpoch: this.#options.maintenanceEpoch ?? randomBootId(),
    }
  }
}

function configString(config: Record<string, unknown> | undefined, key: string): string {
  const value = config?.[key]
  return typeof value === 'string' ? value : ''
}

function randomBootId(): string {
  return randomUUID()
}

function readConfig(dataDir: string): Record<string, unknown> | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) as unknown
    return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Default production host
// ---------------------------------------------------------------------------

function exec(
  command: string,
  args: readonly string[],
): Promise<{ readonly ok: boolean; readonly code?: string; readonly stdout: string }> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: 10_000 }, (error, stdout) => {
      if (error === null) return resolve({ ok: true, stdout })
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return resolve({ ok: true, stdout: '' })
      resolve({ ok: false, code: code ?? 'COMMAND_FAILED', stdout: String(stdout ?? '') })
    })
  })
}

function countManagedSessions(): number {
  try {
    const stdout = execFileSync(
      'tmux',
      ['-L', 'starhive', 'list-sessions', '-F', '#{session_name}'],
      { timeout: 5_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    return stdout.split('\n').filter((line) => line.length > 0).length
  } catch {
    return 0
  }
}

function managedSocketPresent(): number {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return existsSync(join(tmpdir(), `tmux-${uid}`, 'starhive')) ? 1 : 0
}

function unknownProcessUse(dataDir: string): number {
  try {
    const entries = readdirSync('/proc', { withFileTypes: true })
    let count = 0
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue
      if (Number(entry.name) === process.pid) continue
      try {
        const cmdline = readFileSync(`/proc/${entry.name}/cmdline`, 'utf8')
        if (cmdline.includes(dataDir)) count += 1
      } catch {
        // process exited or is unreadable; not evidence of use
      }
    }
    return count
  } catch {
    // /proc unavailable: fail closed.
    return 1
  }
}

export function createDefaultUninstallHost(options: {
  readonly dataDir: string
  readonly stateRoot: string
  readonly home?: string
  readonly now?: () => Date
  readonly logger?: NodeCoreLogger
  readonly spawn?: (command: string, args: readonly string[], options: SpawnOptions) => unknown
  /** Supervisor-owned broker hooks; absent means this host owns no broker. */
  readonly quiesce?: (timeoutMs: number) => Promise<{ ok: true } | { ok: false; code: string }>
  readonly stopBroker?: () => Promise<{ stopped: boolean }>
}): UninstallHost {
  const home = options.home ?? homedir()
  return {
    inspectReferences: () => ({
      managedSessions: countManagedSessions(),
      managedSockets: managedSocketPresent(),
      managedProcesses: 0,
      unknownProcesses: unknownProcessUse(options.dataDir),
    }),
    readTombstone: (path) => readTombstone(path),
    writeTombstone: (path, tombstone) => writeTombstone(path, tombstone),
    prepareCapsule(plan) {
      mkdirSync(plan.paths.capsuleDir, { recursive: true, mode: 0o700 })
      chmodSync(plan.paths.capsuleDir, 0o700)
      mkdirSync(plan.paths.identityDir, { recursive: true, mode: 0o700 })
      chmodSync(plan.paths.identityDir, 0o700)
      for (const [source, target] of [
        [plan.identity.caPath, join(plan.paths.identityDir, 'ca.crt')],
        [plan.identity.certPath, join(plan.paths.identityDir, 'device.crt')],
        [plan.identity.keyPath, join(plan.paths.identityDir, 'device.key')],
      ] as const) {
        if (!existsSync(source)) continue
        copyFileSync(source, target)
        chmodSync(target, 0o600)
      }
      writeDurableJson(plan.paths.planFile, plan)
      writeFileSync(
        plan.paths.runnerFile,
        `import { runUninstallCapsuleProcess } from ${JSON.stringify(import.meta.url)}\n` +
          `process.exitCode = await runUninstallCapsuleProcess({ planFile: process.argv[2] })\n`,
        { mode: 0o600 },
      )
    },
    async launchCapsule(plan) {
      try {
        const spawnImpl = options.spawn ?? spawn
        const child = spawnImpl(
          process.execPath,
          [plan.paths.runnerFile, plan.paths.planFile],
          { detached: true, stdio: 'ignore', cwd: plan.paths.capsuleDir },
        ) as { pid?: number; unref?: () => void }
        child.unref?.()
        return { ok: true, ...(child.pid === undefined ? {} : { pid: child.pid }) }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'spawn failed' }
      }
    },
    async quiesce(timeoutMs) {
      // The supervisor service injects the OTA broker port when it owns one.
      if (options.quiesce !== undefined) return options.quiesce(timeoutMs)
      return { ok: true }
    },
    async stopBroker() {
      if (options.stopBroker !== undefined) return options.stopBroker()
      return { stopped: true }
    },
    async disableBusinessUnit(plan) {
      const result = await exec('systemctl', [
        '--user',
        'disable',
        '--now',
        'starhive-broker.service',
      ])
      if (!result.ok && result.code !== 'ENOENT') {
        return { ok: false, code: result.code ?? 'UNIT_DISABLE_FAILED' }
      }
      void plan
      return { ok: true }
    },
    async removeBusinessCurrent(plan) {
      rmSync(plan.paths.currentLink, { force: true })
      return { ok: true }
    },
    async removeBrokerRoot(plan) {
      for (const entry of readdirSync(plan.paths.dataDir)) {
        rmSync(join(plan.paths.dataDir, entry), { recursive: true, force: true })
      }
      return { ok: true }
    },
    verifyPostconditions(plan) {
      const failures: string[] = []
      if (existsSync(plan.paths.currentLink)) failures.push('current link still present')
      if (plan.purge) {
        try {
          if (readdirSync(plan.paths.dataDir).length > 0) failures.push('broker root not empty')
        } catch {
          // missing root is the desired purge postcondition
        }
      }
      return { ok: failures.length === 0, failures }
    },
    cleanupCapsule(plan) {
      clearCapsuleDirectory(plan.paths.capsuleDir)
    },
    deleteTemporaryIdentity(plan) {
      rmSync(plan.paths.identityDir, { recursive: true, force: true })
    },
  }
}

/** Convenience registry helper for the service/tests. */
export function createUninstallRegistry(executor: UninstallExecutor): OperationRegistry {
  return new OperationRegistry([executor])
}

/** Re-exported for tests that need the body-mode default. */
export const UNINSTALL_DEFAULT_STEPS = DEFAULT_UNINSTALL_STEPS

/** Stat helpers kept here so tests can assert the capsule root mode. */
export function capsuleDirectoryMode(path: string): number {
  return statSync(path).mode & 0o777
}

/** True when the capsule contains only the fixed whitelist (local review). */
export function capsuleResidue(path: string): readonly string[] {
  if (!existsSync(path)) return []
  return readdirSync(path).sort()
}
