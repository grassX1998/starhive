/**
 * WP05 secure exec bridge: durable dispatch/cancel consumption + v2 receipts.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  type DispatchPayload,
  type EnvelopeV2,
  type EnvelopeV2Type,
} from '@starhive/contracts'
import type { DurableNodeConsumer, DurableNodeContext } from '../core/durable.js'
import type { ExecCore } from './types.js'
import { NodeExecService } from './executor.js'
import { attachSecureExec, type SecureExecClient } from './secure.js'
import { dispatchPayload, MockDshDriver, TEST_DEVICE_ID, waitFor } from './test-helpers.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeClient(active: boolean): {
  client: SecureExecClient
  durable: EnvelopeV2[]
  queued: EnvelopeV2[]
  consumers: Map<string, DurableNodeConsumer>
} {
  const durable: EnvelopeV2[] = []
  const queued: EnvelopeV2[] = []
  const consumers = new Map<string, DurableNodeConsumer>()
  const client: SecureExecClient = {
    isActive: active,
    approvalRevision: 4,
    sendDurable: (envelope) => {
      durable.push(envelope)
    },
    onDurable: (type: EnvelopeV2Type, consumer) => {
      consumers.set(type, consumer)
    },
    store: {
      insertOutboxV2: (envelope) => {
        queued.push(envelope)
        return true
      },
    },
  }
  return { client, durable, queued, consumers }
}

function v2Dispatch(payload: DispatchPayload): EnvelopeV2 {
  return envelopeV2Schema.parse({
    v: 2,
    type: 'task.dispatch',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    admissionRevision: 4,
    payload,
  })
}

function context(envelope: EnvelopeV2, onProcessed: () => void): DurableNodeContext {
  return {
    row: {
      id: 1,
      messageId: envelope.messageId,
      type: envelope.type,
      envelope,
    } as unknown as DurableNodeContext['row'],
    markProcessed: onProcessed,
    markRejected: () => {},
    scheduleRetry: () => {},
    markRecoveryRequired: () => {},
  } as DurableNodeContext
}

function makeService(): NodeExecService {
  const home = mkdtempSync(join(tmpdir(), 'starhive-exec-secure-'))
  dirs.push(home)
  // The secure assembly supplies identity/paths only; handlers live on the
  // secure client (start() skips v1 `on()` registration).
  const core = {
    config: { deviceId: TEST_DEVICE_ID, databasePath: ':memory:' },
    send: () => undefined,
  } as unknown as ExecCore
  return new NodeExecService({
    core,
    driver: new MockDshDriver(),
    home,
    databasePath: ':memory:',
    workRoot: join(home, 'work'),
  })
}

describe('attachSecureExec', () => {
  it('consumes task.dispatch durably and emits a v2 receipt', async () => {
    const service = makeService()
    const { client, durable, consumers } = fakeClient(true)
    attachSecureExec(client, service)

    const consumer = consumers.get('task.dispatch')
    expect(consumer).toBeDefined()
    const payload = dispatchPayload({
      runtime: 'dsh',
      input: { mode: 'command', command: 'printf', args: ['secure-ok'] },
    })
    let processed = false
    await consumer?.(context(v2Dispatch(payload), () => {
      processed = true
    }))

    expect(processed).toBe(true)
    await waitFor(
      () => durable.some((item) => item.type === 'task.receipt' && item.payload.taskId === payload.taskId),
      3_000,
      'secure receipt',
    )
    const receipt = durable.find(
      (item) => item.type === 'task.receipt' && item.payload.taskId === payload.taskId,
    )
    expect(receipt).toMatchObject({ v: 2, admissionRevision: 4 })
    await service.close()
  })

  it('queues a pre-active receipt in the node outbox instead of dropping it', async () => {
    const service = makeService()
    const { client, durable, queued, consumers } = fakeClient(false)
    attachSecureExec(client, service)

    const consumer = consumers.get('task.cancel')
    expect(consumer).toBeDefined()
    const payload = dispatchPayload({
      runtime: 'dsh',
      input: { mode: 'command', command: 'printf', args: ['never-runs'] },
    })
    // Dispatch first (no receipt because cancel arrives before a lease), then
    // verify a normal pre-active receipt path through recover/deliver is not
    // required here: the sink queue is exercised directly via the executor.
    await service.handleDispatch(
      v2Dispatch(payload) as never,
      { mode: 'command', command: 'printf', args: ['queued-ok'] },
    )
    await waitFor(() => queued.some((item) => item.type === 'task.receipt'), 3_000, 'queued receipt')
    expect(queued.some((item) => item.type === 'task.receipt')).toBe(true)
    expect(durable).toHaveLength(0)
    await service.close()
  })
})
