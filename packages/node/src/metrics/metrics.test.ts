import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { envelopeV2Schema, metricsPayloadSchema } from '@starhive/contracts'
import {
  MetricsSampler,
  type CpuTimeSnapshot,
  type MetricsSources,
} from './sampler.js'
import {
  NodeMetricsService,
  type MetricsTimerHandle,
  type MetricsTransport,
} from './service.js'

const HOME = '/home/m5-metrics'

function fakeSources(overrides: Partial<MetricsSources> = {}): MetricsSources {
  return {
    cpu: () => [
      { idle: 100, total: 200, model: 'cpu-a' },
      { idle: 100, total: 200, model: 'cpu-a' },
    ],
    memory: () => ({ totalBytes: 1_000, freeBytes: 250 }),
    statfs: async () => ({ blocks: 10n, bsize: 100n, bfree: 4n, bavail: 2n }),
    ...overrides,
  }
}

function sampler(options: {
  cpu: () => readonly CpuTimeSnapshot[]
  sources?: Partial<MetricsSources>
  now?: () => number
}): MetricsSampler {
  return new MetricsSampler({
    home: HOME,
    sources: { ...fakeSources(options.sources), cpu: options.cpu },
    ...(options.now === undefined ? {} : { now: options.now }),
  })
}

class FakeTransport implements MetricsTransport {
  isActive = false
  approvalRevision: number | undefined = 7
  bootId: string = randomUUID()
  readonly sent: unknown[] = []

  sendVolatile(envelope: Parameters<MetricsTransport['sendVolatile']>[0]): boolean {
    if (!this.isActive) return false
    this.sent.push(envelope)
    return true
  }
}

function serviceWith(
  transport: FakeTransport,
  sources: Partial<MetricsSources> = {},
): NodeMetricsService {
  return new NodeMetricsService({
    deviceId: 'dev_m5metrics',
    transport,
    home: HOME,
    intervalMs: 1_000,
    sources: fakeSources(sources),
    now: () => Date.parse('2026-01-01T00:00:00.000Z'),
  })
}

describe('MetricsSampler', () => {
  it('marks the first CPU sample warming instead of inventing 0%', async () => {
    const sample = await sampler({ cpu: fakeSources().cpu }).sample()
    expect(sample.cpu).toEqual({ status: 'warming', logicalCpus: 2, usedPercent: null })
    expect(sample.memory).toEqual({
      status: 'ok',
      totalBytes: '1000',
      usedBytes: '750',
      usedPercent: 75,
      semantics: 'total-minus-free-including-cache',
    })
    expect(sample.disk).toEqual({
      status: 'ok',
      path: HOME,
      totalBytes: '1000',
      usedBytes: '600',
      availableBytes: '200',
      usedPercent: 60,
    })
  })

  it('computes CPU from the cumulative delta (100 × (1 - Δidle/Δtotal))', async () => {
    let tick = 0
    const first: readonly CpuTimeSnapshot[] = [
      { idle: 100, total: 200, model: 'cpu-a' },
      { idle: 100, total: 200, model: 'cpu-a' },
    ]
    const second: readonly CpuTimeSnapshot[] = [
      { idle: 125, total: 300, model: 'cpu-a' },
      { idle: 125, total: 300, model: 'cpu-a' },
    ]
    const instance = sampler({ cpu: () => (tick++ === 0 ? first : second) })
    expect((await instance.sample()).cpu.status).toBe('warming')
    expect((await instance.sample()).cpu).toEqual({
      status: 'ok',
      logicalCpus: 2,
      usedPercent: 75,
    })
  })

  it('returns warming on a CPU topology change or a non-positive delta', async () => {
    let mode: 'one' | 'two' | 'same' = 'one'
    const instance = sampler({
      cpu: () => {
        if (mode === 'one') return [{ idle: 100, total: 200, model: 'cpu-a' }]
        if (mode === 'two') {
          return [
            { idle: 100, total: 200, model: 'cpu-a' },
            { idle: 100, total: 200, model: 'cpu-b' },
          ]
        }
        return [
          { idle: 100, total: 200, model: 'cpu-a' },
          { idle: 100, total: 200, model: 'cpu-a' },
        ]
      },
    })
    await instance.sample()
    mode = 'two'
    expect((await instance.sample()).cpu).toEqual({
      status: 'warming',
      logicalCpus: 2,
      usedPercent: null,
    })
    const same = sampler({
      cpu: () => [{ idle: 100, total: 200, model: 'cpu-a' }],
    })
    await same.sample()
    expect((await same.sample()).cpu).toEqual({
      status: 'warming',
      logicalCpus: 1,
      usedPercent: null,
    })
  })

  it('keeps byte counts as exact BigInt decimal strings', async () => {
    const blocks = 9_007_199_254_740_993n
    const bsize = 4_096n
    const instance = sampler({
      cpu: fakeSources().cpu,
      sources: {
        statfs: async () => ({
          blocks,
          bsize,
          bfree: 1n,
          bavail: 2n,
        }),
      },
    })
    const disk = (await instance.sample()).disk
    expect(disk.status).toBe('ok')
    expect(disk.totalBytes).toBe((blocks * bsize).toString())
    expect(disk.usedBytes).toBe(((blocks - 1n) * bsize).toString())
    expect(disk.availableBytes).toBe((2n * bsize).toString())
  })

  it('isolates a disk failure to the disk metric', async () => {
    let calls = 0
    const instance = sampler({
      cpu: () => {
        calls += 1
        return calls === 1
          ? [{ idle: 100, total: 200, model: 'cpu-a' }]
          : [{ idle: 120, total: 300, model: 'cpu-a' }]
      },
      sources: {
        statfs: async () => {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        },
      },
    })
    await instance.sample()
    const sample = await instance.sample()
    expect(sample.cpu.status).toBe('ok')
    expect(sample.memory.status).toBe('ok')
    expect(sample.disk).toEqual({
      status: 'unavailable',
      path: HOME,
      totalBytes: null,
      usedBytes: null,
      availableBytes: null,
      usedPercent: null,
      reasonCode: 'statfs:EACCES',
    })
    expect(() => metricsPayloadSchema.parse({
      deviceId: 'dev_m5metrics',
      bootId: randomUUID(),
      seq: 1,
      sampledAt: sample.sampledAt,
      intervalMs: 5_000,
      cpu: sample.cpu,
      memory: sample.memory,
      disk: sample.disk,
    })).not.toThrow()
  })

  it('isolates a memory failure to the memory metric', async () => {
    const instance = sampler({
      cpu: fakeSources().cpu,
      sources: {
        memory: () => {
          throw new Error('no memory info')
        },
      },
    })
    const sample = await instance.sample()
    expect(sample.memory).toEqual({
      status: 'unavailable',
      totalBytes: null,
      usedBytes: null,
      usedPercent: null,
      semantics: 'total-minus-free-including-cache',
    })
    expect(sample.disk.status).toBe('ok')
  })
})

