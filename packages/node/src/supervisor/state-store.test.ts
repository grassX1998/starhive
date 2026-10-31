import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { maintenanceCommandPayloadSchema, type MaintenanceCommandPayload } from '@starhive/contracts'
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
})
