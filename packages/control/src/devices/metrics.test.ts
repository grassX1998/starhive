import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  deviceMetricsViewSchema,
  envelopeV2Schema,
  metricsPayloadSchema,
  newCorrelationId,
  newDeviceId,
  newMessageId,
  type DeviceId,
  type EnvelopeV2,
  type MetricsPayload,
} from '@starhive/contracts'
import { useTempStores } from '../core/store/test-helpers.js'
import type { DeviceEvent } from '../transport/index.js'
import { MetricsRegistry } from './metrics.js'
import { projectDeviceDtoV2 } from './projection.js'
import {
  DeviceService,
  type DeviceLiveConnection,
  type DeviceTransport,
  type MetricsVolatileSource,
} from './service.js'
import type { AuthenticatedMessageContext } from '../transport/index.js'

const { tempHome, openStore } = useTempStores()
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z')
const DEVICE_ID = newDeviceId()
const BOOT_ID = randomUUID()

function payload(deviceId: DeviceId, seq: number, bootId = BOOT_ID): MetricsPayload {
  return metricsPayloadSchema.parse({
    deviceId,
    bootId,
    seq,
    sampledAt: new Date(BASE_MS).toISOString(),
    intervalMs: 5_000,
    cpu: { status: 'ok', logicalCpus: 4, usedPercent: 12.5 },
    memory: {
      status: 'ok',
      totalBytes: '8589934592',
      usedBytes: '4294967296',
      usedPercent: 50,
      semantics: 'total-minus-free-including-cache',
    },
    disk: {
      status: 'ok',
      path: '/home/m5-metrics',
      totalBytes: '1000',
      usedBytes: '600',
      availableBytes: '400',
      usedPercent: 60,
    },
  })
}

/** In-memory stand-in for the transport registry + sighting stream. */
class FakeTransport implements DeviceTransport {
  readonly connections = new Map<string, DeviceLiveConnection>()

  onDeviceSeen(_listener: (event: DeviceEvent) => void): () => void {
    return () => {}
  }

  getDevice(deviceId: string): DeviceLiveConnection | undefined {
    return this.connections.get(deviceId)
  }
}

describe('MetricsRegistry', () => {
  it('dedupes on bootId+seq and ignores stale sequence numbers', () => {
    const registry = new MetricsRegistry({ now: () => BASE_MS })
    expect(registry.ingest(payload(DEVICE_ID, 3))).toBe(true)
    expect(registry.ingest(payload(DEVICE_ID, 3))).toBe(false)
    expect(registry.ingest(payload(DEVICE_ID, 2))).toBe(false)
    expect(registry.ingest(payload(DEVICE_ID, 4))).toBe(true)
    expect(registry.latest(DEVICE_ID)?.value.seq).toBe(4)

    const restarted = randomUUID()
    expect(registry.ingest(payload(DEVICE_ID, 1, restarted))).toBe(true)
    expect(registry.latest(DEVICE_ID)?.value.bootId).toBe(restarted)
  })

  it('derives fresh/stale/offline/missing from the control receive clock', () => {
    let now = BASE_MS
    const registry = new MetricsRegistry({ now: () => now })
    expect(registry.view(DEVICE_ID, { online: true })).toEqual({
      state: 'missing',
      latest: null,
    })
    expect(registry.view(DEVICE_ID, { online: false })).toEqual({
      state: 'offline',
      latest: null,
    })

    registry.ingest(payload(DEVICE_ID, 1), BASE_MS)
    now = BASE_MS + 15_000
    const fresh = registry.view(DEVICE_ID, { online: true })
    expect(fresh.state).toBe('fresh')
    expect(fresh.latest?.ageMs).toBe(15_000)
    expect(() => deviceMetricsViewSchema.parse(fresh)).not.toThrow()

    now = BASE_MS + 15_001
    const stale = registry.view(DEVICE_ID, { online: true })
    expect(stale.state).toBe('stale')
    expect(stale.latest?.ageMs).toBe(15_001)

    const offline = registry.view(DEVICE_ID, { online: false })
    expect(offline.state).toBe('offline')
    expect(offline.latest?.value.seq).toBe(1)
    expect(() => deviceMetricsViewSchema.parse(offline)).not.toThrow()

    const restarted = new MetricsRegistry({ now: () => now })
    expect(restarted.view(DEVICE_ID, { online: true }).state).toBe('missing')
  })

  it('keeps a 120-point ring and returns a newest-last window', () => {
    const registry = new MetricsRegistry({ now: () => BASE_MS })
    for (let seq = 1; seq <= 130; seq += 1) {
      registry.ingest(payload(DEVICE_ID, seq), BASE_MS + seq)
    }
    expect(registry.latest(DEVICE_ID)?.value.seq).toBe(130)
    expect(registry.history(DEVICE_ID)).toHaveLength(120)
    expect(registry.history(DEVICE_ID)[0]?.value.seq).toBe(11)
    const window = registry.history(DEVICE_ID, 5)
    expect(window.map((sample) => sample.value.seq)).toEqual([126, 127, 128, 129, 130])
  })

  it('trims the oldest history under budget but keeps every latest sample', () => {
    const registry = new MetricsRegistry({ now: () => BASE_MS, historyBudgetBytes: 1 })
    const devices = [newDeviceId(), newDeviceId()]
    for (const deviceId of devices) {
      for (let seq = 1; seq <= 5; seq += 1) {
        registry.ingest(payload(deviceId, seq), BASE_MS + seq)
      }
    }
    expect(registry.historyTruncated).toBe(true)
    for (const deviceId of devices) {
      expect(registry.history(deviceId).map((sample) => sample.value.seq)).toEqual([5])
      expect(registry.latest(deviceId)?.value.seq).toBe(5)
    }
    expect(registry.stats()).toMatchObject({ devices: 2, samples: 2, historyTruncated: true })
  })

  it('clears a removed device', () => {
    const registry = new MetricsRegistry({ now: () => BASE_MS })
    registry.ingest(payload(DEVICE_ID, 1))
    registry.remove(DEVICE_ID)
    expect(registry.latest(DEVICE_ID)).toBeNull()
    expect(registry.stats().samples).toBe(0)
  })
})

