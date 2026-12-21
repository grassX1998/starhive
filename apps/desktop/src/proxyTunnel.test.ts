import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

import { afterEach, describe, expect, it } from 'vitest'

import { generateDeviceIdentity } from '../../../packages/broker/src/workspace/crypto.js'
import { computeCertSpkiPin } from '../../../packages/broker/src/workspace/pairing.js'
import { ensureWorkspaceSelfSignedTls } from '../../../packages/broker/src/workspace/tls.js'
import { connectPinnedLoopbackTls } from './localBrokerProbe.js'
import { startPinnedWsTunnel, type LocalBrokerUpstream } from './localBrokerTunnel.js'
import {
  DESKTOP_APP_CSP,
  DESKTOP_APP_ORIGIN,
  DESKTOP_SESSION_COOKIE,
  handleDesktopProtocolRequest,
  isAllowedDesktopPermission,
  readDesktopProxyCookies,
} from './protocolHandler.js'
import {
  filterAndRewriteTunnelSetCookies,
  mergeTunnelUpstreamCookies,
  normalizeAllowedProxyTunnelUrl,
  rewriteTunnelCspFrameAncestors,
} from './proxyTunnelUtils.js'
import type { DesktopBackendTarget } from './types.js'

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function encodeSmallTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  return Buffer.concat([Buffer.from([0x81, payload.byteLength]), payload])
}

function decodeSmallTextFrame(buf: Buffer): string {
  const len = (buf[1] ?? 0) & 0x7f
  return buf.subarray(2, 2 + len).toString('utf8')
}

function openRawWs(options: {
  port: number
  path: string
  origin: string
  cookie?: string
}): Promise<{ status: number; headers: string; firstMsg?: string; close: () => void }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port: options.port })
    const key = randomBytes(16).toString('base64')
    let buf: Buffer = Buffer.alloc(0)
    let settled = false
    const marker = Buffer.from('\r\n\r\n', 'ascii')

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error('raw WS timed out'))
    }, 5_000)

    socket.once('connect', () => {
      const lines = [
        `GET ${options.path} HTTP/1.1`,
        `Host: 127.0.0.1:${options.port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Origin: ${options.origin}`,
      ]
      if (options.cookie) lines.push(`Cookie: ${options.cookie}`)
      lines.push('', '')
      socket.write(lines.join('\r\n'))
    })

    socket.on('data', (chunk: Buffer) => {
      if (settled) return
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf(marker)
      if (idx === -1) return
      const headerText = buf.subarray(0, idx).toString('latin1')
      const m = /^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(headerText)
      const status = m ? Number(m[1]) : 0
      if (status !== 101) {
        settled = true
        clearTimeout(timer)
        socket.destroy()
        resolve({ status, headers: headerText, close: () => socket.destroy() })
        return
      }
      const rest = buf.subarray(idx + 4)
      if (rest.byteLength < 2) return
      const len = (rest[1] ?? 0) & 0x7f
      if (rest.byteLength < 2 + len) return
      settled = true
      clearTimeout(timer)
      resolve({
        status,
        headers: headerText,
        firstMsg: decodeSmallTextFrame(rest),
        close: () => socket.destroy(),
      })
    })
    socket.once('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
  })
}

