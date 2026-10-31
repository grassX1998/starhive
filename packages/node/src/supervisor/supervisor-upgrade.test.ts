/**
 * Independent supervisor-upgrade executor (gateway-plan §7.4/§13, oracle major-2).
 *
 * The executor stages/verifies a supervisor release, writes a durable handover
 * journal and starts the fixed helper. It never quiesces or restarts the
 * business broker; the new supervisor confirms from the journal after the main
 * unit restart and the reconnect reconcile emits the terminal result.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MaintenanceReconcilePayload } from '@starhive/contracts'
import { OtaLifecycle } from './ota.js'
import {
  type HandoverJournal,
  type StartupHandoverAction,
  type SupervisorHandoverPort,
} from './handover.js'
import { writeLaunchState } from './launch-state.js'
import { SupervisorStore } from './state-store.js'
import {
  FakeReleaseFetcher,
  RecordingBroker,
  ZERO_DIGEST,
  buildReleaseFixture,
  supervisorUpgradeCommand,
  type ReleaseFixture,
} from './test-helpers/ota-fixtures.js'

const DEVICE_ID = 'dev_testnode'
const ENROLLMENT_ID = 'enr_test'
const EPOCH = '00000000-0000-4000-8000-000000000001'
const OLD_SUPERVISOR = 'a'.repeat(64)
const BUSINESS = 'f'.repeat(64)

class FakeHandoverPort implements SupervisorHandoverPort {
  journal: HandoverJournal | undefined
  startCalls = 0
  startResult: { ok: boolean; error?: string } = { ok: true }
  removed = 0
  reconciles: string[] = []

  read(): HandoverJournal | undefined {
    return this.journal
  }
  write(journal: HandoverJournal): void {
    this.journal = journal
  }
  startHelper(journal: HandoverJournal): { ok: boolean; error?: string } {
    this.startCalls += 1
    if (this.startResult.ok) this.journal = { ...journal, phase: 'switched' }
    return this.startResult
  }
  reconcileOnStartup(runningDigest: string): StartupHandoverAction {
    this.reconciles.push(runningDigest)
    return 'none'
  }
  remove(): void {
    this.removed += 1
    this.journal = undefined
  }
}

let root: string
let dataDir: string
let supervisorRoot: string
let newRelease: ReleaseFixture
let store: SupervisorStore
let broker: RecordingBroker
let handover: FakeHandoverPort
let lifecycle: OtaLifecycle
let events: { phase: string; phaseSeq: number; errorCode?: string }[]
let results: { status: string; phase: string }[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'starhive-supervisor-upgrade-'))
  dataDir = root
  supervisorRoot = join(root, 'supervisor')
  newRelease = buildReleaseFixture({
    rootDir: join(root, 'fixtures', 'new-supervisor'),
  })
  writeLaunchState(join(supervisorRoot, 'launch-state'), {
    schemaVersion: '1',
    candidateDigest: OLD_SUPERVISOR,
    lastGoodDigest: ZERO_DIGEST,
    operationId: 'initial-install',
  })
  store = new SupervisorStore({ path: join(supervisorRoot, 'state', 'supervisor.db') })
  store.setMeta('currentDigest', BUSINESS)
  store.setMeta('stateVersion', '1')
  store.setMeta('supervisorDigest', OLD_SUPERVISOR)
  events = []
  results = []
  broker = new RecordingBroker()
  handover = new FakeHandoverPort()
  lifecycle = new OtaLifecycle({
    dataDir,
    supervisorRoot,
    store,
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    fetcher: new FakeReleaseFetcher(
      new Map([[newRelease.digest, newRelease.rootDir]]),
    ).fetch,
    broker,
    handover,
    supervisorDigest: () => store.getMeta('supervisorDigest') ?? null,
    emitEvent: (_intent, event) => events.push(event as never),
    emitResult: (_intent, result) => results.push(result),
    diskAvailable: () => 1_000_000_000_000,
    tmuxCheck: () => ({ ok: true }),
    sleep: async () => {},
    readyTimeoutMs: 100,
  })
})

afterEach(() => {
  try {
    store.close()
  } catch {
    // already closed
  }
  rmSync(root, { recursive: true, force: true })
})

function command(overrides: Partial<Parameters<typeof supervisorUpgradeCommand>[0]> = {}) {
  return supervisorUpgradeCommand({
    operationId: `op_${'b'.repeat(32)}`,
    currentDigest: OLD_SUPERVISOR,
    targetDigest: newRelease.digest,
    stateVersion: 1,
    ...overrides,
  })
}

async function runUpgrade(overrides: Partial<Parameters<typeof supervisorUpgradeCommand>[0]> = {}) {
  const registration = store.registerIntent(command(overrides))
  if (registration.outcome !== 'inserted') throw new Error('intent was not inserted')
  await lifecycle.resumeIntent(registration.intent)
  return registration.intent
}

function reconcilePayload(): MaintenanceReconcilePayload {
  return {
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    approvalRevision: 3,
    identityGeneration: 1,
    maintenanceEpoch: EPOCH,
    currentDigest: BUSINESS,
    stateVersion: 1,
    operations: [],
    generatedAt: new Date().toISOString(),
  } as unknown as MaintenanceReconcilePayload
}

describe('supervisor-upgrade executor', () => {
  it('stages and verifies the supervisor runtime, then starts the helper without touching the broker', async () => {
    const intent = await runUpgrade()

    expect(events.map((event) => event.phase)).toEqual([
      'staging',
      'verifying',
      'installing',
      'activating',
      'activating',
    ])
    const published = join(
      supervisorRoot,
      'releases',
      newRelease.digest,
      'runtime',
      'supervisor',
      'supervisor.mjs',
    )
    expect(existsSync(published)).toBe(true)
    expect(handover.startCalls).toBe(1)
    expect(handover.journal?.phase).toBe('switched')
    expect(handover.journal?.oldDigest).toBe(OLD_SUPERVISOR)
    expect(handover.journal?.newDigest).toBe(newRelease.digest)
    expect(store.getIntent(intent.operationId)?.state).toBe('activating')
    expect(store.getIntent(intent.operationId)?.journal.helperStarted).toBe(true)

    // The business broker is never quiesced, stopped or restarted.
    expect(broker.quiesceCalls).toBe(0)
    expect(broker.stopped).toEqual([])
    expect(broker.started).toEqual([])
    // The helper owns the switch after the durable journal write.
    expect(
      store.getIntent(intent.operationId)?.journal.handoverPhase,
    ).toBe('prepared')
  })

  it('confirms from the journal after restart and completes on reconnect', async () => {
    const intent = await runUpgrade()
    // Helper already switched launch-state and the new supervisor is running.
    store.setMeta('supervisorDigest', newRelease.digest)
    handover.journal = { ...(handover.journal as HandoverJournal), phase: 'switched' }

    await lifecycle.resumeIntent(store.getIntent(intent.operationId)!)
    expect(handover.journal?.phase).toBe('confirmed')
    expect(store.getIntent(intent.operationId)?.state).toBe('awaiting_connection')
    expect(events.at(-1)?.phase).toBe('awaiting_connection')

    await lifecycle.reconcile(reconcilePayload())
    expect(store.getIntent(intent.operationId)?.state).toBe('succeeded')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ status: 'succeeded', phase: 'succeeded' })
    expect(handover.removed).toBe(1)
  })

  it('completes a lost confirmation during the next maintenance reconcile', async () => {
    const intent = await runUpgrade()
    store.setMeta('supervisorDigest', newRelease.digest)
    handover.journal = {
      ...(handover.journal as HandoverJournal),
      phase: 'confirmed',
      confirmedAt: new Date().toISOString(),
    }
    store.recordIntentPhaseDurably(
      intent.operationId,
      'awaiting_connection',
      store.getIntent(intent.operationId)!.phaseSeq + 1,
      { ...store.getIntent(intent.operationId)!.journal, handoverPhase: 'confirmed' },
    )

    await lifecycle.reconcile(reconcilePayload())
    expect(store.getIntent(intent.operationId)?.state).toBe('succeeded')
    expect(results[0]?.status).toBe('succeeded')
  })

  it('reports the old supervisor rollback and releases the mutation slot', async () => {
    const intent = await runUpgrade()
    handover.journal = {
      ...(handover.journal as HandoverJournal),
      phase: 'rolled-back',
      failure: 'new supervisor did not confirm in time',
    }

    await lifecycle.resumeIntent(store.getIntent(intent.operationId)!)
    expect(store.getIntent(intent.operationId)?.state).toBe('awaiting_connection')
    expect(events.at(-1)?.phase).toBe('awaiting_connection')
    // The old supervisor digest remains current locally.
    expect(store.getMeta('supervisorDigest')).toBe(OLD_SUPERVISOR)

    await lifecycle.reconcile(reconcilePayload())
    expect(store.getIntent(intent.operationId)?.state).toBe('rolled_back')
    expect(results[0]?.status).toBe('rolled_back')
    expect(handover.removed).toBe(1)
    expect(store.mutationLockHolder()).toBeUndefined()
  })

  it('fails safely before any switch when the helper cannot start', async () => {
    handover.startResult = { ok: false, error: 'spawn denied' }
    const intent = await runUpgrade()

    expect(store.getIntent(intent.operationId)?.state).toBe('failed')
    expect(events.at(-1)?.phase).toBe('failed')
    expect(handover.journal).toBeUndefined()
    expect(handover.removed).toBe(1)
    expect(store.getMeta('supervisorDigest')).toBe(OLD_SUPERVISOR)
  })

  it('rejects a stale expected digest and an already-current target', async () => {
    const stale = store.registerIntent(
      command({ operationId: `op_${'c'.repeat(32)}`, currentDigest: '9'.repeat(64) }),
    )
    if (stale.outcome !== 'inserted') throw new Error('intent was not inserted')
    await lifecycle.resumeIntent(stale.intent)
    expect(store.getIntent(stale.intent.operationId)?.state).toBe('failed')
    expect(events.at(-1)?.errorCode).toBe('OPERATION_CONFLICT')
    store.releaseMutationLock(stale.intent.operationId)

    const current = store.registerIntent(
      command({
        operationId: `op_${'d'.repeat(32)}`,
        targetDigest: OLD_SUPERVISOR,
      }),
    )
    if (current.outcome !== 'inserted') throw new Error('intent was not inserted')
    await lifecycle.resumeIntent(current.intent)
    expect(store.getIntent(current.intent.operationId)?.state).toBe('failed')
  })
})
