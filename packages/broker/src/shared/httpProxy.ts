import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type { Duplex } from 'node:stream'

export class ProxyTransportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProxyTransportError'
  }
}

export function isSupportedProxyProtocol(protocol: string): boolean {
  return (
    protocol === 'http:' ||
    protocol === 'https:' ||
    protocol === 'socks5:' ||
    protocol === 'socks5h:'
  )
}

export function isSocks5ProxyUrl(proxyUrl: string): boolean {
  try {
    const protocol = new URL(proxyUrl).protocol
    return protocol === 'socks5:' || protocol === 'socks5h:'
  } catch {
    return false
  }
}

/** 将代理 URL 格式化为不含凭证的安全展示标签（如 `http://127.0.0.1:7890`）。 */
export function formatProxyLabelForDisplay(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl)
    const host = parsed.hostname.includes(':') ? `[${parsed.hostname}]` : parsed.hostname
    const portPart = parsed.port !== '' ? `:${parsed.port}` : ''
    return `${parsed.protocol}//${host}${portPart}`
  } catch {
    return '已配置代理'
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

export function proxyAuthorizationHeader(proxy: URL): string | undefined {
  if (proxy.username === '' && proxy.password === '') return undefined
  const raw = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
  return `Basic ${Buffer.from(raw).toString('base64')}`
}

function abortErr(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('proxy connection aborted'), { name: 'AbortError' })
}

function isLocalhostHost(hostname: string): boolean {
  return hostname.toLowerCase() === 'localhost'
}