describe('NodeMetricsService', () => {
  it('does not send while inactive and attaches the admission revision', async () => {
    const transport = new FakeTransport()
    const service = serviceWith(transport)
    const payload = await service.sampleOnce()
    expect(transport.sent).toHaveLength(0)
    expect(service.pendingSamples).toBe(1)
    expect(payload.deviceId).toBe('dev_m5metrics')
    expect(payload.seq).toBe(1)

    transport.isActive = true
    await service.sampleOnce()
    expect(transport.sent).toHaveLength(1)
    expect(service.pendingSamples).toBe(0)
    const envelope = envelopeV2Schema.parse(transport.sent[0])
    expect(envelope.type).toBe('device.metrics')
    expect(envelope.admissionRevision).toBe(7)
    if (envelope.type !== 'device.metrics') throw new Error('unreachable')
    expect(envelope.payload.seq).toBe(2)
    expect(envelope.payload.bootId).toBe(transport.bootId)
    expect(envelope.payload.intervalMs).toBe(1_000)
  })

  it('keeps only the newest sample under backpressure', async () => {
    const transport = new FakeTransport()
    const service = serviceWith(transport)
    await service.sampleOnce()
    await service.sampleOnce()
    await service.sampleOnce()
    expect(service.pendingSamples).toBe(1)
    expect(service.pendingEnvelope?.type).toBe('device.metrics')
    if (service.pendingEnvelope?.type !== 'device.metrics') throw new Error('unreachable')
    expect(service.pendingEnvelope.payload.seq).toBe(3)

    transport.isActive = true
    await service.sampleOnce()
    expect(transport.sent).toHaveLength(1)
    const envelope = envelopeV2Schema.parse(transport.sent[0])
    if (envelope.type !== 'device.metrics') throw new Error('unreachable')
    expect(envelope.payload.seq).toBe(4)
    expect(service.pendingSamples).toBe(0)
  })

  it('starts with a bounded random phase and stops its timer', () => {
    const delays: number[] = []
    const cleared: MetricsTimerHandle[] = []
    const transport = new FakeTransport()
    const service = new NodeMetricsService({
      deviceId: 'dev_m5metrics',
      transport,
      home: HOME,
      intervalMs: 5_000,
      random: () => 0.5,
      sources: fakeSources(),
      setTimer: (_callback, delayMs) => {
        delays.push(delayMs)
        return {}
      },
      clearTimer: (handle) => {
        cleared.push(handle)
      },
    })
    service.start()
    expect(delays).toEqual([2_500])
    service.stop()
    expect(cleared).toHaveLength(1)
  })
})