describe('Desktop loopback /proxy/* tunnel, CSP & health cookie forwarding', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it.each([
    ['/proxy/dsh-mba', '/proxy/dsh-mba'],
    ['/proxy/dsh-mba/', '/proxy/dsh-mba/'],
    ['/proxy/dsh-mba/api/remote.mux?x=1', '/proxy/dsh-mba/api/remote.mux?x=1'],
    ['/', null],
    ['/api/gateway', null],
    ['/ws/ui', null],
    ['/proxy/../api/gateway', null],
    ['/proxy/dsh-mba/../../etc/passwd', null],
    ['/proxy/dsh-mba/%2e%2e/secret', null],
    ['/proxy/dsh-mba/foo\\bar', null],
    ['/proxy/INVALID_ID/', null],
  ])('normalizes and enforces strict allowlist for %s -> %s', (raw, expected) => {
    expect(normalizeAllowedProxyTunnelUrl(raw)).toBe(expected)
  })

  it('isolates Starhive cookies, rewrites upstream SameSite for cross-origin iframe, and rewrites CSP', () => {
    expect(
      mergeTunnelUpstreamCookies(
        'starhive_session=real-sess',
        'starhive_session=forged; starhive_desktop_session=forged2; dsh-auth-mba=tok-1',
      ),
    ).toBe('starhive_session=real-sess; dsh-auth-mba=tok-1')

    expect(
      filterAndRewriteTunnelSetCookies([
        'starhive_session=secret; Path=/; HttpOnly',
        'starhive_desktop_session=secret2; Path=/; HttpOnly',
        'dsh-auth-mba=tok-1; Path=/proxy/dsh-mba/; HttpOnly; SameSite=Strict',
      ]),
    ).toEqual(['dsh-auth-mba=tok-1; Path=/proxy/dsh-mba/; HttpOnly; SameSite=None; Secure'])

    expect(
      rewriteTunnelCspFrameAncestors(
        "default-src 'self'; frame-ancestors 'self'; script-src 'self' 'unsafe-inline'",
      ),
    ).toBe("default-src 'self';frame-ancestors 'self' starhive-app://app; script-src 'self' 'unsafe-inline'")

    expect(DESKTOP_APP_CSP).toContain("frame-src 'self' http://127.0.0.1:*")
  })

  it('streams HTTP/SSE/WS over /proxy/*, strips starhive Set-Cookie, rewrites frame headers, and blocks arbitrary paths', async () => {
    let currentSession = 'sess-1'
    let lastHttpHeaders: IncomingHttpHeaders = {}
    let lastWsHeaders: IncomingHttpHeaders = {}
    let refreshCalls = 0
    const upgradedSockets = new Set<import('node:stream').Duplex>()

    const mockWebServer = createHttpServer((req, res) => {
      lastHttpHeaders = { ...req.headers }
      const cookie = String(req.headers.cookie ?? '')
      if (!cookie.includes(`starhive_session=${currentSession}`)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }))
        return
      }
      if (req.url === '/proxy/dsh-mba/') {
        res.writeHead(401, {
          'content-type': 'text/html; charset=utf-8',
          'x-accel-buffering': 'no',
          'x-frame-options': 'SAMEORIGIN',
          'content-security-policy': "default-src 'self'; frame-ancestors 'self'; img-src data:",
          'set-cookie': [
            'starhive_session=leak-attempt; Path=/; HttpOnly',
            'dsh-auth-mba=tok-123; Path=/proxy/dsh-mba/; HttpOnly; SameSite=Strict',
          ],
        })
        res.end('<html><body>dsh 401 auth page</body></html>')
        return
      }
      if (req.url === '/proxy/dsh-mba/sse') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'x-accel-buffering': 'no',
        })
        res.write('data: chunk-1\n\n')
        setTimeout(() => {
          res.write('data: chunk-2\n\n')
          res.end()
        }, 15)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, cookie }))
    })

    mockWebServer.on('upgrade', (req, socket) => {
      lastWsHeaders = { ...req.headers }
      const cookie = String(req.headers.cookie ?? '')
      if (!cookie.includes(`starhive_session=${currentSession}`)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const key = String(req.headers['sec-websocket-key'] ?? '')
      const accept = createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64')
      upgradedSockets.add(socket)
      socket.once('close', () => upgradedSockets.delete(socket))
      socket.once('error', () => upgradedSockets.delete(socket))
      const handshake = Buffer.from(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          'Set-Cookie: starhive_session=must-not-leak; Path=/; HttpOnly',
          'Set-Cookie: dsh-auth-mba=ws-tok; Path=/proxy/dsh-mba/; HttpOnly; SameSite=Strict',
          '',
          '',
        ].join('\r\n'),
        'ascii',
      )
      socket.write(Buffer.concat([handshake, encodeSmallTextFrame('ws-ok')]))
    })

    await new Promise<void>(r => mockWebServer.listen(0, '127.0.0.1', r))
    cleanups.push(
      () =>
        new Promise<void>(r => {
          for (const s of upgradedSockets) s.destroy()
          upgradedSockets.clear()
          mockWebServer.closeAllConnections()
          mockWebServer.close(() => r())
        }),
    )
    const backendPort = (mockWebServer.address() as { port: number }).port

    let upstream: LocalBrokerUpstream = {
      port: backendPort,
      origin: `http://127.0.0.1:${backendPort}`,
      backendProtocol: 'http:',
      cookieHeader: `starhive_session=${currentSession}`,
    }

    const tunnel = await startPinnedWsTunnel({
      getUpstream: () => upstream,
      refreshUpstream: async () => {
        refreshCalls += 1
        currentSession = 'sess-2'
        upstream = { ...upstream, cookieHeader: `starhive_session=${currentSession}` }
        return upstream
      },
      connectPinnedTls: connectPinnedLoopbackTls,
      wsSecret: 'ws-secret-123',
    })
    cleanups.push(() => tunnel.close())

    const base = `http://127.0.0.1:${tunnel.port}`

    // 1. 禁止越权代理非 /proxy/<id>/* 路径
    expect((await fetch(`${base}/api/gateway`)).status).toBe(403)
    expect((await fetch(`${base}/proxy/../api/gateway`)).status).toBe(403)

    // 2. dsh 401 响应透传（不触发误判 refreshUpstream）、剥离 X-Frame-Options/starhive_* Cookie、改写 CSP 与 SameSite
    const authPageRes = await fetch(`${base}/proxy/dsh-mba/`, {
      headers: { cookie: 'starhive_session=spoof; dsh-auth-mba=client-val' },
    })
    expect(authPageRes.status).toBe(401)
    expect(refreshCalls).toBe(0)
    expect(await authPageRes.text()).toContain('dsh 401 auth page')
    expect(authPageRes.headers.get('x-frame-options')).toBeNull()
    expect(authPageRes.headers.get('content-security-policy')).toBe(
      "default-src 'self';frame-ancestors 'self' starhive-app://app; img-src data:",
    )
    const setCookies = authPageRes.headers.getSetCookie()
    expect(setCookies).toEqual([
      'dsh-auth-mba=tok-123; Path=/proxy/dsh-mba/; HttpOnly; SameSite=None; Secure',
    ])
    expect(lastHttpHeaders.cookie).toBe('starhive_session=sess-1; dsh-auth-mba=client-val')

    // 3. SSE 流式响应透传
    const sseRes = await fetch(`${base}/proxy/dsh-mba/sse`)
    expect(sseRes.status).toBe(200)
    expect(await sseRes.text()).toBe('data: chunk-1\n\ndata: chunk-2\n\n')

    // 4. 宿主 starhive_session 失效（401 且无 x-accel-buffering: no）自动 refreshUpstream 重试成功
    currentSession = 'sess-2'
    const recovered = await fetch(`${base}/proxy/dsh-mba/ok`)
    expect(recovered.status).toBe(200)
    expect(refreshCalls).toBe(1)

    // 5. /proxy/* WebSocket：跨源拦截 403，同源隧道升级成功并合并 Cookie + 过滤 starhive_* Set-Cookie
    const blockedWs = await openRawWs({
      port: tunnel.port,
      path: '/proxy/dsh-mba/api/remote.mux',
      origin: 'http://evil.example',
    })
    expect(blockedWs.status).toBe(403)

    const okWs = await openRawWs({
      port: tunnel.port,
      path: '/proxy/dsh-mba/api/remote.mux',
      origin: base,
      cookie: 'starhive_session=spoof; dsh-auth-mba=tok-ws',
    })
    cleanups.push(() => okWs.close())
    expect(okWs.status).toBe(101)
    expect(okWs.firstMsg).toBe('ws-ok')
    expect(lastWsHeaders.cookie).toBe('starhive_session=sess-2; dsh-auth-mba=tok-ws')
    expect(okWs.headers).not.toContain('starhive_session=')
    expect(okWs.headers).toContain('dsh-auth-mba=ws-tok; Path=/proxy/dsh-mba/; HttpOnly; SameSite=None; Secure')
  })

  it('protocolHandler attaches non-starhive proxy cookies from Chromium session on /api/proxy/targets/:id/health', async () => {
    let seenCookie = ''
    const srv = createHttpServer((req, res) => {
      seenCookie = String(req.headers.cookie ?? '')
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'starhive_session=strip-me; HttpOnly',
      })
      res.end(
        JSON.stringify({
          id: 'dsh-mba',
          online: true,
          statusCode: seenCookie.includes('dsh-auth-mba=tok-ok') ? 200 : 401,
          authRequired: !seenCookie.includes('dsh-auth-mba=tok-ok'),
          latencyMs: 3,
          checkedAt: new Date().toISOString(),
        }),
      )
    })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
    cleanups.push(
      () =>
        new Promise<void>(r => {
          srv.closeAllConnections()
          srv.close(() => r())
        }),
    )
    const port = (srv.address() as { port: number }).port

    const target: DesktopBackendTarget = {
      port,
      origin: `http://127.0.0.1:${port}`,
      wsOrigin: 'ws://127.0.0.1:45678',
      wsPort: 45678,
      proxyOrigin: 'http://127.0.0.1:45678',
      mode: 'attached',
      cookieHeader: `${DESKTOP_SESSION_COOKIE}=host-secret`,
      wsCookieHeader: `${DESKTOP_SESSION_COOKIE}=ws-secret`,
      backendProtocol: 'http:',
    }

    const fakeSessionCookies = {
      async get(filter: { url: string }) {
        expect(filter.url).toBe('http://127.0.0.1:45678/proxy/dsh-mba/')
        return [
          { name: 'starhive_session', value: 'forged' },
          { name: 'dsh-auth-mba', value: 'tok-ok' },
        ]
      },
    }

    const res = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}/api/proxy/targets/dsh-mba/health`),
      {
        getTarget: () => target,
        getProxyCookies: (targetId, t) => readDesktopProxyCookies(fakeSessionCookies, t, targetId),
      },
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(seenCookie).toBe(`${DESKTOP_SESSION_COOKIE}=host-secret; dsh-auth-mba=tok-ok`)
    expect(await res.json()).toMatchObject({ id: 'dsh-mba', online: true, authRequired: false })
  })

  it('handles HTTPS pinned-TLS tunnel end-to-end: concurrent GET, gzip combo bundle, upstream abort cleanup, POST, and WS 401 distinction', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'starhive-https-tunnel-'))
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }))

    const identity = generateDeviceIdentity('dev-https-test')
    const tlsMat = ensureWorkspaceSelfSignedTls({
      stateDir: join(tmpDir, 'state'),
      identity,
      persistKey: false,
    })
    const serverPin = computeCertSpkiPin(tlsMat.certPem)

    const comboRaw = '/* dsh combo bundle */\n' + 'console.log("plugin");\n'.repeat(8_000)
    const comboGz = gzipSync(Buffer.from(comboRaw, 'utf8'))
    let hostSession = 'https-sess-1'
    let refreshCalls = 0
    let hostRejectAllWs = false
    const upgradedSockets = new Set<import('node:stream').Duplex>()

    const httpsSrv = createHttpsServer({ key: tlsMat.keyPem, cert: tlsMat.certPem }, (req, res) => {
      const cookie = String(req.headers.cookie ?? '')
      if (!cookie.includes(`starhive_session=${hostSession}`)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }))
        return
      }
      if (req.url?.startsWith('/proxy/dsh-fam/plugins/??')) {
        if (req.headers['if-none-match'] === '"combo-v1"') {
          res.writeHead(304, { etag: '"combo-v1"', 'cache-control': 'public, max-age=3600' })
          res.end()
          return
        }
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'content-encoding': 'gzip',
          vary: 'Accept-Encoding',
          etag: '"combo-v1"',
          'cache-control': 'public, max-age=3600',
          'x-accel-buffering': 'no',
        })
        res.end(comboGz)
        return
      }
      if (req.url === '/proxy/dsh-fam/hang-midstream') {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '10000' })
        res.write('partial-chunk')
        setTimeout(() => req.socket.destroy(), 20)
        return
      }
      if (req.url === '/proxy/dsh-fam/post-echo' && req.method === 'POST') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ echoed: Buffer.concat(chunks).toString('utf8') }))
        })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, url: req.url }))
    })

    httpsSrv.on('upgrade', (req, socket) => {
      const cookie = String(req.headers.cookie ?? '')
      if (hostRejectAllWs || !cookie.includes(`starhive_session=${hostSession}`)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      if (req.url === '/proxy/dsh-fam/ws-upstream-401') {
        socket.write('HTTP/1.1 401 Unauthorized\r\nX-Starhive-Proxy-Upstream: 1\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const key = String(req.headers['sec-websocket-key'] ?? '')
      const accept = createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64')
      upgradedSockets.add(socket)
      socket.once('close', () => upgradedSockets.delete(socket))
      socket.once('error', () => upgradedSockets.delete(socket))
      const handshake = Buffer.from(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        'ascii',
      )
      socket.write(Buffer.concat([handshake, encodeSmallTextFrame('tls-mux-ok')]))
    })

    await new Promise<void>(r => httpsSrv.listen(0, '127.0.0.1', r))
    const backendPort = (httpsSrv.address() as { port: number }).port
    cleanups.push(
      () =>
        new Promise<void>(r => {
          for (const s of upgradedSockets) s.destroy()
          upgradedSockets.clear()
          httpsSrv.closeAllConnections()
          httpsSrv.close(() => r())
        }),
    )

    let upstream: LocalBrokerUpstream = {
      port: backendPort,
      origin: `https://127.0.0.1:${backendPort}`,
      backendProtocol: 'https:',
      cookieHeader: `starhive_session=${hostSession}`,
      serverPin,
    }

    const tunnel = await startPinnedWsTunnel({
      getUpstream: () => upstream,
      refreshUpstream: async () => {
        refreshCalls += 1
        hostSession = `https-sess-${refreshCalls + 1}`
        upstream = { ...upstream, cookieHeader: `starhive_session=${hostSession}` }
        return upstream
      },
      connectPinnedTls: connectPinnedLoopbackTls,
      wsSecret: 'tls-ws-secret',
    })
    cleanups.push(() => tunnel.close())

    const base = `http://127.0.0.1:${tunnel.port}`

    // 1. 并发 GET 请求经 Pinned-TLS 隧道全部成功
    const concurrentResults = await Promise.all(
      Array.from({ length: 6 }, (_, i) => fetch(`${base}/proxy/dsh-fam/ping?n=${i}`).then(r => r.json())),
    )
    expect(concurrentResults).toHaveLength(6)
    expect(concurrentResults[5]).toEqual({ ok: true, url: '/proxy/dsh-fam/ping?n=5' })

    // 2. gzip 压缩大包（含 plugins/??...&rev=...）原始流式透传与 304 协商缓存
    const rawGet = (path: string, headers: Record<string, string>) =>
      new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = httpRequest({ hostname: '127.0.0.1', port: tunnel.port, path, headers }, res => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
        })
        req.on('error', reject)
        req.end()
      })

    const comboPath = '/proxy/dsh-fam/plugins/??@deepseek-ai/a.js,@deepseek-ai/b.js&rev=123'
    const comboRes = await rawGet(comboPath, { 'accept-encoding': 'gzip, deflate' })
    expect(comboRes.status).toBe(200)
    expect(comboRes.headers['content-encoding']).toBe('gzip')
    expect(comboRes.headers.vary).toBe('Accept-Encoding')
    expect(comboRes.headers.etag).toBe('"combo-v1"')
    expect(gunzipSync(comboRes.body).toString('utf8')).toBe(comboRaw)

    const combo304 = await rawGet(comboPath, { 'if-none-match': '"combo-v1"' })
    expect(combo304.status).toBe(304)

    // 3. 上游中途断流时快速收口，不永久 Pending
    await expect(fetch(`${base}/proxy/dsh-fam/hang-midstream`).then(r => r.text())).rejects.toThrow()

    // 4. POST 经 HTTPS 隧道正常转发
    const postRes = await fetch(`${base}/proxy/dsh-fam/post-echo`, { method: 'POST', body: 'hello-tls' })
    expect(postRes.status).toBe(200)
    expect(await postRes.json()).toEqual({ echoed: 'hello-tls' })

    // 5. WS /api/remote.mux 经 HTTPS 隧道升级成功
    const okWs = await openRawWs({ port: tunnel.port, path: '/proxy/dsh-fam/api/remote.mux', origin: base })
    cleanups.push(() => okWs.close())
    expect(okWs.status).toBe(101)
    expect(okWs.firstMsg).toBe('tls-mux-ok')

    // 6. 上游 401（带 X-Starhive-Proxy-Upstream: 1）不触发 refreshUpstream 且原样返回 401
    const beforeUpstream401 = refreshCalls
    const upstream401Ws = await openRawWs({ port: tunnel.port, path: '/proxy/dsh-fam/ws-upstream-401', origin: base })
    expect(upstream401Ws.status).toBe(401)
    expect(refreshCalls).toBe(beforeUpstream401)

    // 7. 宿主 401 触发 refreshUpstream；重试后仍 401 保留原 401 不吞为 502
    hostRejectAllWs = true
    const host401Ws = await openRawWs({ port: tunnel.port, path: '/proxy/dsh-fam/api/remote.mux', origin: base })
    expect(host401Ws.status).toBe(401)
    expect(refreshCalls).toBe(beforeUpstream401 + 1)
  })

  it('grants clipboard permissions only to exact bound proxyOrigin and denies wildcard ports or sensitive permissions', () => {
    const proxyOrigin = 'http://127.0.0.1:60463'
    expect(isAllowedDesktopPermission('clipboard-write', `${proxyOrigin}/proxy/dsh-fam/`, { proxyOrigin })).toBe(true)
    expect(isAllowedDesktopPermission('clipboard-read', proxyOrigin, { proxyOrigin })).toBe(true)
    expect(isAllowedDesktopPermission('clipboard-sanitized-write', `${proxyOrigin}/proxy/dsh-fam/`, { proxyOrigin })).toBe(true)
    // 不同端口、无 proxyOrigin、非剪贴板权限、外部源一律拒绝
    expect(isAllowedDesktopPermission('clipboard-write', 'http://127.0.0.1:60464/proxy/dsh-fam/', { proxyOrigin })).toBe(false)
    expect(isAllowedDesktopPermission('clipboard-write', `${proxyOrigin}/proxy/dsh-fam/`, { proxyOrigin: null })).toBe(false)
    expect(isAllowedDesktopPermission('media', `${proxyOrigin}/proxy/dsh-fam/`, { proxyOrigin })).toBe(false)
    expect(isAllowedDesktopPermission('notifications', `${proxyOrigin}/proxy/dsh-fam/`, { proxyOrigin })).toBe(false)
    expect(isAllowedDesktopPermission('clipboard-write', 'https://evil.example/', { proxyOrigin })).toBe(false)
    // 主应用 starhive-app://app 保持原有授权
    expect(isAllowedDesktopPermission('clipboard-write', `${DESKTOP_APP_ORIGIN}/`, { proxyOrigin: null })).toBe(true)
  })
})