function connectViaHttpProxyHost(
  proxy: URL,
  proxyHostname: string,
  port: number,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Duplex> {
  if (signal?.aborted) return Promise.reject(abortErr(signal))
  const mod = proxy.protocol === 'https:' ? https : http
  return new Promise((resolvePromise, rejectPromise) => {
    const proxyAuth = proxyAuthorizationHeader(proxy)
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
      ...(proxyAuth !== undefined ? { 'Proxy-Authorization': proxyAuth } : {}),
    }
    const req = mod.request({
      hostname: proxyHostname,
      port,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 300,
    } as http.RequestOptions)
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      const err = abortErr(signal!)
      req.destroy(err)
      rejectPromise(err)
    }
    const unbind = (): void => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })
    const finishError = (err: Error): void => {
      if (settled) return
      settled = true
      unbind()
      rejectPromise(
        err instanceof ProxyTransportError
          ? err
          : new ProxyTransportError(`proxy CONNECT error: ${err.message}`),
      )
    }
    req.on('timeout', () => {
      req.destroy(new ProxyTransportError(`proxy CONNECT timeout after ${timeoutMs}ms`))
    })
    req.on('error', finishError)
    req.on('close', () => {
      if (!settled) {
        finishError(new ProxyTransportError('proxy CONNECT closed before tunnel established'))
      }
    })
    req.on('connect', (res, socket) => {
      if (settled || signal?.aborted) {
        socket.destroy()
        if (!settled) onAbort()
        return
      }
      settled = true
      unbind()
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

export async function connectViaHttpProxy(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Duplex> {
  if (signal?.aborted) throw abortErr(signal)
  let proxy: URL
  try {
    proxy = new URL(proxyUrl)
  } catch {
    throw new ProxyTransportError(`invalid HTTP proxy URL: ${formatProxyLabelForDisplay(proxyUrl)}`)
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new ProxyTransportError(
      `unsupported HTTP proxy protocol (${formatProxyLabelForDisplay(proxyUrl)})`,
    )
  }
  const port = proxy.port !== '' ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
  try {
    return await connectViaHttpProxyHost(proxy, proxy.hostname, port, targetHost, targetPort, timeoutMs, signal)
  } catch (error) {
    if (!signal?.aborted && isLocalhostHost(proxy.hostname)) {
      return await connectViaHttpProxyHost(proxy, '127.0.0.1', port, targetHost, targetPort, timeoutMs, signal)
    }
    throw error
  }
}

function buildSocks5AddressBytes(targetHost: string): Buffer {
  const ipVersion = net.isIP(targetHost)
  if (ipVersion === 4) {
    const octets = targetHost.split('.').map(part => Number.parseInt(part, 10))
    return Buffer.from([0x01, octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0])
  }
  if (ipVersion === 6) {
    const groups = expandIpv6Bytes(targetHost)
    return Buffer.concat([Buffer.from([0x04]), groups])
  }
  const hostBuf = Buffer.from(targetHost, 'utf8')
  if (hostBuf.byteLength === 0 || hostBuf.byteLength > 255) {
    throw new ProxyTransportError(`invalid SOCKS5 target hostname: ${targetHost}`)
  }
  return Buffer.concat([Buffer.from([0x03, hostBuf.byteLength]), hostBuf])
}

function expandIpv6Bytes(ip: string): Buffer {
  const clean = ip.replace(/^\[|\]$/g, '').split('%')[0] ?? ip
  const [leftRaw, rightRaw] = clean.split('::')
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : []
  const right = rightRaw !== undefined && rightRaw !== '' ? rightRaw.split(':').filter(Boolean) : []
  const missing = rightRaw !== undefined ? Math.max(0, 8 - left.length - right.length) : 0
  const full = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) {
    const value = Number.parseInt(full[i] ?? '0', 16)
    out.writeUInt16BE(Number.isFinite(value) ? value & 0xffff : 0, i * 2)
  }
  return out
}

function describeSocks5ReplyCode(code: number): string {
  switch (code) {
    case 0x01:
      return 'general SOCKS server failure'
    case 0x02:
      return 'connection not allowed by ruleset'
    case 0x03:
      return 'network unreachable'
    case 0x04:
      return 'host unreachable'
    case 0x05:
      return 'connection refused by destination host'
    case 0x06:
      return 'TTL expired'
    case 0x07:
      return 'command not supported'
    case 0x08:
      return 'address type not supported'
    default:
      return `reply code 0x${code.toString(16)}`
  }
}

function connectViaSocks5Host(
  proxy: URL,
  proxyHostname: string,
  proxyPort: number,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Duplex> {
  if (signal?.aborted) return Promise.reject(abortErr(signal))
  const hasAuth = proxy.username !== '' || proxy.password !== ''
  const username = hasAuth ? decodeURIComponent(proxy.username) : ''
  const password = hasAuth ? decodeURIComponent(proxy.password) : ''
  const addrPayload = buildSocks5AddressBytes(targetHost)

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let stage: 'greeting' | 'auth' | 'connect' = 'greeting'
    let buffer: Buffer = Buffer.alloc(0)
    const socket = net.connect({
      host: proxyHostname,
      port: proxyPort,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 300,
    })
    const onAbort = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanupListeners()
      if (!socket.destroyed) socket.destroy()
      rejectPromise(abortErr(signal!))
    }
    const cleanupListeners = (): void => {
      signal?.removeEventListener('abort', onAbort)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
      socket.off('connect', onConnect)
    }
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanupListeners()
      if (!socket.destroyed) socket.destroy()
      rejectPromise(
        err instanceof ProxyTransportError ? err : new ProxyTransportError(`SOCKS5 error: ${err.message}`),
      )
    }
    const succeed = (leftover: Buffer): void => {
      if (settled || signal?.aborted) {
        if (!settled) onAbort()
        else if (!socket.destroyed) socket.destroy()
        return
      }
      settled = true
      clearTimeout(timer)
      cleanupListeners()
      if (leftover.byteLength > 0) socket.unshift(leftover)
      resolvePromise(socket)
    }
    const timer = setTimeout(() => {
      fail(new ProxyTransportError(`SOCKS5 proxy handshake timeout after ${timeoutMs}ms`))
    }, Math.max(1, timeoutMs))
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })

    const sendConnectRequest = (): void => {
      stage = 'connect'
      const portBuf = Buffer.alloc(2)
      portBuf.writeUInt16BE(targetPort, 0)
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPayload, portBuf]))
    }

    const sendAuthRequest = (): void => {
      stage = 'auth'
      const userBuf = Buffer.from(username, 'utf8')
      const passBuf = Buffer.from(password, 'utf8')
      if (userBuf.byteLength > 255 || passBuf.byteLength > 255) {
        fail(new ProxyTransportError('SOCKS5 username or password exceeds 255 bytes'))
        return
      }
      socket.write(
        Buffer.concat([Buffer.from([0x01, userBuf.byteLength]), userBuf, Buffer.from([passBuf.byteLength]), passBuf]),
      )
    }

    const onConnect = (): void => {
      const methods = hasAuth ? [0x00, 0x02] : [0x00]
      socket.write(Buffer.from([0x05, methods.length, ...methods]))
    }

    const onData = (chunk: Buffer): void => {
      buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk])
      while (!settled) {
        if (stage === 'greeting') {
          if (buffer.byteLength < 2) return
          const ver = buffer[0]
          const method = buffer[1]
          buffer = buffer.subarray(2)
          if (ver !== 0x05) {
            fail(new ProxyTransportError(`unexpected SOCKS version: ${String(ver)}`))
            return
          }
          if (method === 0x00) {
            sendConnectRequest()
            continue
          }
          if (method === 0x02 && hasAuth) {
            sendAuthRequest()
            continue
          }
          fail(new ProxyTransportError(`SOCKS5 authentication method rejected (${String(method)})`))
          return
        }

        if (stage === 'auth') {
          if (buffer.byteLength < 2) return
          const status = buffer[1]
          buffer = buffer.subarray(2)
          if (status !== 0x00) {
            fail(new ProxyTransportError('SOCKS5 username/password authentication failed'))
            return
          }
          sendConnectRequest()
          continue
        }

        if (stage === 'connect') {
          if (buffer.byteLength < 4) return
          const ver = buffer[0]
          const rep = buffer[1] ?? 0xff
          const atyp = buffer[3]
          if (ver !== 0x05) {
            fail(new ProxyTransportError(`unexpected SOCKS5 reply version: ${String(ver)}`))
            return
          }
          let totalReplyLen: number
          if (atyp === 0x01) {
            totalReplyLen = 4 + 4 + 2
          } else if (atyp === 0x04) {
            totalReplyLen = 4 + 16 + 2
          } else if (atyp === 0x03) {
            if (buffer.byteLength < 5) return
            totalReplyLen = 4 + 1 + (buffer[4] ?? 0) + 2
          } else {
            fail(new ProxyTransportError(`unsupported SOCKS5 reply address type: ${String(atyp)}`))
            return
          }
          if (buffer.byteLength < totalReplyLen) return
          const leftover = buffer.subarray(totalReplyLen)
          buffer = Buffer.alloc(0)
          if (rep !== 0x00) {
            fail(new ProxyTransportError(`SOCKS5 connect failed: ${describeSocks5ReplyCode(rep)}`))
            return
          }
          succeed(leftover)
          return
        }
      }
    }

    const onError = (err: Error): void => fail(err)
    const onClose = (): void => {
      if (!settled) fail(new ProxyTransportError('SOCKS5 proxy closed connection before handshake completed'))
    }

    socket.on('connect', onConnect)
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
  })
}

