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
    for (const host of pending) this.scheduleRetry(host, actualPort)
    return { port: actualPort, bound, pending }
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
