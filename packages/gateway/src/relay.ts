/**
 * `GatewayRelay` — transparent TCP byte relay (gateway-plan §1, §4).
 *
 * Each configured listener maps one fixed `(bind, port, routeId, service)` to
 * one fixed backend `(host, port)`. The relay never parses application bytes:
 * TLS handshakes, tokens and business payloads pass through untouched. The
 * client cannot name a target; there is no SOCKS/CONNECT or default route.
 *
 * Resource control:
 *   - `maxConnections` is enforced across every listener;
 *   - per-connection and total stream buffers are bounded by pausing the
 *     source sockets (`perConnectionBufferBytes` / `totalBufferBytes`);
 *   - idle timeouts are per service: bootstrap is short, mTLS is long enough
 *     to tolerate normal heartbeats (see `DEFAULT_IDLE_TIMEOUT_MS`).
 *
 * Logs carry route/connection ids, byte counts and stable error codes only.
 * Buffers hold raw bytes in memory by necessity; they are never serialised.
 *
 * @module @starhive/gateway/relay
 */

import { connect, createServer, type Server, type Socket } from 'node:net'
import {
  GATEWAY_SERVICES,
  gatewayConfigSchema,
  type GatewayConfig,
  type GatewayListener,
  type GatewayService,
} from '@starhive/contracts'
import { RelayStartError, type RelayErrorCode } from './errors.js'
import { noopLogger, type RelayLogger } from './logger.js'

/**
 * Default idle timeouts. `bootstrap` is a short HTTPS exchange; `mtls` carries
 * long-lived broker/supervisor connections with heartbeats, so it must be much
 * longer than any heartbeat interval (the v2 envelope heartbeat is well under
 * 60s; 300s leaves ample margin).
 */
export const DEFAULT_IDLE_TIMEOUT_MS: Readonly<Record<GatewayService, number>> = {
  bootstrap: 30_000,
  mtls: 300_000,
}

export interface RelayCounters {
  accepted: number
  active: number
  closed: number
  errors: number
  bytesIn: number
  bytesOut: number
}

export interface RelayListenerStatus {
  routeId: string
  service: GatewayService
  bind: string
  port: number
  target: { host: string; port: number }
  counters: RelayCounters
  errorCounts: Record<string, number>
}

export interface RelaySnapshot {
  started: boolean
  gatewayId: string
  listeners: RelayListenerStatus[]
  totals: RelayCounters
  bufferedBytes: number
}

export interface GatewayRelayOptions {
  logger?: RelayLogger
  /** Test/deployment overrides; merged over `DEFAULT_IDLE_TIMEOUT_MS`. */
  idleTimeouts?: Partial<Record<GatewayService, number>>
}

interface ConnectionState {
  id: number
  listener: ListenerRecord
  client: Socket
  backend: Socket | null
  bytesIn: number
  bytesOut: number
  connected: boolean
  clientEnded: boolean
  backendEnded: boolean
  closedSides: number
  done: boolean
  pressureLogged: boolean
  idleTimer: NodeJS.Timeout | null
}

interface ListenerRecord {
  key: string
  config: GatewayListener
  server: Server
  counters: RelayCounters
  errorCounts: Map<string, number>
  connections: Set<ConnectionState>
}

const emptyCounters = (): RelayCounters => ({
  accepted: 0,
  active: 0,
  closed: 0,
  errors: 0,
  bytesIn: 0,
  bytesOut: 0,
})

const listenerKey = (listener: GatewayListener): string => `${listener.bind}:${listener.port}`

export class GatewayRelay {
  #config: GatewayConfig
  #logger: RelayLogger
  #idleTimeouts: Record<GatewayService, number>
  #listeners = new Map<string, ListenerRecord>()
  #connections = new Set<ConnectionState>()
  #connectionSeq = 0
  #started = false
  #stopped = false
  #rebalanceScheduled = false

  constructor(config: GatewayConfig, options: GatewayRelayOptions = {}) {
    this.#config = gatewayConfigSchema.parse(config)
    this.#logger = options.logger ?? noopLogger
    this.#idleTimeouts = { ...DEFAULT_IDLE_TIMEOUT_MS }
    for (const service of GATEWAY_SERVICES) {
      const override = options.idleTimeouts?.[service]
      if (override !== undefined) this.#idleTimeouts[service] = override
    }
  }

  get config(): GatewayConfig {
    return this.#config
  }

  get started(): boolean {
    return this.#started
  }

