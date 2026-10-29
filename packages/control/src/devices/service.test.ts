import { describe, expect, it } from 'vitest'
import { deviceDtoSchema, newDeviceId, type DeviceId } from '@starhive/contracts'
import { rawRows, useTempStores } from '../core/store/test-helpers.js'
import type { DeviceEvent, DeviceSeenEvent, DeviceSupersededEvent } from '../transport/index.js'
import { DeviceService, type DeviceLiveConnection, type DeviceServiceOptions, type DeviceTransport } from './service.js'

const { tempHome, openStore } = useTempStores()

const SELF_ID = newDeviceId()
const NODE_ID = newDeviceId()
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z')

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** In-memory stand-in for the transport registry + sighting stream. */
class FakeTransport implements DeviceTransport {
  readonly connections = new Map<string, DeviceLiveConnection>()
  readonly #listeners = new Set<(event: DeviceEvent) => void>()

  onDeviceSeen(listener: (event: DeviceEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getDevice(deviceId: string): DeviceLiveConnection | undefined {
    return this.connections.get(deviceId)
  }

  connect(deviceId: string, lastSeenAt: string): void {
    this.connections.set(deviceId, { lastSeenAt })
  }

  disconnect(deviceId: string): void {
    this.connections.delete(deviceId)
  }

  emit(event: DeviceEvent): void {
    for (const listener of [...this.#listeners]) listener(event)
  }
}

function seenEvent(
  lastSeenAt: string,
  capabilities: Record<string, unknown> = {},
  connectionId = 1,
  deviceId: DeviceId = NODE_ID,
): DeviceSeenEvent {
  return { type: 'device.seen', deviceId, capabilities, lastSeenAt, connectionId }
}

function supersededEvent(
  lastSeenAt: string,
  connectionId = 2,
  previousConnectionId = 1,
  deviceId: DeviceId = NODE_ID,
): DeviceSupersededEvent {
  return { type: 'device.superseded', deviceId, connectionId, previousConnectionId, lastSeenAt }
}

function makeService(
  options: Pick<DeviceServiceOptions, 'store' | 'transport'> & Partial<DeviceServiceOptions>,
): DeviceService {
  return new DeviceService({
    ...options,
    now: options.now ?? (() => BASE_MS),
  })
}

describe('devices self-registration', () => {
  it('upserts the self device once across restarts and merges capabilities', () => {
    const home = tempHome()

    const first = openStore({ home })
    const firstService = makeService({
      store: first,
      transport: new FakeTransport(),
      selfDeviceId: SELF_ID,
      selfName: 'control',
      capabilities: { os: 'linux' },
      heartbeatIntervalMs: 30_000,
    })
    const initial = firstService.list()
    expect(initial).toHaveLength(1)
    expect(initial[0]).toMatchObject({
      id: SELF_ID,
      name: 'control',
      capabilities: { os: 'linux' },
      online: false,
    })
    expect(initial[0]?.lastSeenAt).toBeUndefined()
    first.close()

    const second = openStore({ home })
    const secondService = makeService({
      store: second,
      transport: new FakeTransport(),
      selfDeviceId: SELF_ID,
      selfName: 'control-host',
      capabilities: { arch: 'x64' },
      heartbeatIntervalMs: 30_000,
    })
    const after = secondService.list()
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({
      id: SELF_ID,
      name: 'control-host',
      capabilities: { os: 'linux', arch: 'x64' },
      online: false,
    })
    expect(
      rawRows(second.dbPath, "SELECT id FROM audit_log WHERE action = 'device.self.register'"),
    ).toHaveLength(1)
  })

  it('skips self-registration when no selfDeviceId is configured', () => {
    const store = openStore({ home: tempHome() })
    const service = makeService({ store, transport: new FakeTransport() })
    expect(service.list()).toEqual([])
  })

  it('rejects a selfDeviceId without the dev_ prefix', () => {
    const store = openStore({ home: tempHome() })
    expect(() =>
      makeService({ store, transport: new FakeTransport(), selfDeviceId: 'node-1' }),
    ).toThrow(/dev_\*/)
  })
})

describe('devices transport sightings', () => {
  it('persists seen events, merges capabilities and aggregates audits by window', () => {
    const store = openStore({ home: tempHome() })
    const transport = new FakeTransport()
    let nowMs = BASE_MS
    const service = makeService({
      store,
      transport,
      now: () => nowMs,
      auditIntervalMs: 60_000,
    })
    service.start()

    transport.emit(seenEvent(iso(nowMs), { os: 'linux' }, 7))
    const first = service.get(NODE_ID)
    expect(first).toMatchObject({
      id: NODE_ID,
      name: NODE_ID,
      capabilities: { os: 'linux' },
      lastSeenAt: iso(nowMs),
      online: false,
    })

    // A heartbeat inside the audit window refreshes lastSeenAt but is not audited.
    nowMs += 10_000
    transport.emit(seenEvent(iso(nowMs), { os: 'linux' }, 7))
    expect(service.get(NODE_ID)?.lastSeenAt).toBe(iso(nowMs))

    // A capability change is a state change: audited immediately.
    nowMs += 10_000
    transport.emit(seenEvent(iso(nowMs), { arch: 'x64' }, 7))
    expect(service.get(NODE_ID)?.capabilities).toEqual({ os: 'linux', arch: 'x64' })

    // Next heartbeat after the window closes is audited again.
    nowMs += 60_000
    transport.emit(seenEvent(iso(nowMs), { arch: 'x64' }, 7))

    // A newer connection taking over is always worth an audit row.
    transport.emit(supersededEvent(iso(nowMs), 8, 7))

    const seenAudits = rawRows(
      store.dbPath,
      "SELECT detail FROM audit_log WHERE action = 'device.seen' ORDER BY id",
    )
    expect(seenAudits).toHaveLength(3)
    expect(JSON.parse(String(seenAudits[0]?.detail))).toMatchObject({
      connectionId: 7,
      firstSighting: true,
      capabilitiesChanged: true,
    })
    expect(JSON.parse(String(seenAudits[1]?.detail))).toMatchObject({
      firstSighting: false,
      capabilitiesChanged: true,
    })
    expect(JSON.parse(String(seenAudits[2]?.detail))).toMatchObject({
      firstSighting: false,
      capabilitiesChanged: false,
    })

    const superseded = rawRows(
      store.dbPath,
      "SELECT detail FROM audit_log WHERE action = 'device.superseded'",
    )
    expect(superseded).toHaveLength(1)
    expect(JSON.parse(String(superseded[0]?.detail))).toEqual({
      connectionId: 8,
      previousConnectionId: 7,
      lastSeenAt: iso(nowMs),
    })

    const row = rawRows(store.dbPath, 'SELECT * FROM devices WHERE id = ?', NODE_ID)[0]
    expect(row?.capabilities_json).toBe('{"os":"linux","arch":"x64"}')
    expect(row?.last_seen_at).toBe(iso(nowMs))
  })

  it('stops persisting sightings after stop()', () => {
    const store = openStore({ home: tempHome() })
    const transport = new FakeTransport()
    let nowMs = BASE_MS
    const service = makeService({
      store,
      transport,
      now: () => nowMs,
      auditIntervalMs: 60_000,
    })
    service.start()
    transport.emit(seenEvent(iso(nowMs)))
    service.stop()

    nowMs += 1_000
    transport.emit(seenEvent(iso(nowMs)))
    expect(service.get(NODE_ID)?.lastSeenAt).toBe(iso(BASE_MS))
    expect(
      rawRows(store.dbPath, "SELECT id FROM audit_log WHERE action = 'device.seen'"),
    ).toHaveLength(1)
  })
})

describe('devices online derivation', () => {
  it('derives online from the live connection and its lastSeenAt window', () => {
    const store = openStore({ home: tempHome() })
    const transport = new FakeTransport()
    let nowMs = BASE_MS
    const service = makeService({
      store,
      transport,
      now: () => nowMs,
      offlineThresholdMs: 90_000,
    })
    service.start()

    // Persisted but no live connection → offline.
    transport.emit(seenEvent(iso(nowMs)))
    expect(service.get(NODE_ID)?.online).toBe(false)

    // Live connection seen right now → online.
    transport.connect(NODE_ID, iso(nowMs))
    expect(service.get(NODE_ID)?.online).toBe(true)

    // Exactly at the threshold is still online; one tick past is offline.
    nowMs = BASE_MS + 90_000
    expect(service.get(NODE_ID)?.online).toBe(true)
    nowMs = BASE_MS + 90_001
    expect(service.get(NODE_ID)?.online).toBe(false)

    // A fresh heartbeat from the same connection brings it back online.
    transport.connect(NODE_ID, iso(nowMs - 1_000))
    expect(service.get(NODE_ID)?.online).toBe(true)

    // Losing the connection is immediate, even with a fresh lastSeenAt.
    transport.disconnect(NODE_ID)
    expect(service.get(NODE_ID)?.online).toBe(false)
  })

  it('defaults the offline threshold to 3 × the heartbeat interval', () => {
    const store = openStore({ home: tempHome() })
    const transport = new FakeTransport()
    let nowMs = BASE_MS
    const service = makeService({
      store,
      transport,
      now: () => nowMs,
      heartbeatIntervalMs: 10_000,
    })
    service.start()
    transport.emit(seenEvent(iso(nowMs)))
    transport.connect(NODE_ID, iso(nowMs))

    nowMs = BASE_MS + 30_000
    expect(service.get(NODE_ID)?.online).toBe(true)
    nowMs = BASE_MS + 30_001
    expect(service.get(NODE_ID)?.online).toBe(false)
  })
})

describe('devices list DTO', () => {
  it('returns strict DeviceDto rows with a required online flag', () => {
    const store = openStore({ home: tempHome() })
    const transport = new FakeTransport()
    const nowMs = BASE_MS
    const service = makeService({
      store,
      transport,
      now: () => nowMs,
      selfDeviceId: SELF_ID,
      selfName: 'control',
      capabilities: { os: 'linux' },
    })
    service.start()
    transport.emit(seenEvent(iso(nowMs), { arch: 'x64' }))

    const dtos = service.list()
    expect(dtos).toHaveLength(2)
    for (const dto of dtos) {
      expect(typeof dto.online).toBe('boolean')
      expect(() => deviceDtoSchema.strict().parse(dto)).not.toThrow()
    }

    const self = dtos.find((dto) => dto.id === SELF_ID)
    const node = dtos.find((dto) => dto.id === NODE_ID)
    expect(self).toBeDefined()
    expect(node).toBeDefined()
    expect(Object.keys(self ?? {}).sort()).toEqual(['capabilities', 'id', 'name', 'online'])
    expect(Object.keys(node ?? {}).sort()).toEqual([
      'capabilities',
      'id',
      'lastSeenAt',
      'name',
      'online',
    ])
  })
})