export async function connectViaSocks5Proxy(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Duplex> {
  if (signal?.aborted) throw abortErr(signal)
  let proxy: URL
  try {
    proxy = new URL(proxyUrl)
  } catch {
    throw new ProxyTransportError(`invalid SOCKS5 proxy URL: ${formatProxyLabelForDisplay(proxyUrl)}`)
  }
  if (proxy.protocol !== 'socks5:' && proxy.protocol !== 'socks5h:') {
    throw new ProxyTransportError(
      `unsupported SOCKS5 proxy protocol (${formatProxyLabelForDisplay(proxyUrl)})`,
    )
  }
  const port = proxy.port !== '' ? Number(proxy.port) : 1080
  try {
    return await connectViaSocks5Host(proxy, proxy.hostname, port, targetHost, targetPort, timeoutMs, signal)
  } catch (error) {
    if (!signal?.aborted && isLocalhostHost(proxy.hostname)) {
      return await connectViaSocks5Host(proxy, '127.0.0.1', port, targetHost, targetPort, timeoutMs, signal)
    }
    throw error
  }
}

/** 统一经 HTTP(S) CONNECT 或 SOCKS5(h) 代理建立到目标主机的 TCP 隧道。 */
export async function connectViaProxy(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Duplex> {
  if (signal?.aborted) throw abortErr(signal)
  let parsed: URL
  try {
    parsed = new URL(proxyUrl)
  } catch {
    throw new ProxyTransportError(`invalid proxy URL: ${formatProxyLabelForDisplay(proxyUrl)}`)
  }
  if (!isSupportedProxyProtocol(parsed.protocol)) {
    throw new ProxyTransportError(
      `unsupported proxy protocol (${formatProxyLabelForDisplay(proxyUrl)})`,
    )
  }
  return isSocks5ProxyUrl(proxyUrl)
    ? connectViaSocks5Proxy(proxyUrl, targetHost, targetPort, timeoutMs, signal)
    : connectViaHttpProxy(proxyUrl, targetHost, targetPort, timeoutMs, signal)
}
