import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setCurrentLink } from '@starhive/launcher/txn'
import { afterEach, describe, expect, it } from 'vitest'

import {
  parseMacScutilProxyOutput,
  parseWindowsRegProxyOutput,
  resolveSystemProxyForUrl,
} from '../shared/systemProxy.js'
import { createUpdater } from '../updater.js'
import { formatReleaseSyncError } from './errorDiagnosis.js'
import {
  BrokerReleaseHttpError,
  fetchBrokerReleaseHttp,
  resolveBrokerReleaseProxy,
} from './httpClient.js'
import {
  isTrustedDirectReleaseTokenUrl,
  redactProxyUrl,
  resolveNextReleaseProxyUrl,
} from './httpClientTypes.js'

/** 最小可运行的本地 RFC 1928 SOCKS5 代理服务器（支持无认证或用户名密码认证）。 */
async function startMockSocks5Proxy(options?: {
  username?: string
  password?: string
}): Promise<{ server: net.Server; port: number; hitCount: () => number }> {
  let hits = 0
  const requireAuth = options?.username !== undefined
  const server = net.createServer(clientSocket => {
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting'
    let buf: Buffer = Buffer.alloc(0)
    let upstream: net.Socket | null = null

    const onData = (chunk: Buffer): void => {
      if (stage === 'tunnel') return
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk])

      while (true) {
        if (stage === 'greeting') {
          if (buf.byteLength < 2) return
          const nmethods = buf[1] ?? 0
          if (buf.byteLength < 2 + nmethods) return
          const methods = buf.subarray(2, 2 + nmethods)
          buf = buf.subarray(2 + nmethods)
          if (requireAuth && methods.includes(0x02)) {
            stage = 'auth'
            clientSocket.write(Buffer.from([0x05, 0x02]))
          } else if (!requireAuth && methods.includes(0x00)) {
            stage = 'request'
            clientSocket.write(Buffer.from([0x05, 0x00]))
          } else {
            clientSocket.end(Buffer.from([0x05, 0xff]))
            return
          }
          continue
        }

        if (stage === 'auth') {
          if (buf.byteLength < 2) return
          const uLen = buf[1] ?? 0
          if (buf.byteLength < 2 + uLen + 1) return
          const pLen = buf[2 + uLen] ?? 0
          if (buf.byteLength < 2 + uLen + 1 + pLen) return
          const user = buf.subarray(2, 2 + uLen).toString('utf8')
          const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
          buf = buf.subarray(3 + uLen + pLen)
          if (user === options?.username && pass === options?.password) {
            stage = 'request'
            clientSocket.write(Buffer.from([0x01, 0x00]))
          } else {
            clientSocket.end(Buffer.from([0x01, 0x01]))
            return
          }
          continue
        }

        if (stage === 'request') {
          if (buf.byteLength < 4) return
          const atyp = buf[3]
          let host = ''
          let addrEnd = 0
          if (atyp === 0x01) {
            if (buf.byteLength < 10) return
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
            addrEnd = 8
          } else if (atyp === 0x03) {
            if (buf.byteLength < 5) return
            const len = buf[4] ?? 0
            if (buf.byteLength < 5 + len + 2) return
            host = buf.subarray(5, 5 + len).toString('utf8')
            addrEnd = 5 + len
          } else {
            clientSocket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }
          const port = buf.readUInt16BE(addrEnd)
          const leftover = buf.subarray(addrEnd + 2)
          buf = Buffer.alloc(0)
          stage = 'tunnel'
          hits += 1
          clientSocket.off('data', onData)

          upstream = net.connect({ host, port }, () => {
            clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (leftover.byteLength > 0) upstream?.write(leftover)
            clientSocket.pipe(upstream!)
            upstream!.pipe(clientSocket)
          })
          upstream.on('error', () => {
            if (!clientSocket.destroyed) {
              clientSocket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            }
          })
          return
        }
      }
    }

    clientSocket.on('data', onData)
    clientSocket.on('close', () => upstream?.destroy())
    clientSocket.on('error', () => upstream?.destroy())
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { server, port, hitCount: () => hits }
}

