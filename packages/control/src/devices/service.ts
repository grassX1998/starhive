/**
 * `DeviceService` — device identity, capability aggregation and derived
 * liveness (docs/21 §1.1, §3).
 *
 * Persistence follows the transport gateway's `onDeviceSeen` stream:
 *   - `device.seen` upserts the row (capabilities merged, `lastSeenAt`
 *     refreshed) and emits one aggregated audit row per time window, plus an
 *     immediate row when the device is new or its capabilities changed;
 *   - `device.superseded` records the connection takeover as an audit row.
 *
 * `online` is never persisted: `list()` derives it from the transport registry
 * (live connection whose `lastSeenAt` is inside the offline threshold). Offline
 * transitions therefore need no push event in M1 (docs/21 §3).
 *
 * Transaction discipline: each event owns exactly one `store.withTx()`; callers
 * must not wrap these methods in their own transaction.
 *
 * @module @starhive/control/devices/service
 */
import { deviceDtoSchema, type DeviceDto, type DeviceId } from '@starhive/contracts'
import type { RepositoryHandle, Row, SqlValue, StoreService } from '../core/store/index.js'
import type { DeviceEvent, DeviceSeenEvent, DeviceSupersededEvent } from '../transport/index.js'
import { resolveDevicesConfig, type Config, type ResolvedDevicesConfig } from './config.js'
import {
  DEVICES_MIGRATIONS,
  DEVICES_REPOSITORY,
  DEVICES_STATEMENTS,
} from './repository.js'

/** Minimal liveness view the devices domain needs from the transport registry. */
export interface DeviceLiveConnection {
  readonly lastSeenAt: string
}

/**
 * The slice of `TransportGateway` this domain depends on.
 *
 * Declared structurally (rather than importing the class) so tests can supply a
 * fake and so the dependency stays at the documented devices←transport edge.
 */
export interface DeviceTransport {
  onDeviceSeen(listener: (event: DeviceEvent) => void): () => void
  getDevice(deviceId: string): DeviceLiveConnection | undefined
}

export interface DeviceServiceOptions extends Config {
  readonly store: StoreService
  readonly transport: DeviceTransport
  /** Milliseconds clock; injectable so audit windows and online state are deterministic. */
  readonly now?: () => number
}

type DevicesRepository = RepositoryHandle<typeof DEVICES_STATEMENTS>

