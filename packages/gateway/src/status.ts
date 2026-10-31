/**
 * Local admin status surface (gateway-plan §4).
 *
 * There is deliberately no public admin HTTP listener. Status is exposed only
 * over a Unix domain socket with mode 0600 (parent directory 0700), read-only:
 * `GET /status` returns route/connection counters, version and limits. No
 * endpoint accepts commands, config or traffic.
 *
 * @module @starhive/gateway/status
 */

import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { GatewayLimits, GatewayService } from '@starhive/contracts'
import { InstallLayoutError } from './errors.js'
import { noopLogger, type RelayLogger } from './logger.js'
import type { RelayCounters, RelayListenerStatus, GatewayRelay } from './relay.js'

export const GATEWAY_STATUS_SCHEMA_VERSION = 1

export interface GatewayStatusListener {
  routeId: string
  service: GatewayService
  bind: string
  port: number
  target: { host: string; port: number }
  counters: RelayCounters
  errorCounts: Record<string, number>
}

export interface GatewayStatusReport {
  schemaVersion: number
  gatewayId: string
  gatewayVersion: string
  pid: number
  startedAt: string
  uptimeMs: number
  listeners: GatewayStatusListener[]
  totals: RelayCounters
  limits: GatewayLimits
  bufferedBytes: number
}

export interface GatewayStatusServerOptions {
  socketPath: string
  relay: GatewayRelay
  gatewayId: string
  gatewayVersion?: string
  logger?: RelayLogger
  now?: () => number
}

export class GatewayStatusServer {
  #server: HttpServer
  #options: GatewayStatusServerOptions
  #logger: RelayLogger
  #now: () => number
  #startedAt: number
  #running = false

  constructor(options: GatewayStatusServerOptions) {
    this.#options = options
    this.#logger = options.logger ?? noopLogger
    this.#now = options.now ?? Date.now
    this.#startedAt = this.#now()
    this.#server = createServer((request, response) => this.#handle(request, response))
  }

  get socketPath(): string {
    return this.#options.socketPath
  }

  async start(): Promise<void> {
    if (this.#running) return
    const socketPath = this.#options.socketPath
    await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 })

    try {
      const existing = await lstat(socketPath)
      if (!existing.isSocket()) {
        throw new InstallLayoutError(
          'STATUS_PATH_IN_USE',
          `status socket path exists and is not a socket: ${socketPath}`,
        )
      }
      await unlink(socketPath)
    } catch (error) {
      if (error instanceof InstallLayoutError) throw error
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.#server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        this.#server.removeListener('error', onError)
        resolve()
      }
      this.#server.once('error', onError)
      this.#server.once('listening', onListening)
      this.#server.listen(socketPath)
    })
    await chmod(socketPath, 0o600)
    this.#running = true
    this.#logger({
      event: 'status-start',
      gatewayId: this.#options.gatewayId,
      message: socketPath,
    })
  }

  report(): GatewayStatusReport {
    const snapshot = this.#options.relay.snapshot()
    const listeners: GatewayStatusListener[] = snapshot.listeners.map(
      (listener: RelayListenerStatus) => ({
        routeId: listener.routeId,
        service: listener.service,
        bind: listener.bind,
        port: listener.port,
        target: { ...listener.target },
        counters: { ...listener.counters },
        errorCounts: { ...listener.errorCounts },
      }),
    )
    return {
      schemaVersion: GATEWAY_STATUS_SCHEMA_VERSION,
      gatewayId: this.#options.gatewayId,
      gatewayVersion: this.#options.gatewayVersion ?? '0.0.0',
      pid: process.pid,
      startedAt: new Date(this.#startedAt).toISOString(),
      uptimeMs: Math.max(0, this.#now() - this.#startedAt),
      listeners,
      totals: { ...snapshot.totals },
      limits: { ...this.#options.relay.config.limits },
      bufferedBytes: snapshot.bufferedBytes,
    }
  }

  async stop(): Promise<void> {
    if (!this.#running) return
    this.#running = false
    const socketPath = this.#options.socketPath
    const closed = new Promise<void>((resolve) => {
      this.#server.close(() => resolve())
    })
    // Do not let an idle keep-alive client hold shutdown open.
    this.#server.closeAllConnections()
    await closed
    try {
      const existing = await lstat(socketPath)
      if (existing.isSocket()) await unlink(socketPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.#logger({
      event: 'status-stop',
      gatewayId: this.#options.gatewayId,
      message: socketPath,
    })
  }

  #handle(request: IncomingMessage, response: ServerResponse): void {
    if (request.method !== 'GET' || request.url !== '/status') {
      response.statusCode = request.url === '/status' ? 405 : 404
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ error: 'not_found' }))
      return
    }
    response.statusCode = 200
    response.setHeader('content-type', 'application/json')
    response.setHeader('cache-control', 'no-store')
    response.end(`${JSON.stringify(this.report())}\n`)
  }
}