describe('fetchBrokerReleaseHttp timeout, proxy, retry & diagnosis', () => {
  const servers: Array<http.Server | net.Server> = []

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!
      if ('closeAllConnections' in srv) srv.closeAllConnections?.()
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
  })

  it('aborts hung TLS handshake through an HTTP CONNECT proxy within timeoutMs and destroys sockets', async () => {
    let clientSocketEnded = false
    const proxyServer = http.createServer()
    proxyServer.on('connect', (_req, clientSocket) => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      clientSocket.resume()
      clientSocket.on('end', () => {
        clientSocketEnded = true
        clientSocket.destroy()
      })
      clientSocket.on('close', () => {
        clientSocketEnded = true
      })
    })
    servers.push(proxyServer)

    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (proxyServer.address() as AddressInfo).port

    const startedAt = Date.now()
    await expect(
      fetchBrokerReleaseHttp({
        url: 'https://example.invalid/starhive-release.tgz',
        proxyUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 250,
        fallbackOnProxyError: false,
      }),
    ).rejects.toThrow(/timed out/i)
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeLessThan(2_000)

    const deadline = Date.now() + 1_000
    while (!clientSocketEnded && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    expect(clientSocketEnded).toBe(true)
  })

  it('aborts stalled response body stream within timeoutMs', async () => {
    const slowServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.write('partial-chunk')
    })
    servers.push(slowServer)

    await new Promise<void>(resolve => slowServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (slowServer.address() as AddressInfo).port

    const startedAt = Date.now()
    await expect(
      fetchBrokerReleaseHttp({
        url: `http://127.0.0.1:${port}/stalled`,
        timeoutMs: 250,
        proxyEnv: {},
      }),
    ).rejects.toThrow(/timed out/i)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
  })

  it('supports SOCKS5 proxy with username/password authentication and ALL_PROXY env fallback', async () => {
    const targetServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, via: 'socks5' }))
    })
    servers.push(targetServer)
    await new Promise<void>(resolve => targetServer.listen(0, '127.0.0.1', () => resolve()))
    const targetPort = (targetServer.address() as AddressInfo).port

    const socks = await startMockSocks5Proxy({ username: 'alice', password: 'secret-password' })
    servers.push(socks.server)

    const viaExplicit = await fetchBrokerReleaseHttp({
      url: `http://127.0.0.1:${targetPort}/releases`,
      proxyUrl: `socks5://alice:secret-password@127.0.0.1:${socks.port}`,
      proxyEnv: {},
      timeoutMs: 3_000,
    })
    expect(viaExplicit.status).toBe(200)
    expect(JSON.parse(viaExplicit.body.toString('utf8'))).toEqual({ ok: true, via: 'socks5' })
    expect(viaExplicit.route.source).toBe('source_config')
    expect(socks.hitCount()).toBe(1)

    const viaAllProxyEnv = await fetchBrokerReleaseHttp({
      url: `http://127.0.0.1:${targetPort}/releases`,
      proxyEnv: { ALL_PROXY: `socks5h://alice:secret-password@127.0.0.1:${socks.port}` },
      timeoutMs: 3_000,
    })
    expect(viaAllProxyEnv.status).toBe(200)
    expect(viaAllProxyEnv.route.source).toBe('env')
    expect(socks.hitCount()).toBe(2)

    expect(
      resolveBrokerReleaseProxy('https://api.github.com/repos/a/b', undefined, {
        ALL_PROXY: 'socks5://127.0.0.1:7891',
      }),
    ).toBe('socks5://127.0.0.1:7891')
  })

  it('retries transient 503 responses and succeeds on subsequent attempt', async () => {
    let count = 0
    const flakyServer = http.createServer((_req, res) => {
      count += 1
      if (count < 3) {
        res.writeHead(503)
        res.end('temporary overload')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('[]')
    })
    servers.push(flakyServer)
    await new Promise<void>(resolve => flakyServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (flakyServer.address() as AddressInfo).port

    const res = await fetchBrokerReleaseHttp({
      url: `http://127.0.0.1:${port}/releases`,
      proxyEnv: {},
      timeoutMs: 2_000,
      maxRetries: 2,
      retryDelayMs: 20,
    })
    expect(res.status).toBe(200)
    expect(count).toBe(3)
  })

  it('preserves failed proxy diagnostics when fallback direct request also times out', async () => {
    const blackhole = http.createServer(() => {
      // Never respond so fallback direct request times out
    })
    servers.push(blackhole)
    await new Promise<void>(resolve => blackhole.listen(0, '127.0.0.1', () => resolve()))
    const targetPort = (blackhole.address() as AddressInfo).port

    // Find an unused port to trigger immediate ECONNREFUSED on explicit proxy
    const probe = net.createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', () => resolve()))
    const deadProxyPort = (probe.address() as AddressInfo).port
    await new Promise<void>(resolve => probe.close(() => resolve()))

    let caught: unknown
    try {
      await fetchBrokerReleaseHttp({
        url: `http://127.0.0.1:${targetPort}/releases`,
        proxyUrl: `http://user:TopSecret99@127.0.0.1:${deadProxyPort}`,
        proxyEnv: {},
        timeoutMs: 250,
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BrokerReleaseHttpError)
    const err = caught as BrokerReleaseHttpError
    expect(err.timedOut).toBe(true)
    expect(err.failedProxyUrl).toContain(`127.0.0.1:${deadProxyPort}`)
    expect(err.proxyErrorMessage).toBeDefined()

    const chinese = formatReleaseSyncError(err, {
      configuredProxyUrl: `http://user:TopSecret99@127.0.0.1:${deadProxyPort}`,
      timeoutMs: 250,
    })
    expect(chinese).toContain(`发布源代理 http://127.0.0.1:${deadProxyPort}`)
    expect(chinese).toContain('回退直连后仍请求超时（250ms）')
    expect(chinese).not.toContain('TopSecret99')
  })

  it('parses macOS scutil and Windows registry system proxy outputs accurately', () => {
    const mac = parseMacScutilProxyOutput(`
      <dictionary> {
        ExceptionsList : <array> {
          0 : 127.0.0.1
          1 : *.local
        }
        HTTPEnable : 1
        HTTPPort : 7890
        HTTPProxy : 127.0.0.1
        HTTPSEnable : 1
        HTTPSPort : 7890
        HTTPSProxy : 127.0.0.1
        SOCKSEnable : 1
        SOCKSPort : 7891
        SOCKSProxy : 127.0.0.1
      }
    `)
    expect(mac.httpsProxy).toBe('http://127.0.0.1:7890')
    expect(mac.socksProxy).toBe('socks5h://127.0.0.1:7891')
    expect(resolveSystemProxyForUrl('https://api.github.com/repos/a/b', mac)).toBe(
      'http://127.0.0.1:7890',
    )
    expect(resolveSystemProxyForUrl('http://127.0.0.1:8080/health', mac)).toBeUndefined()

    const win = parseWindowsRegProxyOutput(`
      HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
          ProxyEnable    REG_DWORD    0x1
          ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891
          ProxyOverride    REG_SZ    localhost;127.*;<local>
    `)
    expect(win.httpsProxy).toBe('http://127.0.0.1:7890')
    expect(win.socksProxy).toBe('socks5h://127.0.0.1:7891')
    expect(resolveSystemProxyForUrl('https://api.github.com/repos/a/b', win)).toBe(
      'http://127.0.0.1:7890',
    )
  })

  it('only attaches GitHub release token on trusted HTTPS origins and redacts proxy credentials', async () => {
    expect(isTrustedDirectReleaseTokenUrl('https://api.github.com/repos/org/repo/releases/assets/1')).toBe(true)
    expect(isTrustedDirectReleaseTokenUrl('https://github.com/org/repo/releases/download/v1/a.tgz')).toBe(true)
    expect(isTrustedDirectReleaseTokenUrl('http://api.github.com/repos/org/repo/releases/assets/1')).toBe(false)
    expect(isTrustedDirectReleaseTokenUrl('https://evil.example/assets/1')).toBe(false)
    expect(
      isTrustedDirectReleaseTokenUrl(
        'https://ghe.corp.internal/api/v3/repos/org/repo/releases/assets/1',
        'https://ghe.corp.internal/api/v3',
      ),
    ).toBe(true)
    expect(
      isTrustedDirectReleaseTokenUrl(
        'https://api.github.com/repos/org/repo/releases/assets/1',
        'https://ghe.corp.internal/api/v3',
      ),
    ).toBe(false)

    expect(redactProxyUrl('http://alice:s3cr3t@127.0.0.1:8888')).toBe('http://alice:***@127.0.0.1:8888')
    expect(redactProxyUrl('socks5://tokenonly@127.0.0.1:1080')).toBe('socks5://***@127.0.0.1:1080')
    expect(redactProxyUrl('http://127.0.0.1:8888')).toBe('http://127.0.0.1:8888')
    expect(
      resolveNextReleaseProxyUrl('http://alice:***@127.0.0.1:8888', 'http://alice:s3cr3t@127.0.0.1:8888'),
    ).toEqual({ nextProxyUrl: 'http://alice:s3cr3t@127.0.0.1:8888', changed: false })

    const root = mkdtempSync(join(tmpdir(), 'starhive-upd-tok-'))
    try {
      mkdirSync(join(root, 'releases', 'broker-0.1.0'), { recursive: true })
      setCurrentLink(root, 'releases/broker-0.1.0')
      const seenAuthHeaders: Array<{ url: string; auth: string | undefined }> = []
      const failed = new Promise<void>(resolve => {
        const updater = createUpdater({
          root,
          gatewayUrl: '',
          credentials: { deviceId: 'd1', deviceSecret: 's1' },
          getDirectReleaseToken: () => 'ghp_top_secret_token',
          fetchImpl: async (input, init) => {
            const h = new Headers(init?.headers)
            seenAuthHeaders.push({ url: String(input), auth: h.get('authorization') ?? undefined })
            return new Response('nope', { status: 404 })
          },
          send: { progress: () => {}, failed: () => resolve() },
          exec: { activeCount: () => 0, killAll: () => {} },
          terminal: { closeAll: () => {} },
        })
        updater.startDirect({
          updateId: 'u-sec-1',
          version: '0.99.0',
          tgzUrl: 'http://127.0.0.1:9999/a.tgz',
          manifestUrl: 'https://evil.example/a.manifest.json',
          sigUrl: 'https://evil.example/a.manifest.sig',
        })
      })
      await failed
      expect(seenAuthHeaders.length).toBeGreaterThan(0)
      for (const item of seenAuthHeaders) expect(item.auth).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('distinguishes idleTimeoutMs from total timeoutMs during streaming and retries on idle timeout', async () => {
    let stallAttempts = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/slow-stream') {
        res.statusCode = 200
        let sent = 0
        const timer = setInterval(() => {
          sent += 1
          res.write(`chunk-${sent};`)
          if (sent >= 4) {
            clearInterval(timer)
            res.end('done')
          }
        }, 45)
        req.on('close', () => clearInterval(timer))
        return
      }
      if (req.url === '/stall-then-ok') {
        stallAttempts += 1
        res.statusCode = 200
        if (stallAttempts === 1) {
          res.write('partial-')
          // 故意停滞不发送后续字节以触发空闲超时
          return
        }
        res.end('recovered-after-retry')
        return
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    servers.push(server)
    const { port } = server.address() as AddressInfo
    const originUrl = `http://127.0.0.1:${port}`

    // 总时长 ~180ms > idleTimeoutMs(110ms) 但 < timeoutMs(2000ms)，应持续重置空闲定时器并成功下载
    const streamed = await fetchBrokerReleaseHttp({
      url: `${originUrl}/slow-stream`,
      timeoutMs: 2_000,
      idleTimeoutMs: 110,
      proxyEnv: {},
      useSystemProxy: false,
    })
    expect(streamed.status).toBe(200)
    expect(streamed.body.toString('utf8')).toBe('chunk-1;chunk-2;chunk-3;chunk-4;done')

    // 首次请求中途停滞超过 idleTimeoutMs(90ms)，应触发空闲超时并通过 maxRetries 自动重试成功
    const retried = await fetchBrokerReleaseHttp({
      url: `${originUrl}/stall-then-ok`,
      timeoutMs: 2_000,
      idleTimeoutMs: 90,
      maxRetries: 1,
      retryDelayMs: 20,
      proxyEnv: {},
      useSystemProxy: false,
    })
    expect(stallAttempts).toBe(2)
    expect(retried.status).toBe(200)
    expect(retried.body.toString('utf8')).toBe('recovered-after-retry')
  })

  it('falls back from stalled/prematurely-closed primary proxy to fallbackProxyUrls and direct', async () => {
    const originServer = http.createServer((_req, res) => {
      res.statusCode = 200
      res.end('via-direct-origin')
    })
    await new Promise<void>(resolve => originServer.listen(0, '127.0.0.1', resolve))
    servers.push(originServer)
    const originPort = (originServer.address() as AddressInfo).port

    let primaryHits = 0
    const stalledPrimaryProxy = http.createServer((_req, res) => {
      primaryHits += 1
      // 已建连并回传响应头与部分字节，但中途停滞超时
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.write('partial-')
    })
    await new Promise<void>(resolve => stalledPrimaryProxy.listen(0, '127.0.0.1', resolve))
    servers.push(stalledPrimaryProxy)
    const primaryPort = (stalledPrimaryProxy.address() as AddressInfo).port

    let fallbackHits = 0
    const healthyFallbackProxy = http.createServer((_req, res) => {
      fallbackHits += 1
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end('via-fallback-proxy')
    })
    await new Promise<void>(resolve => healthyFallbackProxy.listen(0, '127.0.0.1', resolve))
    servers.push(healthyFallbackProxy)
    const fallbackPort = (healthyFallbackProxy.address() as AddressInfo).port

    // 1. 主代理流空闲超时 → 自动切到 fallbackProxyUrls 成功下载
    const res1 = await fetchBrokerReleaseHttp({
      url: `http://127.0.0.1:${originPort}/asset.tgz`,
      proxyUrl: `http://127.0.0.1:${primaryPort}`,
      fallbackProxyUrls: [`http://127.0.0.1:${fallbackPort}`],
      timeoutMs: 2_000,
      idleTimeoutMs: 90,
      proxyEnv: {},
      useSystemProxy: false,
    })
    expect(primaryHits).toBe(1)
    expect(fallbackHits).toBe(1)
    expect(res1.status).toBe(200)
    expect(res1.body.toString('utf8')).toBe('via-fallback-proxy')
    expect(res1.route.proxyUrl).toBe(`http://127.0.0.1:${fallbackPort}`)

    // 2. 主代理返回 502 且无其他可用代理 → 自动降级直连
    const badGatewayProxy = http.createServer((_req, res) => {
      res.writeHead(502)
      res.end('bad gateway')
    })
    await new Promise<void>(resolve => badGatewayProxy.listen(0, '127.0.0.1', resolve))
    servers.push(badGatewayProxy)
    const badGwPort = (badGatewayProxy.address() as AddressInfo).port

    const res2 = await fetchBrokerReleaseHttp({
      url: `http://127.0.0.1:${originPort}/asset.tgz`,
      proxyUrl: `http://127.0.0.1:${badGwPort}`,
      timeoutMs: 2_000,
      proxyEnv: {},
      useSystemProxy: false,
    })
    expect(res2.status).toBe(200)
    expect(res2.body.toString('utf8')).toBe('via-direct-origin')
    expect(res2.route.source).toBe('direct')
  })

  it('aborts in-flight request immediately on AbortSignal without retrying or falling back', async () => {
    let primaryHits = 0
    const stalledPrimary = http.createServer((_req, res) => {
      primaryHits += 1
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.write('partial-')
    })
    await new Promise<void>(resolve => stalledPrimary.listen(0, '127.0.0.1', resolve))
    servers.push(stalledPrimary)
    const primaryPort = (stalledPrimary.address() as AddressInfo).port

    let fallbackHits = 0
    const fallbackProxy = http.createServer((_req, res) => {
      fallbackHits += 1
      res.writeHead(200)
      res.end('should-not-hit')
    })
    await new Promise<void>(resolve => fallbackProxy.listen(0, '127.0.0.1', resolve))
    servers.push(fallbackProxy)
    const fallbackPort = (fallbackProxy.address() as AddressInfo).port

    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('watchdog abort test')), 60)

    const startedAt = Date.now()
    await expect(
      fetchBrokerReleaseHttp({
        url: 'http://127.0.0.1:1/asset.tgz',
        proxyUrl: `http://127.0.0.1:${primaryPort}`,
        fallbackProxyUrls: [`http://127.0.0.1:${fallbackPort}`],
        timeoutMs: 5_000,
        idleTimeoutMs: 5_000,
        maxRetries: 2,
        retryDelayMs: 20,
        proxyEnv: {},
        useSystemProxy: false,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/watchdog abort test/)

    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(primaryHits).toBe(1)
    expect(fallbackHits).toBe(0)
  })
})