function readString(value: SqlValue | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseCapabilities(raw: SqlValue | undefined): Record<string, unknown> {
  if (typeof raw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export class DeviceService {
  readonly store: StoreService
  readonly config: ResolvedDevicesConfig

  readonly #transport: DeviceTransport
  readonly #repo: DevicesRepository
  readonly #now: () => number
  /** Last aggregated `device.seen` audit per device (monotonic milliseconds). */
  readonly #lastAuditAt = new Map<DeviceId, number>()
  #unsubscribe: (() => void) | undefined

  constructor(options: DeviceServiceOptions) {
    this.store = options.store
    this.config = resolveDevicesConfig(options)
    this.#transport = options.transport
    this.#now = options.now ?? Date.now
    this.#repo = options.store.registerRepository(DEVICES_REPOSITORY, {
      migrations: DEVICES_MIGRATIONS,
      statements: DEVICES_STATEMENTS,
    })
    this.registerSelf()
  }

  /** Subscribe to transport sightings (idempotent). */
  start(): void {
    if (this.#unsubscribe !== undefined) return
    this.#unsubscribe = this.#transport.onDeviceSeen((event) => this.#handleEvent(event))
  }

  /** Unsubscribe from transport sightings; persisted rows are untouched. */
  stop(): void {
    this.#unsubscribe?.()
    this.#unsubscribe = undefined
  }

  /**
   * Idempotently upsert the control host's own device row.
   *
   * Runs at construction (plugin `apply`) and may be called again; restarting
   * the process updates capabilities without duplicating the row.
   */
  registerSelf(): void {
    const id = this.config.selfDeviceId
    if (id === undefined) return

    const nowMs = this.#now()
    const at = new Date(nowMs).toISOString()
    this.store.withTx(() => {
      const existing = this.#repo.get('get_device', id)
      const capabilities = {
        ...parseCapabilities(existing?.capabilities_json),
        ...this.config.capabilities,
      }
      this.#repo.run(
        'upsert_self',
        id,
        this.config.selfName,
        JSON.stringify(capabilities),
        readString(existing?.created_at) ?? at,
        at,
      )
      if (existing === undefined) {
        this.store.audit(`device:${id}`, 'device.self.register', `device:${id}`, {
          name: this.config.selfName,
          capabilities,
        })
      }
    })
  }

  /** All known devices, with `online` derived at read time. */
  list(): DeviceDto[] {
    const nowMs = this.#now()
    return this.#repo.all('list_devices').map((row) => {
      const id = readString(row.id) ?? ''
      return this.#toDto(row, this.#isOnline(id, nowMs))
    })
  }

  /** One device DTO, or `undefined` when the id was never seen. */
  get(deviceId: string): DeviceDto | undefined {
    const row = this.#repo.get('get_device', deviceId)
    if (row === undefined) return undefined
    return this.#toDto(row, this.#isOnline(deviceId, this.#now()))
  }

  // -------------------------------------------------------------------------
  // transport events
  // -------------------------------------------------------------------------

  #handleEvent(event: DeviceEvent): void {
    if (event.type === 'device.superseded') {
      this.#recordSuperseded(event)
      return
    }
    this.#recordSeen(event)
  }

  #recordSeen(event: DeviceSeenEvent): void {
    const nowMs = this.#now()
    const at = new Date(nowMs).toISOString()
    let audited = false

    this.store.withTx(() => {
      const existing = this.#repo.get('get_device', event.deviceId)
      const previous = parseCapabilities(existing?.capabilities_json)
      const capabilities = { ...previous, ...event.capabilities }
      const firstSighting = existing === undefined
      const capabilitiesChanged = JSON.stringify(previous) !== JSON.stringify(capabilities)

      this.#repo.run(
        'upsert_seen',
        event.deviceId,
        readString(existing?.name) ?? event.deviceId,
        JSON.stringify(capabilities),
        event.lastSeenAt,
        readString(existing?.created_at) ?? at,
        at,
      )

      const lastAudit = this.#lastAuditAt.get(event.deviceId)
      const windowElapsed =
        lastAudit === undefined || nowMs - lastAudit >= this.config.auditIntervalMs
      if (firstSighting || capabilitiesChanged || windowElapsed) {
        this.store.audit(`device:${event.deviceId}`, 'device.seen', `device:${event.deviceId}`, {
          connectionId: event.connectionId,
          lastSeenAt: event.lastSeenAt,
          firstSighting,
          capabilitiesChanged,
        })
        audited = true
      }
    })

    if (audited) this.#lastAuditAt.set(event.deviceId, nowMs)
  }

  #recordSuperseded(event: DeviceSupersededEvent): void {
    this.store.withTx(() => {
      this.store.audit(
        `device:${event.deviceId}`,
        'device.superseded',
        `device:${event.deviceId}`,
        {
          connectionId: event.connectionId,
          previousConnectionId: event.previousConnectionId,
          lastSeenAt: event.lastSeenAt,
        },
      )
    })
  }

  // -------------------------------------------------------------------------
  // derived liveness
  // -------------------------------------------------------------------------

  /**
   * Online = the transport registry still holds a connection for the device
   * *and* that connection has been seen inside the offline threshold
   * (default 3 × heartbeat interval).
   */
  #isOnline(deviceId: string, nowMs: number): boolean {
    const connection = this.#transport.getDevice(deviceId)
    if (connection === undefined) return false
    const seenMs = Date.parse(connection.lastSeenAt)
    if (!Number.isFinite(seenMs)) return false
    return nowMs - seenMs <= this.config.offlineThresholdMs
  }

  #toDto(row: Row, online: boolean): DeviceDto {
    const lastSeenAt = readString(row.last_seen_at)
    return deviceDtoSchema.parse({
      id: readString(row.id),
      name: readString(row.name),
      capabilities: parseCapabilities(row.capabilities_json),
      ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
      online,
    })
  }
}
