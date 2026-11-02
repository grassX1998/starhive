import { statSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  maintenanceAdmissionPayloadSchema,
  newCorrelationId,
  newMessageId,
} from '@starhive/contracts'
import { LoopbackServer } from '../core/test-helpers/loopback-server.js'
import { verifyHandshake, readLaunchState, writeLaunchState } from './launch-state.js'
import {
  readHandoverJournal,
  writeHandoverJournal,
  type HandoverJournal,
} from './handover.js'
import { SupervisorService } from './service.js'
import { upgradeCommand } from './test-helpers/ota-fixtures.js'

const DEVICE_ID = 'dev_testnode'
const ENROLLMENT_ID = 'enr_test'
const RELEASE_DIGEST = 'a'.repeat(64)
const EPOCH = '00000000-0000-4000-8000-000000000001'

let server: LoopbackServer
let service: SupervisorService | undefined
let home: string

beforeEach(async () => {
  server = await LoopbackServer.start()
  home = mkdtempSync(join(tmpdir(), 'starhive-supervisor-service-'))
})

afterEach(async () => {
  await service?.stop()
  service = undefined
  await server.close()
  rmSync(home, { recursive: true, force: true })
})

function admissionFrame(): Record<string, unknown> {
  return {
    v: 2,
    type: 'maintenance.admission',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: maintenanceAdmissionPayloadSchema.parse({
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      approvalRevision: 2,
      phase: 'approved',
      maintenanceEpoch: EPOCH,
      heartbeatIntervalMs: 30_000,
    }),
  }
}

function requestIpc(path: string, request: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      socket.end()
      resolve(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>)
    })
    socket.on('error', reject)
  })
}

function handoverJournal(newDigest: string, oldDigest: string): HandoverJournal {
  const now = new Date().toISOString()
  return {
    schemaVersion: 1,
    operationId: `op_${'f'.repeat(32)}`,
    oldDigest,
    newDigest,
    startTimeoutMs: 1_000,
    phase: 'switched',
    createdAt: now,
    updatedAt: now,
  }
}

function serviceOptions(releaseDigest: string): ConstructorParameters<typeof SupervisorService>[0] {
  return {
    home,
    serverUrl: server.url,
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    bootId: randomUUID(),
    maintenanceEpoch: EPOCH,
    supervisorVersion: '0.0.0-test',
    releaseDigest,
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 10,
    reconnectMaxDelayMs: 20,
    reconnectJitterMs: 0,
    bootNonce: 'e'.repeat(32),
  }
}

