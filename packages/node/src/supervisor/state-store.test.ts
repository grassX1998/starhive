import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { maintenanceCommandPayloadSchema, type MaintenanceCommandPayload } from '@starhive/contracts'
import { buildMaintenanceEnvelope } from './maintenance-envelope.js'
import { SupervisorStore } from './state-store.js'

const DIGEST = 'a'.repeat(64)
const directories: string[] = []

function tempStore(): { store: SupervisorStore; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-supervisor-store-'))
  directories.push(dir)
  const path = join(dir, 'supervisor.db')
  return { store: new SupervisorStore({ path }), path }
}

function command(overrides: Partial<MaintenanceCommandPayload> = {}): MaintenanceCommandPayload {
  return maintenanceCommandPayloadSchema.parse({
    operationId: 'op-one',
    requestKey: 'req-one',
    requestHash: 'b'.repeat(64),
    deviceId: 'dev_testnode',
    enrollmentId: 'enr_test',
    approvalRevision: 2,
    identityGeneration: 1,
    maintenanceEpoch: '00000000-0000-4000-8000-000000000001',
    kind: 'upgrade',
    expectedCurrentDigest: DIGEST,
    targetDigest: 'c'.repeat(64),
    manifestDigest: 'd'.repeat(64),
    expectedStateVersion: 3,
    deadline: new Date(Date.now() + 60_000).toISOString(),
    purge: false,
    force: false,
    ...overrides,
  })
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SupervisorStore', () => {
  it('applies core durable migrations plus supervisor tables idempotently', () => {
    const { store, path } = tempStore()
    expect(store.appliedMigrations().map((migration) => migration.version)).toEqual([
      1, 2, 3, 100,
    ])
    store.close()
    const reopened = new SupervisorStore({ path })
    expect(reopened.appliedMigrations()).toHaveLength(4)
    reopened.close()
  })

  it('dedupes the same operation/hash and conflicts on a different hash', () => {
    const { store } = tempStore()
    const first = store.registerIntent(command())
    expect(first.outcome).toBe('inserted')
    expect(first.outcome === 'inserted' && first.intent.phaseSeq).toBe(0)

    const duplicate = store.registerIntent(command())
    expect(duplicate.outcome).toBe('duplicate')
    expect(store.listIntents()).toHaveLength(1)

    const conflict = store.registerIntent(command({ requestHash: 'e'.repeat(64) }))
    expect(conflict.outcome).toBe('conflict')
    expect(conflict.outcome === 'conflict' && conflict.intent.requestHash).toBe('b'.repeat(64))
    store.close()
  })

  it('holds one mutation lock; a second operation is refused until release', () => {
    const { store } = tempStore()
    expect(store.registerIntent(command()).outcome).toBe('inserted')
    expect(store.mutationLockHolder()).toBe('op-one')

    const second = store.registerIntent(
      command({ operationId: 'op-two', requestKey: 'req-two', requestHash: 'f'.repeat(64) }),
    )
    expect(second.outcome).toBe('locked')
    expect(second.outcome === 'locked' && second.holder).toBe('op-one')
    expect(store.listIntents().map((intent) => intent.operationId)).toEqual(['op-one'])

    expect(store.releaseMutationLock('op-two')).toBe(false)
    expect(store.releaseMutationLock('op-one')).toBe(true)
    expect(store.mutationLockHolder()).toBeUndefined()
    expect(
      store.registerIntent(
        command({ operationId: 'op-two', requestKey: 'req-two', requestHash: 'f'.repeat(64) }),
      ).outcome,
    ).toBe('inserted')
    store.close()
  })

  it('persists phaseSeq monotonically and ignores stale journal updates', () => {
    const { store } = tempStore()
    store.registerIntent(command())
    expect(store.recordIntentPhase('op-one', 'probing', 1, { step: 'probe' })).toBe(true)
    expect(store.recordIntentPhase('op-one', 'staging', 2, { step: 'stage' })).toBe(true)
    expect(store.recordIntentPhase('op-one', 'probing', 1)).toBe(false)
    const intent = store.getIntent('op-one')
    expect(intent?.state).toBe('staging')
    expect(intent?.phaseSeq).toBe(2)
    expect(intent?.journal).toEqual({ step: 'stage' })
    store.close()
  })

  it('keeps meta values across reopen', () => {
    const { store, path } = tempStore()
    store.setMeta('identityGeneration', '4')
    store.close()
    const reopened = new SupervisorStore({ path })
    expect(reopened.getMeta('identityGeneration')).toBe('4')
    reopened.close()
  })

  it('records only broker-reported schema versions as the single source', () => {
    const { store, path } = tempStore()
    expect(store.brokerStateVersion()).toBeUndefined()
    expect(store.recordBrokerStateVersion(undefined)).toBe(false)
    expect(store.recordBrokerStateVersion(-1)).toBe(false)
    expect(store.recordBrokerStateVersion(1.5)).toBe(false)
    expect(store.brokerStateVersion()).toBeUndefined()
    expect(store.recordBrokerStateVersion(4)).toBe(true)
    expect(store.brokerStateVersion()).toBe(4)
    store.close()
    const reopened = new SupervisorStore({ path })
    expect(reopened.brokerStateVersion()).toBe(4)
    reopened.close()
  })

  it('commits a terminal rollback, its durable receipt and the lock atomically', () => {
    const { store } = tempStore()
    store.registerIntent(command())
    const envelope = buildMaintenanceEnvelope('maintenance.result', {
      operationId: 'op-one',
      requestHash: 'b'.repeat(64),
      kind: 'upgrade',
      status: 'rolled_back',
      phase: 'rolled_back',
      phaseSeq: 1,
      currentDigest: DIGEST,
      stateVersion: 3,
      identityGeneration: 1,
      cleanupState: 'unverified',
      completedAt: new Date().toISOString(),
    })

    expect(
      store.finalizeIntentWithReceipt({
        operationId: 'op-one',
        state: 'rolled_back',
        phaseSeq: 1,
        journal: { schemaVersion: 2, phase: 'rolled_back', result: 'rolled_back' },
        envelope: envelope as never,
      }),
    ).toBe(true)
    expect(store.getIntent('op-one')?.state).toBe('rolled_back')
    expect(store.getIntent('op-one')?.phaseSeq).toBe(1)
    expect(store.mutationLockHolder()).toBeUndefined()
    expect(store.listUnackedOutbox().map((row) => row.envelope.type)).toEqual([
      'maintenance.result',
    ])
    // The slot is free again, but the closed operation cannot write twice.
    expect(
      store.finalizeIntentWithReceipt({
        operationId: 'op-one',
        state: 'rollback_failed',
        phaseSeq: 2,
        journal: {},
        envelope: envelope as never,
      }),
    ).toBe(false)
    expect(store.getIntent('op-one')?.state).toBe('rolled_back')
    store.close()
  })

  it('refuses to finalize while another operation holds the mutation lock', () => {
    const { store } = tempStore()
    store.registerIntent(command())
    store.releaseMutationLock('op-one')
    store.registerIntent(
      command({ operationId: 'op-two', requestKey: 'req-two', requestHash: 'f'.repeat(64) }),
    )
    const envelope = buildMaintenanceEnvelope('maintenance.result', {
      operationId: 'op-one',
      requestHash: 'b'.repeat(64),
      kind: 'upgrade',
      status: 'rolled_back',
      phase: 'rolled_back',
      phaseSeq: 1,
      currentDigest: DIGEST,
      stateVersion: 3,
      identityGeneration: 1,
      cleanupState: 'unverified',
      completedAt: new Date().toISOString(),
    })
    expect(
      store.finalizeIntentWithReceipt({
        operationId: 'op-one',
        state: 'rolled_back',
        phaseSeq: 1,
        journal: {},
        envelope: envelope as never,
      }),
    ).toBe(false)
    expect(store.getIntent('op-one')?.state).toBe('accepted')
    expect(store.mutationLockHolder()).toBe('op-two')
    expect(store.listUnackedOutbox()).toHaveLength(0)
    store.close()
  })
})
