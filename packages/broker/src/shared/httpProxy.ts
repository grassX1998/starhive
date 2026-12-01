import http from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'

export class ProxyTransportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProxyTransportError'
  }
}

export function readEnvValue(
  env: Readonly<Record<string, string | undefined>> | undefined,
  ...names: string[]
): string | undefined {
  if (env === undefined) return undefined
  for (const name of names) {
    const val = env[name]?.trim()
    if (val !== undefined && val.length > 0) return val
  }
  return undefined
}

export function isNoProxyMatch(hostname: string, noProxyRaw: string | undefined): boolean {
  if (noProxyRaw === undefined || noProxyRaw.trim() === '') return false
  const host = hostname.toLowerCase()
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase()
    if (entry.length === 0) continue
    if (entry === '*') return true
    const entryHost = (entry.split(':')[0] ?? entry).replace(/^\*\./, '.')
    if (entryHost.startsWith('.')) {
      if (host === entryHost.slice(1) || host.endsWith(entryHost)) return true
    } else if (host === entryHost || host.endsWith(`.${entryHost}`)) {
      return true
    }
  }
  return false
}

export function normalizeHttpHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v
    else if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ')
  }
  return out
}

export function connectViaHttpProxy(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<Duplex> {
  const proxy = new URL(proxyUrl)
  const mod = proxy.protocol === 'https:' ? https : http
  const port = proxy.port !== '' ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    }
    if (proxy.username !== '' || proxy.password !== '') {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
      ).toString('base64')
      headers['Proxy-Authorization'] = `Basic ${auth}`
    }
    const req = mod.request({
      hostname: proxy.hostname,
      port,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    })
    req.on('timeout', () => {
      req.destroy(new ProxyTransportError(`proxy CONNECT timeout after ${timeoutMs}ms`))
    })
    req.on('error', err => {
      rejectPromise(
        err instanceof ProxyTransportError
          ? err
          : new ProxyTransportError(`proxy CONNECT error: ${err.message}`),
      )
    })
    req.on('connect', (res, socket) => {
      if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) {
        resolvePromise(socket)
        return
      }
      socket.destroy()
      rejectPromise(
        new ProxyTransportError(`proxy CONNECT failed with status ${res.statusCode ?? 'unknown'}`),
      )
    })
    req.end()
  })
}