describe('SupervisorService', () => {
  it('adopts the bootstrap install digest when no OTA intent has recorded one', () => {
    writeLaunchState(join(home, 'launch-state'), {
      schemaVersion: '1',
      candidateDigest: RELEASE_DIGEST,
      lastGoodDigest: '0'.repeat(64),
      operationId: 'initial-install',
    })
    service = new SupervisorService({
      home,
      serverUrl: server.url,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      bootId: randomUUID(),
      maintenanceEpoch: EPOCH,
      supervisorVersion: '0.0.0-test',
      releaseDigest: RELEASE_DIGEST,
      heartbeatIntervalMs: 0,
      reconnectDelayMs: 10,
      reconnectMaxDelayMs: 20,
      reconnectJitterMs: 0,
      bootNonce: 'e'.repeat(32),
    })
    expect(service.store.getMeta('currentDigest')).toBe(RELEASE_DIGEST)
  })

  it('confirms a pending handover when the new supervisor starts', async () => {
    const oldDigest = 'b'.repeat(64)
    writeLaunchState(join(home, 'launch-state'), {
      schemaVersion: '1',
      candidateDigest: RELEASE_DIGEST,
      lastGoodDigest: oldDigest,
      operationId: `op_${'f'.repeat(32)}`,
    })
    writeHandoverJournal(home, handoverJournal(RELEASE_DIGEST, oldDigest))
    service = new SupervisorService(serviceOptions(RELEASE_DIGEST))
    await service.start()

    expect(readHandoverJournal(home)?.phase).toBe('confirmed')
    expect(service.store.getMeta('supervisorDigest')).toBe(RELEASE_DIGEST)
  })

  it('restores the old launch-state after a hard-reboot fallback', async () => {
    const newDigest = 'c'.repeat(64)
    writeLaunchState(join(home, 'launch-state'), {
      schemaVersion: '1',
      candidateDigest: newDigest,
      lastGoodDigest: RELEASE_DIGEST,
      operationId: `op_${'f'.repeat(32)}`,
    })
    writeHandoverJournal(home, handoverJournal(newDigest, RELEASE_DIGEST))
    service = new SupervisorService(serviceOptions(RELEASE_DIGEST))
    await service.start()

    expect(readHandoverJournal(home)?.phase).toBe('rolled-back')
    expect(readLaunchState(join(home, 'launch-state'))).toEqual({
      schemaVersion: '1',
      candidateDigest: RELEASE_DIGEST,
      lastGoodDigest: RELEASE_DIGEST,
      operationId: `op_${'f'.repeat(32)}`,
    })
  })

  it('keeps maintenance ready when the broker cannot start', async () => {
    service = new SupervisorService({
      home,
      serverUrl: server.url,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      bootId: randomUUID(),
      maintenanceEpoch: EPOCH,
      supervisorVersion: '0.0.0-test',
      releaseDigest: RELEASE_DIGEST,
      broker: { command: join(home, 'does-not-exist', 'run.sh') },
      heartbeatIntervalMs: 0,
      reconnectDelayMs: 10,
      reconnectMaxDelayMs: 20,
      reconnectJitterMs: 0,
      bootNonce: 'e'.repeat(32),
    })
    await service.start()

    await server.waitForConnection()
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.register')
    server.send(admissionFrame())
    await server.waitForFrame((entry) => entry.frame.type === 'maintenance.ready')

    expect(service.status()).toMatchObject({
      phase: 'ready',
      identityPhase: 'approved',
      approvalRevision: 2,
      brokerRunning: false,
    })
    expect(service.broker?.lastExit).toEqual({ code: null, signal: null })
  })

  it('binds the startup handshake to this pid, starttime and boot nonce', async () => {
    service = new SupervisorService({
      home,
      serverUrl: server.url,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      bootId: randomUUID(),
      maintenanceEpoch: EPOCH,
      supervisorVersion: '0.0.0-test',
      releaseDigest: RELEASE_DIGEST,
      heartbeatIntervalMs: 0,
      bootNonce: 'f'.repeat(32),
    })
    await service.start()
    const handshakePath = join(home, 'run', 'handshake')
    expect(statSync(handshakePath).mode & 0o777).toBe(0o600)
    const lines = readFileSync(handshakePath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe(String(process.pid))
    expect(lines[2]).toBe('f'.repeat(32))

    expect(
      verifyHandshake({
        handshake: service.handshake,
        expectedNonce: 'f'.repeat(32),
        expectedPid: process.pid,
      }),
    ).toEqual({ ok: true })
    expect(
      verifyHandshake({
        handshake: service.handshake,
        expectedNonce: 'e'.repeat(32),
      }),
    ).toEqual({ ok: false, code: 'HANDSHAKE_NONCE_MISMATCH' })
  })

  it('refuses a default broker start while an OTA intent owns the slot', async () => {
    service = new SupervisorService({
      ...serviceOptions(RELEASE_DIGEST),
      broker: { command: join(home, 'does-not-exist', 'run.sh') },
    })
    const registration = service.store.registerIntent(
      upgradeCommand({
        operationId: 'op-busy-entry',
        currentDigest: RELEASE_DIGEST,
        targetDigest: 'c'.repeat(64),
      }),
    )
    expect(registration.outcome).toBe('inserted')

    expect(await service.startBroker()).toEqual({ ok: false, error: 'OPERATION_BUSY' })
    expect(service.broker?.running).toBe(false)
    expect(service.broker?.lastExit).toBeUndefined()
  })

  it('exposes a 0600 local IPC socket with a closed op set', async () => {
    service = new SupervisorService({
      home,
      serverUrl: server.url,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      bootId: randomUUID(),
      maintenanceEpoch: EPOCH,
      supervisorVersion: '0.0.0-test',
      releaseDigest: RELEASE_DIGEST,
      heartbeatIntervalMs: 0,
    })
    await service.start()
    const socketPath = join(home, 'run', 'supervisor.sock')
    expect(statSync(socketPath).mode & 0o777).toBe(0o600)

    const status = await requestIpc(socketPath, { id: '1', op: 'status' })
    expect(status.ok).toBe(true)
    expect(status.result).toMatchObject({ identityPhase: 'pending' })

    const unknown = await requestIpc(socketPath, { id: '2', op: 'shell' })
    expect(unknown).toEqual({ id: '2', ok: false, error: 'UNKNOWN_OP' })

    const noBroker = await requestIpc(socketPath, { id: '3', op: 'broker.start' })
    expect(noBroker).toEqual({
      id: '3',
      ok: true,
      result: { ok: false, error: 'NO_BROKER_CONFIGURED' },
    })
  })
})
