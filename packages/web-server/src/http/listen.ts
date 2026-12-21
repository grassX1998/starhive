import {
  createServer as createNodeHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'

import type { WebLogger, WebTlsMaterial } from '../types.js'

export interface MultiHostListenResult {
  port: number
  bound: string[]
  pending: string[]
}

export interface MultiHostReconcileResult {
  port: number
  bound: string[]
  pending: string[]
  added: string[]
  removed: string[]
}

export interface MultiHostListenerOptions {
  tls?: WebTlsMaterial
  logger: WebLogger
  retryBaseMs?: number
  onRequest: (req: IncomingMessage, res: ServerResponse) => void
  onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
}

function isAddressUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EADDRNOTAVAIL' || code === 'ENETUNREACH'
}

function formatAddress(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

/**
 * 多地址 HTTP/HTTPS 监听器：
 * - 支持多监听地址（如 loopback + Tailnet IP）共用同一端口；
 * - 遇到 Tailnet 网卡尚未就绪（EADDRNOTAVAIL）时后台指数退避重试，不阻断服务启动；
 * - 支持运行期 TLS 证书热重载（`setSecureContext`）。
 */
export class MultiHostListener {
  private readonly servers = new Map<string, HttpServer>()
  private readonly retryTimers = new Map<string, NodeJS.Timeout>()
  private readonly retryAttempts = new Map<string, number>()
  private readonly retryBaseMs: number
  private currentTls: WebTlsMaterial | undefined
  private boundPort = 0
  private closing = false

  constructor(private readonly options: MultiHostListenerOptions) {
    this.currentTls = options.tls
    this.retryBaseMs = options.retryBaseMs ?? 1_000
  }

  get tls(): WebTlsMaterial | undefined {
    return this.currentTls
  }

  async listen(hosts: readonly string[], port: number): Promise<MultiHostListenResult> {
    const unique = [...new Set(hosts.map(h => h.trim()).filter(h => h.length > 0))]
    if (unique.length === 0) throw new Error('at least one listen host is required')

    const bound: string[] = []
    const pending: string[] = []
    let actualPort = port
    let firstError: unknown

    if (port === 0) {
      for (const host of unique) {
        try {
          actualPort = await this.listenOn(host, 0)
          bound.push(host)
          break
        } catch (error) {
          firstError ??= error
        }
      }
      if (bound.length === 0) {
        throw firstError instanceof Error ? firstError : new Error(String(firstError))
      }
    }

    for (const host of unique) {
      if (bound.includes(host)) continue
      try {
        await this.listenOn(host, actualPort)
        bound.push(host)
      } catch (error) {
        firstError ??= error
        if (isAddressUnavailable(error)) {
          pending.push(host)
          this.options.logger.warn(
            `mesh web address ${formatAddress(host, actualPort)} is unavailable; will retry in background`,
          )
        } else {
          this.options.logger.warn(
            `mesh web failed to bind ${formatAddress(host, actualPort)}: ${String(error)}`,
          )
        }
      }
    }

    if (bound.length === 0) {
      throw firstError instanceof Error ? firstError : new Error(String(firstError))
    }
    this.boundPort = actualPort
    for (const host of pending) this.scheduleRetry(host, actualPort)
    return { port: actualPort, bound, pending }
  }

  /**
   * 运行中动态对账监听地址集合：
   * - 新增尚未监听的 host（遇到 EADDRNOTAVAIL 时转入后台指数退避重试）；
   * - 优雅摘除不再需要的旧 host（仅 `server.close()` 停止接收新连接，不断开已有活连接，且至少保留 1 个活跃监听）。
   */
  async reconcileHosts(hosts: readonly string[]): Promise<MultiHostReconcileResult> {
    if (this.closing || this.boundPort === 0) {
      return {
        port: this.boundPort,
        bound: [...this.servers.keys()],
        pending: [...this.retryTimers.keys()],
        added: [],
        removed: [],
      }
    }
    const unique = [...new Set(hosts.map(h => h.trim()).filter(h => h.length > 0))]
    if (unique.length === 0) {
      return {
        port: this.boundPort,
        bound: [...this.servers.keys()],
        pending: [...this.retryTimers.keys()],
        added: [],
        removed: [],
      }
    }
    const desired = new Set(unique)
    for (const [host, timer] of [...this.retryTimers]) {
      if (!desired.has(host)) {
        clearTimeout(timer)
        this.retryTimers.delete(host)
        this.retryAttempts.delete(host)
      }
    }

    const added: string[] = []
    for (const host of unique) {
      if (this.servers.has(host)) continue
      const existingTimer = this.retryTimers.get(host)
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer)
        this.retryTimers.delete(host)
      }
      try {
        await this.listenOn(host, this.boundPort)
        this.retryAttempts.delete(host)
        added.push(host)
        this.options.logger.info(
          `mesh web bound additional address ${formatAddress(host, this.boundPort)}`,
        )
      } catch (error) {
        if (isAddressUnavailable(error)) {
          this.options.logger.warn(
            `mesh web address ${formatAddress(host, this.boundPort)} is unavailable; will retry in background`,
          )
          this.scheduleRetry(host, this.boundPort)
        } else {
          this.options.logger.warn(
            `mesh web failed to bind additional address ${formatAddress(host, this.boundPort)}: ${String(error)}`,
          )
        }
      }
    }

    const removed: string[] = []
    for (const [host, server] of [...this.servers]) {
      if (desired.has(host)) continue
      if (this.servers.size <= 1) break
      this.servers.delete(host)
      removed.push(host)
      try {
        server.close()
      } catch {
        // ignore
      }
      this.options.logger.info(
        `mesh web stopped listening on stale address ${formatAddress(host, this.boundPort)}`,
      )
    }

    return {
      port: this.boundPort,
      bound: [...this.servers.keys()],
      pending: [...this.retryTimers.keys()],
      added,
      removed,
    }
  }

  reloadTls(material: WebTlsMaterial): void {
    this.currentTls = material
    for (const server of this.servers.values()) {
      ;(server as HttpsServer).setSecureContext?.({
        key: material.keyPem,
        cert: material.certPem,
        minVersion: 'TLSv1.2',
      })
    }
  }

  async close(): Promise<void> {
    this.closing = true
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    this.retryAttempts.clear()
    const all = [...this.servers.values()]
    this.servers.clear()
    this.boundPort = 0
    await Promise.all(
      all.map(
        server =>
          new Promise<void>(resolveClose => {
            server.close(() => resolveClose())
            server.closeAllConnections()
          }),
      ),
    )
  }

  private listenOn(host: string, port: number): Promise<number> {
    return new Promise<number>((resolveListen, rejectListen) => {
      const server: HttpServer =
        this.currentTls !== undefined
          ? createHttpsServer(
              {
                key: this.currentTls.keyPem,
                cert: this.currentTls.certPem,
                minVersion: 'TLSv1.2',
                honorCipherOrder: true,
              },
              this.options.onRequest,
            )
          : createNodeHttpServer(this.options.onRequest)
      server.keepAliveTimeout = 65_000
      server.headersTimeout = 66_000
      server.on('upgrade', this.options.onUpgrade)

      const onError = (err: Error): void => {
        server.off('listening', onListening)
        try {
          server.close()
        } catch {
          // ignore
        }
        rejectListen(err)
      }
      const onListening = (): void => {
        server.off('error', onError)
        let boundLabel = formatAddress(host, port)
        server.on('error', err => {
          this.options.logger.warn(
            `mesh web server runtime error on ${boundLabel}: ${String(err)}`,
          )
        })
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          server.close()
          rejectListen(new Error('web server did not bind TCP address'))
          return
        }
        boundLabel = formatAddress(host, addr.port)
        this.servers.set(host, server)
        resolveListen(addr.port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })
  }

  private scheduleRetry(host: string, port: number): void {
    if (this.closing) return
    const attempt = (this.retryAttempts.get(host) ?? 0) + 1
    this.retryAttempts.set(host, attempt)
    const delay = Math.min(30_000, this.retryBaseMs * 2 ** Math.min(attempt - 1, 10))
    const timer = setTimeout(() => {
      this.retryTimers.delete(host)
      if (this.closing) return
      void this.listenOn(host, port)
        .then(() => {
          this.retryAttempts.delete(host)
          this.options.logger.info(`mesh web address ${formatAddress(host, port)} is now available`)
        })
        .catch(error => {
          this.options.logger.warn(
            `mesh web address ${formatAddress(host, port)} still unavailable (${String(error)}); retrying`,
          )
          this.scheduleRetry(host, port)
        })
    }, delay)
    timer.unref()
    this.retryTimers.set(host, timer)
  }
}
