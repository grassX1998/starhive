import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  maintenanceCommandPayloadSchema,
  type MaintenanceCommandPayload,
  type MaintenanceEventPayload,
} from '@starhive/contracts'
import {
  MaintenanceCommandHandler,
  type SupervisorIdentityState,
} from './handler.js'
import { createPlaceholderOperationRegistry } from './operations.js'
import { SupervisorStore } from './state-store.js'

const EPOCH = '00000000-0000-4000-8000-000000000001'
const directories: string[] = []
const stores: SupervisorStore[] = []

function tempStore(): SupervisorStore {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-supervisor-handler-'))
  directories.push(dir)
  const store = new SupervisorStore({ path: join(dir, 'supervisor.db') })
  stores.push(store)
  return store
}

function command(overrides: Partial<MaintenanceCommandPayload> = {}): MaintenanceCommandPayload {
  return maintenanceCommandPayloadSchema.parse({
    operationId: 'op-one',
    requestKey: 'req-one',
    requestHash: 'b'.repeat(64),
    deviceId: 'dev_testnode',
    enrollmentId: 'enr_test',
    approvalRevision: 3,
    identityGeneration: 1,
    maintenanceEpoch: EPOCH,
    kind: 'rotate-identity',
    expectedCurrentDigest: null,
    targetDigest: null,
    manifestDigest: null,
    expectedStateVersion: 0,
    deadline: new Date(Date.now() + 60_000).toISOString(),
    purge: false,
    force: false,
    ...overrides,
  })
}

function identity(overrides: Partial<SupervisorIdentityState> = {}): SupervisorIdentityState {
  return {
    phase: 'approved',
    approvalRevision: 3,
    maintenanceEpoch: EPOCH,
    identityGeneration: 1,
    maintenanceReady: true,
    ...overrides,
  }
}

