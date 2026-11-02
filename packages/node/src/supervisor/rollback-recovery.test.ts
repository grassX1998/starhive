/**
 * GW-P2 §2: durable `rolling_back` recovery.
 *
 * Every test seeds the exact journal a crash at one boundary would leave, then
 * starts a *fresh* lifecycle (the old in-memory broker handle is gone). A
 * shared `FakeProcessTable` models the OS, so a hard reboot can be simulated by
 * changing the boot id and killing every process.
 *
 * The matrix covers: first rolling_back commit, candidate exit, pointer write,
 * meta write, last-good spawn before PID commit, PID commit, ready before the
 * terminal commit, health recorded before terminal; each with a supervisor
 * crash and with a hard reboot. Stacked cases: stop failure, PID reuse, missing
 * manifest, legacy v1 journal, unsupported schema, lock conflict, corrupt
 * target, repeated resume/reconcile and reconcile during rolling_back.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  MaintenanceCommandPayload,
  MaintenanceReconcilePayload,
} from '@starhive/contracts'
import { installRelease } from '../bootstrap/install.js'
import { readLaunchState, writeLaunchState } from './launch-state.js'
import { buildMaintenanceEnvelope } from './maintenance-envelope.js'
import { OtaLifecycle, type ActivationJournal } from './ota.js'
import { SupervisorStore, type SupervisorIntent } from './state-store.js'
import {
  FakeProcessTable,
  RecordingBroker,
  ZERO_DIGEST,
  buildReleaseFixture,
  rollbackCommand,
  upgradeCommand,
  type ReleaseFixture,
} from './test-helpers/ota-fixtures.js'

const DEVICE_ID = 'dev_testnode'
const ENROLLMENT_ID = 'enr_test'
const OPERATION = 'op-rb'
const EPOCH = '00000000-0000-4000-8000-000000000001'

type Breakpoint =
  | 'first-commit'
  | 'candidate-exit'
  | 'pointer-written'
  | 'meta-written'
  | 'last-good-spawned'
  | 'last-good-pid'
  | 'ready-before-terminal'
  | 'health-recorded-before-terminal'

const BREAKPOINTS: Breakpoint[] = [
  'first-commit',
  'candidate-exit',
  'pointer-written',
  'meta-written',
  'last-good-spawned',
  'last-good-pid',
  'ready-before-terminal',
  'health-recorded-before-terminal',
]

let root: string
let dataDir: string
let supervisorRoot: string
let launchStatePath: string
let oldRelease: ReleaseFixture
let newRelease: ReleaseFixture
let store: SupervisorStore
let table: FakeProcessTable
let command: MaintenanceCommandPayload
let events: { phase: string; phaseSeq: number; errorCode?: string; detail?: string }[]
let fetcherCalls: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'starhive-rollback-recovery-'))
  dataDir = root
  supervisorRoot = join(root, 'supervisor')
  launchStatePath = join(supervisorRoot, 'launch-state')
  oldRelease = buildReleaseFixture({
    rootDir: join(root, 'fixtures', 'old'),
    extraFiles: [{ path: 'fixture/marker.txt', contents: 'old', mode: '0644' }],
  })
  newRelease = buildReleaseFixture({
    rootDir: join(root, 'fixtures', 'new'),
    extraFiles: [{ path: 'fixture/marker.txt', contents: 'new', mode: '0644' }],
  })
  installRelease(dataDir, oldRelease.rootDir, oldRelease.manifest)
  installRelease(dataDir, newRelease.rootDir, newRelease.manifest)
  writeFileSync(
    join(dataDir, 'config.json'),
    JSON.stringify({ schemaVersion: 1, releaseDigest: newRelease.digest }),
    { mode: 0o600 },
  )
  writeLaunchState(launchStatePath, {
    schemaVersion: '1',
    candidateDigest: newRelease.digest,
    lastGoodDigest: oldRelease.digest,
    operationId: OPERATION,
  })
  store = new SupervisorStore({ path: join(supervisorRoot, 'state', 'supervisor.db') })
  store.setMeta('currentDigest', newRelease.digest)
  store.setMeta('stateVersion', '1')
  store.recordReleaseCompatibility(oldRelease.digest, 1)
  store.recordReleaseCompatibility(newRelease.digest, 1)
  command = upgradeCommand({
    operationId: OPERATION,
    currentDigest: oldRelease.digest,
    targetDigest: newRelease.digest,
  })
  const registration = store.registerIntent(command)
  if (registration.outcome !== 'inserted') throw new Error('intent was not inserted')
  table = new FakeProcessTable()
  events = []
  fetcherCalls = []
})

afterEach(() => {
  try {
    store.close()
  } catch {
    // already closed
  }
  rmSync(root, { recursive: true, force: true })
})

function finalizer(): NonNullable<ConstructorParameters<typeof OtaLifecycle>[0]['finalizeResult']> {
  return (args) => {
    const intent = store.getIntent(args.operationId)
    if (intent === undefined) return false
    const envelope = buildMaintenanceEnvelope('maintenance.result', {
      operationId: args.operationId,
      requestHash: intent.requestHash,
      kind: intent.kind,
      status: args.result.status,
      phase: args.result.phase,
      phaseSeq: args.phaseSeq,
      currentDigest: args.result.currentDigest ?? null,
      stateVersion: intent.expectedStateVersion,
      identityGeneration: intent.identityGeneration,
      cleanupState: 'unverified',
      ...(args.result.errorCode === undefined ? {} : { errorCode: args.result.errorCode }),
      ...(args.result.detail === undefined ? {} : { detail: args.result.detail }),
      completedAt: new Date().toISOString(),
    })
    return store.finalizeIntentWithReceipt({
      operationId: args.operationId,
      state: args.state,
      phaseSeq: args.phaseSeq,
      journal: args.journal,
      envelope: envelope as never,
    })
  }
}

function lifecycle(
  broker: RecordingBroker,
  fetcher?: (input: Parameters<NonNullable<ConstructorParameters<typeof OtaLifecycle>[0]['fetcher']>>[0]) => Promise<{ rootDir: string }>,
): OtaLifecycle {
  return new OtaLifecycle({
    dataDir,
    supervisorRoot,
    store,
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    fetcher:
      fetcher ??
      (async (input) => {
        fetcherCalls.push(input.claim.initialReleaseGrant.releaseDigest ?? 'unknown')
        throw new Error('rollback recovery must never download a release')
      }),
    broker,
    emitEvent: (_intent, event) => events.push(event as never),
    diskAvailable: () => 1_000_000_000_000,
    tmuxCheck: () => ({ ok: true }),
    sleep: async () => {},
    readyTimeoutMs: 100,
    bootId: () => table.bootId,
    finalizeResult: finalizer(),
  })
}

function spawnProcess(digest: string, nonce: string): { pid: number; startTime: number } {
  const record = table.spawn(digest, nonce)
  return { pid: record.pid, startTime: record.startTime }
}

function seedRollingBack(
  breakpoint: Breakpoint,
  overrides: Partial<ActivationJournal> = {},
  legacy = false,
): { candidatePid: number; candidateNonce: string; lastGoodNonce?: string } {
  const candidateNonce = 'c'.repeat(32)
  const candidate = spawnProcess(newRelease.digest, candidateNonce)
  const now = new Date().toISOString()
  const journal: ActivationJournal = {
    schemaVersion: legacy ? 1 : 2,
    phase: 'rolling_back',
    operationId: OPERATION,
    requestHash: command.requestHash,
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    oldDigest: oldRelease.digest,
    newDigest: newRelease.digest,
    stateVersion: 1,
    switched: true,
    switchedAt: now,
    quiesced: true,
    candidateActivated: false,
    candidateStarted: true,
    candidatePid: candidate.pid,
    candidateNonce,
    candidateStartTime: candidate.startTime,
    candidateBootId: table.bootId,
    rollbackAttempted: true,
    rollbackReason: 'candidate broker is not healthy (BROKER_NOT_READY)',
    rollbackTargetDigest: oldRelease.digest,
    rollbackStep: 'stop_candidate',
  }
  let lastGoodNonce: string | undefined

  switch (breakpoint) {
    case 'first-commit':
      break
    case 'candidate-exit':
      table.kill(candidate.pid)
      journal.candidateStoppedAt = now
      journal.rollbackStep = 'checkpoint'
      break
    case 'pointer-written':
    case 'meta-written': {
      table.kill(candidate.pid)
      journal.candidateStoppedAt = now
      journal.checkpointedAt = now
      journal.rollbackStep = 'switch_target'
      writeLaunchState(launchStatePath, {
        schemaVersion: '1',
        candidateDigest: oldRelease.digest,
        lastGoodDigest: oldRelease.digest,
        operationId: OPERATION,
      })
      if (breakpoint === 'meta-written') store.setMeta('currentDigest', oldRelease.digest)
      break
    }
    case 'last-good-spawned':
    case 'last-good-pid':
    case 'ready-before-terminal':
    case 'health-recorded-before-terminal': {
      table.kill(candidate.pid)
      journal.candidateStoppedAt = now
      journal.checkpointedAt = now
      journal.rolledBack = true
      journal.rolledBackAt = now
      journal.rollbackStep = 'start_last_good'
      writeLaunchState(launchStatePath, {
        schemaVersion: '1',
        candidateDigest: oldRelease.digest,
        lastGoodDigest: oldRelease.digest,
        operationId: OPERATION,
      })
      store.setMeta('currentDigest', oldRelease.digest)
      lastGoodNonce = 'd'.repeat(32)
      journal.rollbackNonce = lastGoodNonce
      journal.rollbackBootId = table.bootId
      const lastGood = spawnProcess(oldRelease.digest, lastGoodNonce)
      if (breakpoint !== 'last-good-spawned') {
        journal.rollbackPid = lastGood.pid
        journal.rollbackStartTime = lastGood.startTime
        journal.rollbackStartedAt = now
        journal.rollbackStep = 'confirm_health'
      }
      if (breakpoint === 'health-recorded-before-terminal') {
        journal.rollbackHealthyAt = now
        journal.rollbackStep = 'finalize'
      }
      break
    }
  }
  Object.assign(journal, overrides)
  store.recordIntentPhase(OPERATION, 'rolling_back', 7, journal)
  return {
    candidatePid: candidate.pid,
    candidateNonce,
    ...(lastGoodNonce === undefined ? {} : { lastGoodNonce }),
  }
}

async function resume(options: { reboot?: boolean; broker?: RecordingBroker } = {}): Promise<{
  broker: RecordingBroker
}> {
  if (options.reboot === true) table.resetBoot()
  const broker =
    options.broker ?? new RecordingBroker({ table, failReadyFor: new Set() })
  const persisted = store.getIntent(OPERATION)
  if (persisted === undefined) throw new Error('intent missing')
  await lifecycle(broker).resumeIntent(persisted)
  return { broker }
}

function currentIntent(): SupervisorIntent | undefined {
  return store.getIntent(OPERATION)
}

function assertSingleManagedBroker(): void {
  const alive = table.alive()
  expect(alive.length).toBeLessThanOrEqual(1)
  const nonces = new Set(alive.map((record) => record.nonce))
  expect(nonces.size).toBe(alive.length)
}

function assertTerminalReceipt(): void {
  const intent = currentIntent()
  expect(intent).toBeDefined()
  expect(['rolled_back', 'rollback_failed']).toContain(intent?.state)
  expect(store.mutationLockHolder()).toBeUndefined()
  const results = store
    .listUnackedOutbox()
    .filter((row) => (row.envelope as { type: string }).type === 'maintenance.result')
  expect(results).toHaveLength(1)
  expect((results[0]?.envelope.payload as { status?: string }).status).toBe(intent?.state)
  expect(intent?.phaseSeq).toBeGreaterThan(7)
}

function assertPointerTarget(): void {
  const launch = readLaunchState(launchStatePath)
  expect(launch.candidateDigest).toBe(oldRelease.digest)
  expect(launch.lastGoodDigest).toBe(oldRelease.digest)
  expect(store.getMeta('currentDigest')).toBe(oldRelease.digest)
}

describe('rolling_back crash + hard-reboot matrix', () => {
  for (const breakpoint of BREAKPOINTS) {
    it(`resumes after a supervisor crash at ${breakpoint}`, async () => {
      seedRollingBack(breakpoint)
      await resume()
      assertTerminalReceipt()
      expect(currentIntent()?.state).toBe('rolled_back')
      assertPointerTarget()
      assertSingleManagedBroker()
      expect(fetcherCalls).toHaveLength(0)
      expect(table.alive(newRelease.digest)).toHaveLength(0)
      expect(table.alive(oldRelease.digest)).toHaveLength(1)
    })

    it(`resumes after a hard reboot at ${breakpoint}`, async () => {
      seedRollingBack(breakpoint)
      await resume({ reboot: true })
      assertTerminalReceipt()
      expect(currentIntent()?.state).toBe('rolled_back')
      assertPointerTarget()
      expect(fetcherCalls).toHaveLength(0)
      expect(table.alive(newRelease.digest)).toHaveLength(0)
      // A health fact recorded before a hard reboot does not prove the process
      // survived. Convergence must top last-good up rather than close the
      // operation over zero live processes.
      assertSingleManagedBroker()
      expect(table.alive(oldRelease.digest)).toHaveLength(1)
    })
  }

  it('is idempotent: a second resume/reconcile starts nothing and keeps the receipt', async () => {
    seedRollingBack('ready-before-terminal')
    const { broker } = await resume()
    const startsAfterFirst = broker.started.length
    assertTerminalReceipt()

    const persisted = currentIntent()
    if (persisted !== undefined) await lifecycle(broker).resumeIntent(persisted)
    await lifecycle(broker).reconcile(reconcilePayload(newRelease.digest, 'succeeded'))
    expect(broker.started).toHaveLength(startsAfterFirst)
    assertTerminalReceipt()
    expect(table.alive(oldRelease.digest)).toHaveLength(1)
  })

  it('keeps rolled_back but reports availability when last-good cannot be restarted', async () => {
    seedRollingBack('health-recorded-before-terminal')
    const broker = new RecordingBroker({
      table,
      failStartFor: new Set([oldRelease.digest]),
    })
    await resume({ broker, reboot: true })
    // The rollback outcome stands; the missing process is an availability
    // issue in the terminal result/event, not a different terminal state.
    expect(currentIntent()?.state).toBe('rolled_back')
    expect(store.mutationLockHolder()).toBeUndefined()
    expect(broker.started).toHaveLength(0)
    expect(table.alive()).toHaveLength(0)
    expect(events.some((event) => event.phase === 'rolling_back')).toBe(true)
    const terminator = events.filter((event) => event.phase === 'rolled_back').at(-1)
    expect(terminator?.detail).toContain('last-good broker unavailable')
    expect(terminator?.errorCode).toBeUndefined()
  })

  it('keeps recovery_required when last-good ownership is unknown', async () => {
    seedRollingBack('health-recorded-before-terminal')
    const lastGoodPid = (currentIntent()?.journal as ActivationJournal).rollbackPid
    const broker = new RecordingBroker({
      table,
      onInspect: (facts) =>
        facts.pid === lastGoodPid
          ? { status: 'unknown', reason: 'procfs unreadable' }
          : table.inspect(facts),
    })
    await resume({ broker })
    // Unprovable status is not evidence that the process is gone: the gate
    // stays closed and the mutation lock is not released.
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(broker.started).toHaveLength(0)
    expect(table.alive(oldRelease.digest)).toHaveLength(1)
    expect(store.listUnackedOutbox()).toHaveLength(0)
    expect(events.at(-1)?.errorCode).toBe('RECOVERY_REQUIRED')
  })

  it('keeps recovery_required on a reused last-good PID', async () => {
    seedRollingBack('health-recorded-before-terminal', { rollbackStartTime: 1 })
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(store.listUnackedOutbox()).toHaveLength(0)
    expect(table.alive(oldRelease.digest)).toHaveLength(1)
  })

  it('keeps recovery_required on a last-good nonce mismatch', async () => {
    seedRollingBack('health-recorded-before-terminal', { rollbackNonce: 'e'.repeat(32) })
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(store.listUnackedOutbox()).toHaveLength(0)
    expect(table.alive(oldRelease.digest)).toHaveLength(1)
  })

  it('keeps recovery_required when the last-good scan window is unprovable', async () => {
    seedRollingBack('health-recorded-before-terminal', {
      rollbackPid: undefined,
      rollbackStartTime: undefined,
    })
    const broker = new RecordingBroker({
      table,
      scanOwnedResult: () => ({
        status: 'unknown',
        reason: 'release ownership unreadable',
      }),
    })
    await resume({ broker })
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(broker.started).toHaveLength(0)
    expect(store.listUnackedOutbox()).toHaveLength(0)
  })

  it('does not let reconcile override an in-flight rolling_back intent', async () => {
    seedRollingBack('first-commit')
    const broker = new RecordingBroker({ table })
    await lifecycle(broker).reconcile(reconcilePayload(newRelease.digest, 'succeeded'))
    expect(currentIntent()?.state).toBe('rolling_back')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect((currentIntent()?.journal as ActivationJournal).rollbackStep).toBe('stop_candidate')
  })

  it('fails closed when the candidate cannot be proven stopped', async () => {
    seedRollingBack('first-commit')
    const broker = new RecordingBroker({
      table,
      stopOwnedResult: () => ({ status: 'failed', reason: 'broker did not stop' }),
    })
    await resume({ broker })
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(newRelease.digest)
    expect(table.alive(newRelease.digest)).toHaveLength(1)
    expect(store.listUnackedOutbox()).toHaveLength(0)
    expect(events.at(-1)?.errorCode).toBe('RECOVERY_REQUIRED')
  })

  it('fails closed on an unknown ownership verdict', async () => {
    seedRollingBack('first-commit')
    const broker = new RecordingBroker({
      table,
      onInspect: () => ({ status: 'unknown', reason: 'procfs unreadable' }),
    })
    await resume({ broker })
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(table.alive(newRelease.digest)).toHaveLength(1)
  })

  it('never spawns a second last-good broker when the scan cannot prove the window empty', async () => {
    seedRollingBack('last-good-spawned')
    const broker = new RecordingBroker({
      table,
      // A live candidate whose release ownership is unreadable is not proof
      // that the spawn window is empty.
      scanOwnedResult: () => ({
        status: 'unknown',
        reason: 'release ownership unreadable for pid 99',
      }),
    })
    await resume({ broker })
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(broker.started).toHaveLength(0)
    expect(store.mutationLockHolder()).toBe(OPERATION)
    // The seeded last-good process is untouched; nothing new was started.
    expect(table.alive()).toHaveLength(1)
    expect(table.alive(oldRelease.digest)).toHaveLength(1)
  })

  it('starts last-good once when the scan window is provably empty', async () => {
    seedRollingBack('last-good-spawned')
    const broker = new RecordingBroker({ table })
    await resume({ broker, reboot: true })
    expect(currentIntent()?.state).toBe('rolled_back')
    expect(broker.started).toHaveLength(1)
    assertTerminalReceipt()
    expect(table.alive(oldRelease.digest)).toHaveLength(1)
  })

  it('fails closed on a PID reuse instead of killing the new owner', async () => {
    const seeded = seedRollingBack('first-commit', {
      candidateNonce: 'f'.repeat(32),
      candidateStartTime: 1,
    })
    await resume()
    // A live process at the recorded PID with a different identity is not ours;
    // the gate stays closed and nothing is signalled or started.
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(table.records.get(seeded.candidatePid)?.alive).toBe(true)
    expect(table.alive(oldRelease.digest)).toHaveLength(0)
    expect(store.listUnackedOutbox()).toHaveLength(0)
  })

  it('fails closed when the target manifest is missing', async () => {
    seedRollingBack('first-commit')
    rmSync(join(dataDir, 'releases', oldRelease.digest, 'manifest.json'))
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(table.alive(oldRelease.digest)).toHaveLength(0)
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(newRelease.digest)
  })

  it('fails closed when the target tree was tampered with', async () => {
    seedRollingBack('first-commit')
    writeFileSync(
      join(dataDir, 'releases', oldRelease.digest, 'fixture/marker.txt'),
      'tampered',
    )
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
  })

  it('continues a legacy v1 journal only when it crashed before the switch', async () => {
    seedRollingBack('candidate-exit', {}, true)
    await resume()
    expect(currentIntent()?.state).toBe('rolled_back')
    assertTerminalReceipt()
    expect(table.alive(oldRelease.digest)).toHaveLength(1)
  })

  it('fails closed on a legacy v1 journal that already switched', async () => {
    seedRollingBack(
      'first-commit',
      { rolledBack: true, rollbackStep: undefined },
      true,
    )
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(table.alive(oldRelease.digest)).toHaveLength(0)
  })

  it('fails closed on a legacy v1 journal stuck in the unrecorded spawn window', async () => {
    seedRollingBack(
      'first-commit',
      {
        switched: true,
        candidateStarted: false,
        candidatePid: undefined,
        candidateNonce: undefined,
        candidateStartTime: undefined,
      },
      true,
    )
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(table.alive(oldRelease.digest)).toHaveLength(0)
  })

  it('fails closed on an unsupported journal schema', async () => {
    seedRollingBack('first-commit', { schemaVersion: 99 })
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
    expect(table.alive(oldRelease.digest)).toHaveLength(0)
  })

  it('fails closed when the mutation lock belongs to another operation', async () => {
    seedRollingBack('first-commit')
    store.releaseMutationLock(OPERATION)
    const other = rollbackCommand({
      operationId: 'op-other',
      currentDigest: oldRelease.digest,
      targetDigest: newRelease.digest,
    })
    expect(store.registerIntent(other, new Date(Date.now() + 1).toISOString()).outcome).toBe(
      'inserted',
    )
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe('op-other')
    expect(table.alive(oldRelease.digest)).toHaveLength(0)
  })

  it('fails closed when the journal belongs to another operation/request', async () => {
    seedRollingBack('first-commit', { requestHash: 'e'.repeat(64) })
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe(OPERATION)
  })

  it('fails closed when launch-state points at another operation', async () => {
    seedRollingBack('first-commit')
    writeLaunchState(launchStatePath, {
      schemaVersion: '1',
      candidateDigest: newRelease.digest,
      lastGoodDigest: oldRelease.digest,
      operationId: 'other-operation',
    })
    await resume()
    expect(currentIntent()?.state).toBe('recovery_required')
  })

  it('drives every durable sub-step in order on a normal automatic rollback', async () => {
    // Prepare the pre-upgrade facts: A is current and compatible.
    store.setMeta('currentDigest', oldRelease.digest)
    writeLaunchState(launchStatePath, {
      schemaVersion: '1',
      candidateDigest: oldRelease.digest,
      lastGoodDigest: ZERO_DIGEST,
      operationId: 'initial-install',
    })
    const broker = new RecordingBroker({ table, failReadyFor: new Set([newRelease.digest]) })
    const upgradeLifecycle = lifecycle(broker, async (input) => {
      const digest = input.claim.initialReleaseGrant.releaseDigest
      fetcherCalls.push(digest ?? 'unknown')
      return { rootDir: newRelease.rootDir }
    })
    const persisted = currentIntent()
    if (persisted === undefined) throw new Error('intent missing')
    await upgradeLifecycle.resumeIntent(persisted)

    const intent = currentIntent()
    expect(intent?.state).toBe('rolled_back')
    const journal = intent?.journal as ActivationJournal
    expect(journal.rollbackStep).toBe('finalize')
    expect(journal.rollbackAttempted).toBe(true)
    expect(journal.rollbackTargetDigest).toBe(oldRelease.digest)
    expect(journal.candidateStoppedAt).toBeDefined()
    expect(journal.checkpointedAt).toBeDefined()
    expect(journal.rolledBack).toBe(true)
    expect(journal.rollbackNonce).toBeDefined()
    expect(journal.rollbackPid).toBeDefined()
    expect(journal.rollbackHealthyAt).toBeDefined()
    expect(journal.operationId).toBe(OPERATION)
    expect(events.map((event) => event.phase)).toContain('rolling_back')
    assertTerminalReceipt()
    expect(table.alive()).toHaveLength(1)
    expect(table.alive(oldRelease.digest)).toHaveLength(1)
    expect(fetcherCalls).toEqual([newRelease.digest])
  })
})

function reconcilePayload(
  currentDigest: string,
  state: 'succeeded' | 'failed' | 'running',
): MaintenanceReconcilePayload {
  return {
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    approvalRevision: 3,
    identityGeneration: 1,
    maintenanceEpoch: EPOCH,
    currentDigest,
    stateVersion: 1,
    operations: [
      {
        operationId: OPERATION,
        requestHash: command.requestHash,
        kind: 'upgrade',
        state,
        phaseSeq: 9,
        currentDigest,
        targetDigest: newRelease.digest,
        stateVersion: 1,
        identityGeneration: 1,
      },
    ],
    generatedAt: new Date().toISOString(),
  } as MaintenanceReconcilePayload
}

describe('rollback journal facts are readable across versions', () => {
  it('keeps v1 journals readable for non-rollback stages', async () => {
    // The install-stage resume path is covered by ota.test.ts; here we only
    // prove the reader does not reset known v1 facts into empty defaults.
    store.recordIntentPhase(OPERATION, 'installing', 4, {
      schemaVersion: 1,
      phase: 'installing',
      oldDigest: oldRelease.digest,
      newDigest: newRelease.digest,
      stateVersion: 1,
      stagingRoot: newRelease.rootDir,
      manifestDigest: newRelease.digest,
      oldConfig: {},
      newConfig: {},
    })
    const persisted = currentIntent()
    expect(persisted?.journal).toMatchObject({ oldDigest: oldRelease.digest })
    // Reading is side-effect free; the file stays v1 until the next commit.
    expect(readFileSync(launchStatePath, 'utf8')).toContain(oldRelease.digest)
  })
})