describe('DeviceService metrics projection', () => {
  it('subscribes to the production secure-metrics source on start/stop', () => {
    const store = openStore({ home: tempHome() })
    const handlers = new Set<(envelope: EnvelopeV2, context: AuthenticatedMessageContext) => void>()
    const source: MetricsVolatileSource = {
      onVolatile(_type, handler) {
        handlers.add(handler)
        return () => {
          handlers.delete(handler)
        }
      },
    }
    const service = new DeviceService({
      store,
      transport: new FakeTransport(),
      metricsSource: source,
      now: () => BASE_MS,
      metrics: { now: () => BASE_MS },
    })
    service.start()
    expect(handlers.size).toBe(1)

    const sample = payload(DEVICE_ID, 7)
    const envelope = envelopeV2Schema.parse({
      v: 2,
      type: 'device.metrics',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date(BASE_MS).toISOString(),
      admissionRevision: 1,
      payload: sample,
    })
    const context: AuthenticatedMessageContext = {
      peerDeviceId: DEVICE_ID,
      enrollmentId: 'enr_metrics',
      approvalRevision: 1,
      connectionEpoch: '00000000-0000-4000-8000-000000000001',
      channel: 'node',
      bootId: BOOT_ID,
    }
    for (const handler of [...handlers]) handler(envelope, context)
    expect(service.getMetrics(DEVICE_ID).latest?.value.seq).toBe(7)

    service.stop()
    expect(handlers.size).toBe(0)
    store.close()
  })

  it('ingests volatile samples, follows online state and answers the read API', () => {
    let now = BASE_MS
    const transport = new FakeTransport()
    const store = openStore({ home: tempHome() })
    const service = new DeviceService({
      store,
      transport,
      now: () => now,
      metrics: { now: () => now },
    })

    expect(service.getMetricsView(DEVICE_ID)).toEqual({ state: 'offline', latest: null })
    expect(service.getMetrics(DEVICE_ID)).toEqual({ latest: null, samples: [] })

    transport.connections.set(DEVICE_ID, {
      lastSeenAt: new Date(BASE_MS).toISOString(),
    })
    expect(service.getMetricsView(DEVICE_ID).state).toBe('missing')
    service.registerSelf()
    service.ingestMetrics(payload(DEVICE_ID, 1), BASE_MS)
    const fresh = service.getMetricsView(DEVICE_ID)
    expect(fresh.state).toBe('fresh')
    expect(fresh.latest?.value.seq).toBe(1)

    now = BASE_MS + 20_000
    transport.connections.set(DEVICE_ID, {
      lastSeenAt: new Date(now).toISOString(),
    })
    expect(service.getMetricsView(DEVICE_ID).state).toBe('stale')

    transport.connections.delete(DEVICE_ID)
    expect(service.getMetricsView(DEVICE_ID).state).toBe('offline')

    const read = service.getMetrics(DEVICE_ID, 1)
    expect(read.latest?.value.seq).toBe(1)
    expect(read.samples).toHaveLength(1)

    service.clearMetrics(DEVICE_ID)
    expect(service.getMetricsView(DEVICE_ID).state).toBe('offline')
    expect(service.getMetrics(DEVICE_ID).latest).toBeNull()
    service.stop()
    store.close()
  })

  it('projects the v2 DTO with exactly one metrics representation', () => {
    const registry = new MetricsRegistry({ now: () => BASE_MS })
    registry.ingest(payload(DEVICE_ID, 1), BASE_MS)
    const view = registry.view(DEVICE_ID, { online: true })
    const dto = projectDeviceDtoV2(
      {
        id: DEVICE_ID,
        name: 'metrics-device',
        capabilities: {},
        online: true,
        approval: {
          state: 'approved',
          revision: 1,
          enrollmentId: 'enr_m5metrics',
          requestedAt: new Date(BASE_MS).toISOString(),
        },
        identity: {},
        connection: { phase: 'active' },
        dispatchable: true,
        deployment: { state: 'succeeded' },
        tools: [],
      },
      view,
    )
    expect(dto.metrics.state).toBe('fresh')
    expect(dto.metrics.latest?.value.seq).toBe(1)
  })
})