function handlerFor(
  store: SupervisorStore,
  options: {
    identity?: SupervisorIdentityState
    events?: MaintenanceEventPayload[]
    now?: () => Date
  } = {},
): MaintenanceCommandHandler {
  const events = options.events ?? []
  return new MaintenanceCommandHandler({
    store,
    operations: createPlaceholderOperationRegistry(),
    deviceId: 'dev_testnode',
    enrollmentId: 'enr_test',
    identity: () => options.identity ?? identity(),
    probe: () => ({ currentDigest: 'a'.repeat(64), stateVersion: 2, identityGeneration: 1 }),
    emitEvent: (event) => events.push(event),
    now: options.now ?? (() => new Date()),
  })
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed by a test
    }
  }
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('maintenance command reducer', () => {
  it('refuses every command while the identity is pending', async () => {
    const store = tempStore()
    const events: MaintenanceEventPayload[] = []
    const handler = handlerFor(store, { identity: identity({ phase: 'pending' }), events })
    const decision = await handler.intake(command())
    expect(decision).toEqual({
      accepted: false,
      code: 'PENDING_IDENTITY',
      operationId: 'op-one',
    })
    expect(store.listIntents()).toHaveLength(0)
    expect(events).toHaveLength(0)
  })

  it('registers an intent, takes the lock and emits a probing event', async () => {
    const store = tempStore()
    const events: MaintenanceEventPayload[] = []
    const handler = handlerFor(store, { events })
    const decision = await handler.intake(command())
    expect(decision.accepted).toBe(true)
    expect(decision.accepted && decision.duplicate).toBe(false)

    const intent = store.getIntent('op-one')
    expect(intent?.state).toBe('probing')
    expect(intent?.phaseSeq).toBe(1)
    expect(store.mutationLockHolder()).toBe('op-one')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      operationId: 'op-one',
      kind: 'rotate-identity',
      phase: 'probing',
      currentDigest: 'a'.repeat(64),
      stateVersion: 2,
      identityGeneration: 1,
    })
  })

  it('returns the same operation for a duplicate and one event only', async () => {
    const store = tempStore()
    const events: MaintenanceEventPayload[] = []
    const handler = handlerFor(store, { events })
    await handler.intake(command())
    const duplicate = await handler.intake(command())
    expect(duplicate).toEqual({
      accepted: true,
      duplicate: true,
      operationId: 'op-one',
      outcome: 'duplicate',
    })
    expect(store.listIntents()).toHaveLength(1)
    expect(events).toHaveLength(1)
  })

  it('rejects a different hash for the same operationId', async () => {
    const store = tempStore()
    const handler = handlerFor(store)
    await handler.intake(command())
    const conflict = await handler.intake(command({ requestHash: 'f'.repeat(64) }))
    expect(conflict).toEqual({
      accepted: false,
      code: 'OPERATION_CONFLICT',
      operationId: 'op-one',
    })
    expect(store.getIntent('op-one')?.requestHash).toBe('b'.repeat(64))
  })

  it('rejects a second mutation while the lock is held', async () => {
    const store = tempStore()
    const handler = handlerFor(store)
    await handler.intake(command())
    const second = await handler.intake(
      command({ operationId: 'op-two', requestKey: 'req-two', requestHash: 'f'.repeat(64) }),
    )
    expect(second).toEqual({
      accepted: false,
      code: 'MUTATION_LOCKED',
      operationId: 'op-two',
      holder: 'op-one',
    })
    expect(store.getIntent('op-two')).toBeUndefined()
  })

  it('refuses stale approval, wrong epoch, wrong generation and expired deadlines', async () => {
    const store = tempStore()
    const handler = handlerFor(store)
    expect(await handler.intake(command({ approvalRevision: 2 }))).toMatchObject({
      accepted: false,
      code: 'STALE_APPROVAL',
    })
    expect(
      await handler.intake(
        command({ maintenanceEpoch: '00000000-0000-4000-8000-000000000002' }),
      ),
    ).toMatchObject({ accepted: false, code: 'EPOCH_CONFLICT' })
    expect(
      await handler.intake(
        command({
          kind: 'upgrade',
          expectedCurrentDigest: 'a'.repeat(64),
          targetDigest: 'b'.repeat(64),
          manifestDigest: 'c'.repeat(64),
          identityGeneration: 2,
        }),
      ),
    ).toMatchObject({ accepted: false, code: 'IDENTITY_GENERATION_CONFLICT' })
    expect(
      await handler.intake(
        command({ deadline: new Date(Date.now() - 1_000).toISOString() }),
      ),
    ).toMatchObject({ accepted: false, code: 'EXPIRED' })
    expect(store.listIntents()).toHaveLength(0)
  })

  it('refuses foreign identity commands', async () => {
    const store = tempStore()
    const handler = handlerFor(store)
    expect(await handler.intake(command({ deviceId: 'dev_other' as MaintenanceCommandPayload['deviceId'] }))).toMatchObject({
      accepted: false,
      code: 'IDENTITY_MISMATCH',
    })
    expect(await handler.intake(command({ enrollmentId: 'enr_other' }))).toMatchObject({
      accepted: false,
      code: 'IDENTITY_MISMATCH',
    })
  })

  it('keeps revoked identities closed except for the WP10 result-only seam', async () => {
    const store = tempStore()
    const revoked = identity({
      phase: 'revoked',
      maintenanceReady: false,
      resultOnly: { operationId: 'op-uninstall', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    })
    const handler = handlerFor(store, { identity: revoked })
    expect(await handler.intake(command())).toMatchObject({
      accepted: false,
      code: 'IDENTITY_REVOKED',
    })
    expect(
      await handler.intake(command({ operationId: 'op-uninstall' })),
    ).toMatchObject({ accepted: false, code: 'RESULT_ONLY_SCOPE' })
    expect(store.listIntents()).toHaveLength(0)
  })

  it('treats an expired result-only scope as fully revoked', async () => {
    const store = tempStore()
    const handler = handlerFor(store, {
      identity: identity({
        phase: 'revoked',
        maintenanceReady: false,
        resultOnly: {
          operationId: 'op-uninstall',
          expiresAt: new Date(Date.now() - 1_000).toISOString(),
        },
      }),
    })
    expect(
      await handler.intake(command({ operationId: 'op-uninstall' })),
    ).toMatchObject({ accepted: false, code: 'IDENTITY_REVOKED' })
  })
})
