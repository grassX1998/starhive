/**
 * WP07 secure wiring: query results stay volatile, agent.command results are
 * durable and only marked processed after the outbox accepts them.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  agentCreateCommandSchema,
  newCorrelationId,
  newDeviceId,
  newMessageId,
  type EnvelopeV2,
  type EnvelopeV2Type,
} from '@starhive/contracts'
import { AgentdStore } from './store.js'
import { WorkspaceService } from './workspace.js'
import { attachSecureWorkspace, type SecureWorkspaceClient } from './secure.js'
import type { DurableNodeConsumer, DurableNodeContext } from '../core/durable.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeClient(): {
  client: SecureWorkspaceClient
  volatile: EnvelopeV2[]
  durable: EnvelopeV2[]
  consumers: Map<string, DurableNodeConsumer>
  handlers: Map<string, (envelope: EnvelopeV2) => void | Promise<void>>
} {
  const volatile: EnvelopeV2[] = []
  const durable: EnvelopeV2[] = []
  const consumers = new Map<string, DurableNodeConsumer>()
  const handlers = new Map<string, (envelope: EnvelopeV2) => void | Promise<void>>()
  const client: SecureWorkspaceClient = {
    isActive: true,
    approvalRevision: 3,
    connectionEpoch: '00000000-0000-4000-8000-000000000001',
    sendVolatile: (envelope) => {
      volatile.push(envelope)
      return true
    },
    sendDurable: (envelope) => {
      durable.push(envelope)
    },
    onVolatile: (type, handler) => {
      handlers.set(type, handler)
      return () => handlers.delete(type)
    },
    onDurable: (type, consumer) => {
      consumers.set(type, consumer)
    },
  }
  return { client, volatile, durable, consumers, handlers }
}

describe('attachSecureWorkspace', () => {
  it('answers device.query through the volatile path', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-wp07-secure-'))
    dirs.push(home)
    mkdirSync(join(home, 'project'))
    const store = new AgentdStore({ path: ':memory:' })
    const service = new WorkspaceService({
      deviceId: newDeviceId(),
      homeDir: home,
      allowedRoots: [{ id: 'home', path: home }],
      agentd: {
        socket: 'starhive',
        sessionPrefix: 'starhive-',
        bindingStore: store,
      } as unknown as ConstructorParameters<typeof WorkspaceService>[0]['agentd'],
    })
    const { client, volatile, handlers } = fakeClient()
    attachSecureWorkspace(client, service)

    const handler = handlers.get('device.query')
    expect(handler).toBeDefined()
    await handler?.({
      v: 2,
      type: 'device.query',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date().toISOString(),
      admissionRevision: 3,
      payload: { requestId: 'req_query', op: 'fs.list', path: home, showHidden: false, limit: 20 },
    })
    expect(volatile).toHaveLength(1)
    expect(volatile[0]?.type).toBe('device.query.result')
    expect(volatile[0]?.payload).toMatchObject({
      requestId: 'req_query',
      op: 'fs.list',
      ok: true,
    })
    store.close()
  })

  it('emits agent.result durably and marks the inbox row processed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-wp07-secure-'))
    dirs.push(home)
    const store = new AgentdStore({ path: ':memory:' })
    const service = new WorkspaceService({
      deviceId: newDeviceId(),
      homeDir: home,
      allowedRoots: [{ id: 'home', path: home }],
      agentd: {
        socket: 'starhive',
        sessionPrefix: 'starhive-',
        bindingStore: store,
      } as unknown as ConstructorParameters<typeof WorkspaceService>[0]['agentd'],
    })
    const { client, volatile, durable, consumers } = fakeClient()
    attachSecureWorkspace(client, service)

    const consumer = consumers.get('agent.command')
    expect(consumer).toBeDefined()
    const command = agentCreateCommandSchema.parse({
      operationId: 'op_wp07_wire',
      requestKey: 'req_wp07_wire',
      requestHash: 'a'.repeat(64),
      action: 'create',
      instanceId: 'ins_wp07_wire',
      agentDefinitionId: 'agt_00000000000000000000000000000000',
      definitionRevision: 'rev-1',
      workspaceId: 'wsp_wire',
      canonicalPath: home,
      fsIdentity: {
        dev: String(statSync(home).dev),
        ino: String(statSync(home).ino),
      },
      agentKind: 'claude',
      templateVersion: 'tpl-1',
      releaseDigest: 'b'.repeat(64),
    })
    let processed = false
    const context = {
      row: {
        id: 1,
        receivedOrder: 1,
        peerDeviceId: 'control',
        peerEnrollmentId: '',
        admissionRevision: 3,
        messageId: 'msg_agent',
        type: 'agent.command',
        envelope: {
          v: 2,
          type: 'agent.command',
          messageId: 'msg_agent',
          correlationId: 'corr_agent',
          sentAt: new Date().toISOString(),
          admissionRevision: 3,
          payload: command,
        } as EnvelopeV2,
        envelopeDigest: 'c'.repeat(64),
        receivedAt: new Date().toISOString(),
        status: 'processing',
        consumerId: 'wp07',
        processingBootId: 'boot',
        retryCount: 0,
        nextAttemptAt: null,
        lastErrorCode: null,
        processedAt: null,
      },
      markProcessed: () => {
        processed = true
      },
      markRejected: () => {},
      scheduleRetry: () => {},
      markRecoveryRequired: () => {},
    } as unknown as DurableNodeContext

    await consumer?.(context)
    expect(processed).toBe(true)
    expect(volatile).toHaveLength(0)
    expect(durable).toHaveLength(1)
    expect(durable[0]?.type).toBe('agent.result')
    expect(durable[0]?.payload).toMatchObject({
      operationId: 'op_wp07_wire',
      requestKey: 'req_wp07_wire',
      status: 'failed',
      error: { code: 'TOOLCHAIN_UNAVAILABLE' },
    })
    store.close()
  })
})