  /** Bind every listener; any bind failure closes what was started and throws. */
  async start(): Promise<void> {
    if (this.#started) return
    // Accept connections as soon as the first listener is up, even while a
    // later listener in the same config is still binding.
    this.#started = true
    this.#stopped = false
    try {
      await this.#bindAll(gatewayConfigSchema.parse(this.#config))
    } catch (error) {
      this.#started = false
      throw error
    }
  }

  /**
   * Validate and apply a new configuration without restarting the process.
   *
   * Same `(bind, port)` set: route/service/target changes apply to *new*
   * connections only, existing sockets keep streaming. A different bind set
   * closes all listeners and rebinds; if any new bind fails the previous
   * configuration is restored. There is no partial/fallback mode.
   */
  async applyConfig(nextConfig: GatewayConfig): Promise<void> {
    const next = gatewayConfigSchema.parse(nextConfig)
    if (!this.#started) {
      this.#config = next
      return
    }

    const old = this.#config
    const oldKeys = [...this.#listeners.keys()].sort()
    const nextKeys = next.listeners.map(listenerKey).sort()
    const sameKeys =
      oldKeys.length === nextKeys.length && oldKeys.every((key, index) => key === nextKeys[index])

    try {
      if (sameKeys) {
        const byKey = new Map(next.listeners.map((listener) => [listenerKey(listener), listener]))
        for (const [key, record] of this.#listeners) {
          const listener = byKey.get(key)
          if (listener) record.config = listener
        }
      } else {
        this.#closeListenerSockets()
        await this.#bindAll(next)
      }
      this.#config = next
      this.#logger({
        event: 'reload',
        gatewayId: next.gatewayId,
        listeners: next.listeners.length,
        activeConnections: this.#connections.size,
      })
    } catch (error) {
      if (!sameKeys) {
        this.#closeListenerSockets()
        try {
          await this.#bindAll(old)
        } catch (rollbackError) {
          const message = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          this.#logger({
            event: 'reload-rejected',
            gatewayId: old.gatewayId,
            message: `rollback failed after reload error: ${message}`,
          })
          throw rollbackError
        }
      }
      this.#logger({
        event: 'reload-rejected',
        gatewayId: old.gatewayId,
        message: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /** Stop accepting and destroy every active connection (no dangling sessions). */
  async stop(): Promise<void> {
    if (this.#stopped) return
    this.#stopped = true
    const records = [...this.#listeners.values()]
    this.#listeners.clear()
    const closed = records.map(
      (record) =>
        new Promise<void>((resolve) => {
          record.server.close(() => resolve())
        }),
    )
    for (const connection of [...this.#connections]) {
      this.#finish(connection, 'RELAY_STOPPED')
    }
    await Promise.all(closed)
    if (this.#started) {
      this.#logger({
        event: 'stop',
        gatewayId: this.#config.gatewayId,
        activeConnections: this.#connections.size,
      })
    }
    this.#started = false
  }

  snapshot(): RelaySnapshot {
    const totals = emptyCounters()
    const listeners: RelayListenerStatus[] = []
    for (const record of this.#listeners.values()) {
      listeners.push({
        routeId: record.config.routeId,
        service: record.config.service,
        bind: record.config.bind,
        port: record.config.port,
        target: { ...record.config.target },
        counters: { ...record.counters },
        errorCounts: Object.fromEntries(record.errorCounts),
      })
      totals.accepted += record.counters.accepted
      totals.active += record.counters.active
      totals.closed += record.counters.closed
      totals.errors += record.counters.errors
      totals.bytesIn += record.counters.bytesIn
      totals.bytesOut += record.counters.bytesOut
    }
    return {
      started: this.#started,
      gatewayId: this.#config.gatewayId,
      listeners,
      totals,
      bufferedBytes: this.#totalBuffered(),
    }
  }

  async #bindAll(config: GatewayConfig): Promise<void> {
    const started: ListenerRecord[] = []
    try {
      for (const listener of config.listeners) {
        const record = this.#createListener(listener)
        await this.#listen(record)
        started.push(record)
        this.#listeners.set(record.key, record)
        this.#logger({
          event: 'listener-start',
          gatewayId: config.gatewayId,
          routeId: listener.routeId,
          service: listener.service,
          message: `${listener.bind}:${listener.port} -> ${listener.target.host}:${listener.target.port}`,
        })
      }
    } catch (error) {
      for (const record of started) {
        record.server.close()
        this.#listeners.delete(record.key)
      }
      throw error
    }
  }

  #createListener(listener: GatewayListener): ListenerRecord {
    const record: ListenerRecord = {
      key: listenerKey(listener),
      config: listener,
      server: createServer({ allowHalfOpen: true }),
      counters: emptyCounters(),
      errorCounts: new Map(),
      connections: new Set(),
    }
    record.server.on('connection', (socket) => this.#accept(record, socket))
    return record
  }

  #listen(record: ListenerRecord): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        record.server.removeListener('listening', onListening)
        reject(new RelayStartError(record.config, error))
      }
      const onListening = (): void => {
        record.server.removeListener('error', onError)
        record.server.on('error', (error) => {
          this.#logger({
            event: 'listener-error',
            gatewayId: this.#config.gatewayId,
            routeId: record.config.routeId,
            service: record.config.service,
            message: error.message,
          })
        })
        resolve()
      }
      record.server.once('error', onError)
      record.server.once('listening', onListening)
      record.server.listen({ host: record.config.bind, port: record.config.port, exclusive: true })
    })
  }

  #closeListenerSockets(): void {
    for (const record of this.#listeners.values()) record.server.close()
    this.#listeners.clear()
  }

  #accept(record: ListenerRecord, client: Socket): void {
    if (!this.#started || this.#stopped) {
      client.destroy()
      return
    }
    if (this.#connections.size >= this.#config.limits.maxConnections) {
      this.#countError(record, 'LIMIT_MAX_CONNECTIONS')
      this.#logger({
        event: 'relay-error',
        gatewayId: this.#config.gatewayId,
        routeId: record.config.routeId,
        service: record.config.service,
        code: 'LIMIT_MAX_CONNECTIONS',
        activeConnections: this.#connections.size,
      })
      client.destroy()
      return
    }

    const state: ConnectionState = {
      id: ++this.#connectionSeq,
      listener: record,
      client,
      backend: null,
      bytesIn: 0,
      bytesOut: 0,
      connected: false,
      clientEnded: false,
      backendEnded: false,
      closedSides: 0,
      done: false,
      pressureLogged: false,
      idleTimer: null,
    }
    record.connections.add(state)
    this.#connections.add(state)
    record.counters.accepted += 1
    record.counters.active += 1
    this.#logger({
      event: 'connection-open',
      gatewayId: this.#config.gatewayId,
      routeId: record.config.routeId,
      service: record.config.service,
      connectionId: state.id,
    })

    client.setNoDelay(true)
    client.pause()
    this.#attachClient(state)
    this.#connectBackend(state)
    this.#touch(state)
  }

  #attachClient(state: ConnectionState): void {
    const { client, listener } = state
    client.on('data', (chunk: Buffer) => {
      if (state.done) return
      state.bytesIn += chunk.length
      listener.counters.bytesIn += chunk.length
      this.#touch(state)
      if (!state.connected || !state.backend) return
      const writable = state.backend.write(chunk)
      if (!writable) state.client.pause()
      this.#applyPressure(state)
    })
    client.on('end', () => {
      state.clientEnded = true
      if (state.backend && !state.backend.destroyed) state.backend.end()
      else this.#finish(state)
    })
    client.on('error', (error) => {
      if (state.done) return
      this.#logger({
        event: 'relay-error',
        gatewayId: this.#config.gatewayId,
        routeId: listener.config.routeId,
        service: listener.config.service,
        connectionId: state.id,
        code: 'PEER_RESET',
        message: error.message,
      })
      this.#finish(state, 'PEER_RESET')
    })
    client.on('close', () => this.#onClose(state, 'client'))
    client.on('drain', () => this.#scheduleRebalance())
  }

  #connectBackend(state: ConnectionState): void {
    const target = state.listener.config.target
    const backend = connect({ host: target.host, port: target.port, allowHalfOpen: true })
    state.backend = backend
    backend.setNoDelay(true)

    backend.once('connect', () => {
      if (state.done) {
        backend.destroy()
        return
      }
      state.connected = true
      this.#touch(state)
      if (!state.clientEnded) state.client.resume()
    })
    backend.on('data', (chunk: Buffer) => {
      if (state.done) return
      state.bytesOut += chunk.length
      state.listener.counters.bytesOut += chunk.length
      this.#touch(state)
      const writable = state.client.write(chunk)
      if (!writable) state.backend?.pause()
      this.#applyPressure(state)
    })
    backend.on('end', () => {
      state.backendEnded = true
      if (!state.client.destroyed) state.client.end()
    })
    backend.on('error', (error) => {
      if (state.done) return
      const code: RelayErrorCode = state.connected ? 'BACKEND_ERROR' : 'BACKEND_UNREACHABLE'
      this.#logger({
        event: 'relay-error',
        gatewayId: this.#config.gatewayId,
        routeId: state.listener.config.routeId,
        service: state.listener.config.service,
        connectionId: state.id,
        code,
        message: error.message,
      })
      this.#finish(state, code)
    })
    backend.on('close', () => this.#onClose(state, 'backend'))
    backend.on('drain', () => this.#scheduleRebalance())
  }

  #onClose(state: ConnectionState, side: 'client' | 'backend'): void {
    if (state.done) return
    state.closedSides += 1
    if (side === 'client' && !state.clientEnded) {
      this.#finish(state, 'PEER_RESET')
      return
    }
    if (side === 'backend' && !state.backendEnded) {
      this.#finish(state, state.connected ? 'BACKEND_ERROR' : 'BACKEND_UNREACHABLE')
      return
    }
    if (state.closedSides >= 2) this.#finish(state)
  }

  #finish(state: ConnectionState, code?: RelayErrorCode): void {
    if (state.done) return
    state.done = true
    if (state.idleTimer) {
      clearTimeout(state.idleTimer)
      state.idleTimer = null
    }
    if (!state.client.destroyed) state.client.destroy()
    if (state.backend && !state.backend.destroyed) state.backend.destroy()

    state.listener.connections.delete(state)
    this.#connections.delete(state)
    state.listener.counters.active = Math.max(0, state.listener.counters.active - 1)
    state.listener.counters.closed += 1
    if (code) this.#countError(state.listener, code)

    this.#logger({
      event: 'connection-close',
      gatewayId: this.#config.gatewayId,
      routeId: state.listener.config.routeId,
      service: state.listener.config.service,
      connectionId: state.id,
      bytesIn: state.bytesIn,
      bytesOut: state.bytesOut,
      ...(code ? { code } : {}),
    })
    this.#scheduleRebalance()
  }

  #countError(record: ListenerRecord, code: RelayErrorCode): void {
    record.counters.errors += 1
    record.errorCounts.set(code, (record.errorCounts.get(code) ?? 0) + 1)
  }

  #touch(state: ConnectionState): void {
    if (state.done) return
    if (state.idleTimer) {
      state.idleTimer.refresh()
      return
    }
    const timeout = this.#idleTimeouts[state.listener.config.service]
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null
      if (!state.done) this.#finish(state, 'IDLE_TIMEOUT')
    }, timeout)
    state.idleTimer.unref()
  }

  #connectionBuffered(state: ConnectionState): number {
    return state.client.writableLength + (state.backend?.writableLength ?? 0)
  }

  #totalBuffered(): number {
    let total = 0
    for (const state of this.#connections) total += this.#connectionBuffered(state)
    return total
  }

  #applyPressure(state: ConnectionState): void {
    const limits = this.#config.limits
    const over = this.#connectionBuffered(state) >= limits.perConnectionBufferBytes ||
      this.#totalBuffered() >= limits.totalBufferBytes
    if (!over) {
      state.pressureLogged = false
      return
    }
    state.client.pause()
    state.backend?.pause()
    if (!state.pressureLogged) {
      state.pressureLogged = true
      this.#logger({
        event: 'relay-error',
        gatewayId: this.#config.gatewayId,
        routeId: state.listener.config.routeId,
        service: state.listener.config.service,
        connectionId: state.id,
        code: 'LIMIT_BUFFER',
        bytesIn: state.bytesIn,
        bytesOut: state.bytesOut,
      })
    }
  }

  #scheduleRebalance(): void {
    if (this.#rebalanceScheduled) return
    this.#rebalanceScheduled = true
    setImmediate(() => {
      this.#rebalanceScheduled = false
      this.#rebalance()
    })
  }

  #rebalance(): void {
    if (this.#connections.size === 0) return
    const limits = this.#config.limits
    const total = this.#totalBuffered()
    for (const state of this.#connections) {
      if (state.done) continue
      const over = this.#connectionBuffered(state) >= limits.perConnectionBufferBytes ||
        total >= limits.totalBufferBytes
      if (over) {
        state.client.pause()
        state.backend?.pause()
        continue
      }
      if (state.connected && !state.clientEnded) state.client.resume()
      state.backend?.resume()
    }
  }
}
