/**
 * WP09b device relay: volatile query correlation and durable command replay.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  agentCreateCommandSchema,
  agentTerminateCommandSchema,
  envelopeV2Schema,
  newMessageId,
  type AgentResultPayload,
  type EnvelopeV2,
  type EnvelopeV2Type,
} from '@starhive/contracts'
import {
  DeviceRelayError,
  DeviceRelayService,
  type DeviceRelayTransport,
} from './device-relay.js'
import type { DurableConsumer, DurableConsumerContext } from './drain.js'
import type { AuthenticatedMessageContext } from './control/types.js'

const DEVICE = 'dev_wp09b_relay'
const EPOCH = '00000000-0000-4000-8000-000000000001'

function messageContext(
  deviceId: string,
  epoch: string,
): AuthenticatedMessageContext {
  return {
    peerDeviceId: deviceId as AuthenticatedMessageContext['peerDeviceId'],
    enrollmentId: 'enr_wp09b',
    approvalRevision: 3,
    connectionEpoch: epoch,
    channel: 'node',
    bootId: '00000000-0000-4000-8000-000000000002',
  }
}

class FakeTransport implements DeviceRelayTransport {
  readonly ttyProtocol = 2 as const
  readonly sentVolatile: EnvelopeV2[] = []
  readonly sentDurable: EnvelopeV2[] = []
  readonly volatileHandlers = new Map<
    EnvelopeV2Type,
    (envelope: EnvelopeV2, context: AuthenticatedMessageContext) => void | Promise<void>
  >()
  readonly durableConsumers = new Map<EnvelopeV2Type, DurableConsumer>()
  phase = 'active'
  revision: number | undefined = 3

  getDevice(deviceId: string): unknown {
    return deviceId === DEVICE && this.phase !== 'disconnected' ? { lastSeenAt: '' } : undefined
  }

  getConnectionPhase(): string {
    return this.phase
  }

  getConnectionEpoch(): string {
    return EPOCH
  }

  getAdmissionRevision(): number | undefined {
    return this.revision
  }

  onVolatile(
    type: EnvelopeV2Type,
    handler: (envelope: EnvelopeV2, context: AuthenticatedMessageContext) => void | Promise<void>,
  ): () => void {
    this.volatileHandlers.set(type, handler)
    return () => this.volatileHandlers.delete(type)
  }

  sendVolatileToDevice(_deviceId: string, envelope: EnvelopeV2): boolean {
    this.sentVolatile.push(envelope)
    return true
  }

  sendDurable(_deviceId: string, envelope: EnvelopeV2): number {
    this.sentDurable.push(envelope)
    return this.sentDurable.length
  }

  registerDurableConsumer(type: EnvelopeV2Type, consumer: DurableConsumer): void {
    this.durableConsumers.set(type, consumer)
  }

  reply(
    envelope: EnvelopeV2,
    context: AuthenticatedMessageContext = messageContext(DEVICE, EPOCH),
  ): void {
    void this.volatileHandlers.get('device.query.result')?.(envelope, context)
  }

  deliverAgentResult(
    payload: AgentResultPayload,
    peer: AuthenticatedMessageContext = messageContext(DEVICE, EPOCH),
  ): void {
    const consumer = this.durableConsumers.get('agent.result')
    const context = {
      peer,
      row: {
        messageId: newMessageId(),
        type: 'agent.result',
        envelope: { type: 'agent.result', payload },
      },
      markProcessed: vi.fn(),
      markRejected: vi.fn(),
      scheduleRetry: vi.fn(),
      markRecoveryRequired: vi.fn(),
    } as unknown as DurableConsumerContext
    void consumer?.(context)
  }
}

function replyFor(sent: EnvelopeV2, payload: Record<string, unknown>): EnvelopeV2 {
  return envelopeV2Schema.parse({
    v: 2,
    type: 'device.query.result',
    messageId: newMessageId(),
    correlationId: sent.messageId,
    sentAt: new Date().toISOString(),
    admissionRevision: 3,
    payload,
  })
}

function terminateCommand(overrides: Record<string, unknown> = {}) {
  return agentTerminateCommandSchema.parse({
    operationId: 'op_wp09b_1',
    requestKey: 'req_wp09b_1',
    requestHash: 'a'.repeat(64),
    action: 'terminate',
    instanceId: 'ins_wp09b_1',
    expectedGeneration: 2,
    ...overrides,
  })
}

describe('DeviceRelayService query', () => {
  it('correlates a volatile request with its requestId and returns the success payload', async () => {
    const transport = new FakeTransport()
    const relay = new DeviceRelayService({ transport })
    relay.start()

    const pending = relay.query(DEVICE, { op: 'fs.list', path: '/home/me', showHidden: false, limit: 20 })
    const sent = transport.sentVolatile[0]
    expect(sent?.type).toBe('device.query')
    expect(sent?.payload).toMatchObject({ op: 'fs.list', path: '/home/me' })
    const requestId = (sent?.payload as { requestId: string }).requestId

    transport.reply(
      replyFor(sent!, {
        requestId,
        op: 'fs.list',
        ok: true,
        canonicalPath: '/home/me',
        parentPath: '/home',
        entries: [],
      }),
    )
    await expect(pending).resolves.toMatchObject({
      ok: true,
      op: 'fs.list',
      canonicalPath: '/home/me',
    })
    relay.stop()
  })

  it('ignores a reply forged by another device or another connection epoch', async () => {
    const transport = new FakeTransport()
    const relay = new DeviceRelayService({ transport, queryTimeoutMs: 40 })
    relay.start()

    const pendingCrossDevice = relay.query(DEVICE, {
      op: 'fs.list',
      path: '/home/me',
      showHidden: false,
      limit: 20,
    })
    const sentCrossDevice = transport.sentVolatile[0]!
    transport.reply(
      replyFor(sentCrossDevice, {
        requestId: (sentCrossDevice.payload as { requestId: string }).requestId,
        op: 'fs.list',
        ok: true,
        canonicalPath: '/home/me',
        parentPath: '/home',
        entries: [],
      }),
      messageContext('dev_wp09b_other', EPOCH),
    )
    await expect(pendingCrossDevice).rejects.toMatchObject({ code: 'TIMEOUT' })

    const pendingStaleEpoch = relay.query(DEVICE, {
      op: 'workspace.resolve',
      path: '/srv/work',
    })
    const sentStaleEpoch = transport.sentVolatile[1]!
    transport.reply(
      replyFor(sentStaleEpoch, {
        requestId: (sentStaleEpoch.payload as { requestId: string }).requestId,
        op: 'workspace.resolve',
        ok: true,
        canonicalPath: '/srv/work',
        fsIdentity: { dev: '1', ino: '2' },
        rootId: 'root_wp09b',
      }),
      messageContext(DEVICE, '00000000-0000-4000-8000-0000000000ff'),
    )
    await expect(pendingStaleEpoch).rejects.toMatchObject({ code: 'TIMEOUT' })
    relay.stop()
  })

  it('rethrows the node workspace code and times out a silent device', async () => {
    const transport = new FakeTransport()
    const relay = new DeviceRelayService({ transport, queryTimeoutMs: 25 })
    relay.start()

    const pending = relay.query(DEVICE, { op: 'workspace.resolve', path: '/srv/work' })
    const sent = transport.sentVolatile[0]!
    transport.reply(
      replyFor(sent, {
        requestId: (sent.payload as { requestId: string }).requestId,
        op: 'workspace.resolve',
        ok: false,
        error: { code: 'PATH_CHANGED', message: 'moved', retryable: false },
      }),
    )
    await expect(pending).rejects.toMatchObject({ code: 'PATH_CHANGED' })

    await expect(
      relay.query(DEVICE, { op: 'fs.list', path: '/', showHidden: false, limit: 10 }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
    relay.stop()
  })

  it('rejects a pending or offline device before writing to the socket', async () => {
    const transport = new FakeTransport()
    const relay = new DeviceRelayService({ transport })
    relay.start()

    transport.phase = 'quarantined'
    await expect(
      relay.query(DEVICE, { op: 'workspace.resolve', path: '/srv/work' }),
    ).rejects.toMatchObject({ code: 'DEVICE_PENDING' })

    transport.phase = 'disconnected'
    await expect(
      relay.query(DEVICE, { op: 'workspace.resolve', path: '/srv/work' }),
    ).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' })

    expect(transport.sentVolatile).toHaveLength(0)
    relay.stop()
  })
})

describe('DeviceRelayService durable agent commands', () => {
  it('does not let another device mutate an operation projection', () => {
    const transport = new FakeTransport()
    const relay = new DeviceRelayService({ transport })
    relay.start()

    const operation = relay.sendAgentCommand(DEVICE, terminateCommand())
    transport.deliverAgentResult(
      {
        operationId: operation.operationId,
        status: 'succeeded',
      } as AgentResultPayload,
      messageContext('dev_wp09b_other', EPOCH),
    )
    expect(relay.getAgentOperation(operation.operationId)?.status).toBe('pending')
    relay.stop()
  })

  it('sends once per requestKey, updates the projection on agent.result, and exposes it', () => {
    const transport = new FakeTransport()
    const relay = new DeviceRelayService({ transport })
    relay.start()

    const command = terminateCommand()
    const first = relay.sendAgentCommand(DEVICE, command)
    expect(first.status).toBe('pending')
    expect(transport.sentDurable).toHaveLength(1)
    expect(transport.sentDurable[0]?.payload).toMatchObject({
      action: 'terminate',
      instanceId: 'ins_wp09b_1',
    })

    const replay = relay.sendAgentCommand(DEVICE, terminateCommand())
    expect(replay).toBe(first)
    expect(transport.sentDurable).toHaveLength(1)

    expect(() =>
      relay.sendAgentCommand(
        DEVICE,
        terminateCommand({ requestHash: 'b'.repeat(64) }),
      ),
    ).toThrowError(DeviceRelayError)

    transport.deliverAgentResult({
      operationId: 'op_wp09b_1',
      requestKey: 'req_wp09b_1',
      status: 'failed',
      error: { code: 'GENERATION_STALE', message: 'stale', retryable: false },
    })
    expect(relay.getAgentOperation('op_wp09b_1')).toMatchObject({
      status: 'failed',
      error: { code: 'GENERATION_STALE' },
    })
    relay.stop()
  })

  it('replays a create requestKey with control-minted ids without a second intent', () => {
    const transport = new FakeTransport()
    const relay = new DeviceRelayService({ transport })
    relay.start()

    const base = {
      requestKey: 'req_wp09b_create',
      requestHash: 'd'.repeat(64),
      action: 'create' as const,
      agentDefinitionId: 'agt_00000000000000000000000000000001',
      definitionRevision: 'v1',
      workspaceId: 'ws_wp09b',
      canonicalPath: '/srv/work',
      fsIdentity: { dev: '1', ino: '2' },
      agentKind: 'claude' as const,
      templateVersion: 'v1',
      releaseDigest: 'e'.repeat(64),
    }
    const first = relay.sendAgentCommand(
      DEVICE,
      agentCreateCommandSchema.parse({
        ...base,
        operationId: 'op_create_1',
        instanceId: 'ins_create_1',
      }),
    )
    const replay = relay.sendAgentCommand(
      DEVICE,
      agentCreateCommandSchema.parse({
        ...base,
        operationId: 'op_create_2',
        instanceId: 'ins_create_2',
      }),
    )
    expect(replay).toBe(first)
    expect(replay.instanceId).toBe('ins_create_1')
    expect(transport.sentDurable).toHaveLength(1)
    relay.stop()
  })

  it('refuses a command when no durable path is mounted', () => {
    const transport = new FakeTransport()
    Object.defineProperty(transport, 'sendDurable', { value: undefined })
    const relay = new DeviceRelayService({ transport })
    relay.start()
    expect(() => relay.sendAgentCommand(DEVICE, terminateCommand())).toThrowError(
      /durable v2 command/,
    )
    expect(relay.getAgentOperation('op_wp09b_1')).toBeUndefined()
    relay.stop()
  })
})
