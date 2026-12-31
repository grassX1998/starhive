import { randomBytes, scryptSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { connect as netConnect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

import {
  isAllowedProxyTargetUrl,
  webProxyTargetSchema,
  type AdminAuthVerifier,
  type WebProxyTargetInput,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

import { LocalWebAuth } from '../auth/localAuth.js'
import { createMeshWebServer } from '../server.js'
import type { PeerRouter, WebLogger } from '../types.js'
import { MeshUiHub } from '../ui/hub.js'
import type { ProxyAuthCache } from './proxyAuthCache.js'
import {
  filterUpstreamCookies,
  proxyHttpRequest,
  proxyWebSocketUpgrade,
  rewriteCspFrameAncestors,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
  type ResolvedProxyTarget,
} from './reverseProxy.js'

const silentLogger: WebLogger = {
  info() {},
  warn() {},
  error() {},
}

function makeVerifier(password: string): AdminAuthVerifier {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 })
  return {
    rev: 1,
    scheme: 'scrypt-v1',
    salt: salt.toString('base64url'),
    hash: hash.toString('base64url'),
  }
}

function makeRouter(): PeerRouter {
  return {
    selfDeviceId: 'dev-self',
    isOnline: () => false,
    hasCap: () => false,
    hasFeature: () => false,
    hasEnginesV2: () => false,
    currentGen: () => undefined,
    getSummary: () => undefined,
    listSummaries: () => [],
    getLinkMode: () => 'offline',
    request: async () => {
      throw new Error('not implemented')
    },
    startExec: async () => {
      throw new Error('not implemented')
    },
    hasActiveExec: () => false,
    sendTerminalFrame: () => false,
    listProjects: async () => [],
    addProject: async () => {
      throw new Error('not implemented')
    },
    deleteProject: async () => {
      throw new Error('not implemented')
    },
  }
}

interface MockUpstream {
  url: string
  port: number
  lastHeaders: http.IncomingHttpHeaders
  lastWsHeaders: http.IncomingHttpHeaders
  close: () => Promise<void>
}

async function startMockUpstream(name: string): Promise<MockUpstream> {
  let lastHeaders: http.IncomingHttpHeaders = {}
  let lastWsHeaders: http.IncomingHttpHeaders = {}
  const wss = new WebSocketServer({ noServer: true })

  const server = http.createServer((req, res) => {
    lastHeaders = { ...req.headers }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (url.pathname === '/health-auth') {
      const cookie = String(req.headers.cookie ?? '')
      if (cookie.includes(`dsh-auth-${name}=tok-ta`)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<html><body>${name} authenticated</body></html>`)
        return
      }
      res.writeHead(401, {
        'content-type': 'text/html; charset=utf-8',
        'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'; script-src 'self'",
      })
      res.end(`<html><body>${name} login required</body></html>`)
      return
    }

    if (url.pathname === '/login') {
      const token = url.searchParams.get('token')
      res.writeHead(303, {
        location: './',
        'set-cookie': `dsh-auth-${name}=tok-${token ?? 'none'}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
      })
      res.end()
      return
    }

    if (url.pathname === '/abs-redirect') {
      const addr = server.address() as AddressInfo
      res.writeHead(302, {
        location: `http://127.0.0.1:${addr.port}/dashboard?tab=1`,
      })
      res.end()
      return
    }

    if (url.pathname === '/sse') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      res.write(`data: ${name}-chunk-1\n\n`)
      setTimeout(() => {
        res.write(`data: ${name}-chunk-2\n\n`)
        res.end()
      }, 25)
      return
    }

    if (url.pathname === '/echo' && req.method === 'POST') {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            name,
            host: req.headers.host,
            origin: req.headers.origin,
            secFetchSite: req.headers['sec-fetch-site'],
            cookie: req.headers.cookie ?? null,
            authorization: req.headers.authorization ?? null,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      })
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        name,
        path: url.pathname + url.search,
        host: req.headers.host,
        cookie: req.headers.cookie ?? null,
        authorization: req.headers.authorization ?? null,
      }),
    )
  })

  server.on('upgrade', (req, socket, head) => {
    lastWsHeaders = { ...req.headers }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          ws.send(Buffer.concat([Buffer.from(`${name}:`), data as Buffer]))
        } else {
          ws.send(`${name}:${String(data)}`)
        }
      })
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    get lastHeaders() {
      return lastHeaders
    },
    get lastWsHeaders() {
      return lastWsHeaders
    },
    close: async () => {
      for (const client of wss.clients) client.terminate()
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

describe('web-server reverse proxy & SSRF hardening', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['http://127.0.0.1:3080', true],
    ['http://localhost:3080', true],
    ['http://100.64.0.5:3080', true],
    ['http://100.127.255.254:3080', true],
    ['http://10.0.0.8:3080', true],
    ['http://172.16.5.2:3080', true],
    ['http://192.168.1.9:3080', true],
    ['http://[::1]:3080', true],
    ['http://[fd7a:115c:a1e0::5]:3080', true],
    ['http://169.254.169.254/latest/meta-data', false],
    ['http://0.0.0.0:3080', false],
    ['http://8.8.8.8:80', false],
    ['https://example.com', false],
    ['http://[fe80::1]:3080', false],
    ['http://user:pass@127.0.0.1:3080', false],
    ['file:///etc/passwd', false],
  ])('validates SSRF allowlist for %s -> %s', (targetUrl, expected) => {
    expect(isAllowedProxyTargetUrl(targetUrl)).toBe(expected)
    const parsed = webProxyTargetSchema.safeParse({
      id: 'dsh-test',
      label: 'Test',
      kind: 'dsh',
      targetUrl,
    })
    expect(parsed.success).toBe(expected)
  })

  it('filters Starhive credentials, isolates Set-Cookie paths and rewrites security headers', () => {
    expect(
      filterUpstreamCookies(
        'starhive_session=secret; starhive_desktop_session=desk; dsh-auth-abc=123; other=foo',
        'dsh',
      ),
    ).toBe('dsh-auth-abc=123')
    expect(
      filterUpstreamCookies('starhive_session=secret; other=foo', 'generic'),
    ).toBe('other=foo')

    expect(
      rewriteSetCookieHeader('dsh-auth-a=val; Path=/; HttpOnly; SameSite=Strict', '/proxy/mba/', true),
    ).toBe('dsh-auth-a=val; Path=/proxy/mba/; HttpOnly; SameSite=Strict; Secure')

    expect(
      rewriteCspFrameAncestors("default-src 'self'; frame-ancestors 'none'; img-src *"),
    ).toBe("default-src 'self';frame-ancestors 'self'; img-src *")

    const upstream = new URL('http://100.64.0.5:3080')
    expect(rewriteLocationHeader('./', upstream, '/proxy/mba/')).toBe('./')
    expect(rewriteLocationHeader('http://100.64.0.5:3080/app?x=1', upstream, '/proxy/mba/')).toBe(
      '/proxy/mba/app?x=1',
    )
    expect(rewriteLocationHeader('/settings', upstream, '/proxy/mba/')).toBe('/proxy/mba/settings')
  })

  it('proxies HTTP, SSE, WebSocket, isolates dual-instance cookies and enforces auth', async () => {
    const upA = await startMockUpstream('mba')
    const upB = await startMockUpstream('fam')
    closers.push(upA.close, upB.close)

    const webDir = mkdtempSync(join(tmpdir(), 'starhive-proxy-test-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const auth = new LocalWebAuth({ getVerifier: () => makeVerifier('admin-pass-123') })
    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger })
    const targets: WebProxyTargetInput[] = [
      { id: 'dsh-mba', label: 'mba-m4', kind: 'dsh', targetUrl: upA.url, healthPath: '/health-auth' },
      { id: 'dsh-fam', label: 'GRASS-FAM', kind: 'dsh', targetUrl: upB.url, healthPath: '/' },
      { id: 'dsh-dead', label: 'Offline', kind: 'dsh', targetUrl: 'http://127.0.0.1:1', healthPath: '/' },
    ]

    const server = createMeshWebServer({
      webDir,
      version: '0.1.0-test',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getProxyTargets: () => targets,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)
    const base = `http://127.0.0.1:${port}`

    // 1. 未登录一律 401
    expect((await fetch(`${base}/api/proxy/targets`)).status).toBe(401)
    expect((await fetch(`${base}/proxy/dsh-mba/`)).status).toBe(401)

    // 登录获取 starhive_session cookie
    const loginRes = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: base,
      },
      body: JSON.stringify({ token: 'admin-pass-123' }),
    })
    expect(loginRes.status).toBe(200)
    const sessionCookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(sessionCookie).toContain('starhive_session=')

    // 2. GET /api/proxy/targets 不泄露 targetUrl
    const targetsRes = await fetch(`${base}/api/proxy/targets`, {
      headers: { cookie: sessionCookie },
    })
    expect(targetsRes.status).toBe(200)
    const targetsBody = (await targetsRes.json()) as { targets: Array<Record<string, unknown>> }
    expect(targetsBody.targets).toHaveLength(3)
    expect(targetsBody.targets[0]).toEqual({
      id: 'dsh-mba',
      label: 'mba-m4',
      kind: 'dsh',
      mountPath: '/proxy/dsh-mba/',
      autoAuth: true,
      order: 0,
      embedMode: 'iframe',
      source: 'local',
      resolved: true,
    })
    expect(targetsBody.targets[0]).not.toHaveProperty('targetUrl')
    expect(targetsBody.targets[0]).not.toHaveProperty('deviceId')
    expect(targetsBody.targets[0]).not.toHaveProperty('dshHome')
    expect(targetsBody.targets[0]).not.toHaveProperty('auth')

    // 3. 健康探活：401 -> online + authRequired，携带 dsh-auth-* 后 -> authRequired: false（同时剥离 starhive_*），200 -> online，不可达 -> offline
    const healthA = await (
      await fetch(`${base}/api/proxy/targets/dsh-mba/health`, { headers: { cookie: sessionCookie } })
    ).json()
    expect(healthA).toMatchObject({ id: 'dsh-mba', online: true, statusCode: 401, authRequired: true })

    const healthAAuth = await (
      await fetch(`${base}/api/proxy/targets/dsh-mba/health`, {
        headers: { cookie: `${sessionCookie}; starhive_desktop_session=desk; dsh-auth-mba=tok-ta; other=drop` },
      })
    ).json()
    expect(healthAAuth).toMatchObject({ id: 'dsh-mba', online: true, statusCode: 200, authRequired: false })
    expect(upA.lastHeaders.cookie).toBe('dsh-auth-mba=tok-ta')

    const healthB = await (
      await fetch(`${base}/api/proxy/targets/dsh-fam/health`, { headers: { cookie: sessionCookie } })
    ).json()
    expect(healthB).toMatchObject({ id: 'dsh-fam', online: true, statusCode: 200, authRequired: false })

    const healthDead = await (
      await fetch(`${base}/api/proxy/targets/dsh-dead/health`, { headers: { cookie: sessionCookie } })
    ).json()
    expect(healthDead).toMatchObject({ id: 'dsh-dead', online: false })

    expect(
      (await fetch(`${base}/api/proxy/targets/nonexistent/health`, { headers: { cookie: sessionCookie } }))
        .status,
    ).toBe(404)

    // 4. 无尾斜杠 308 补斜杠
    const slashRes = await fetch(`${base}/proxy/dsh-mba?token=abc`, {
      headers: { cookie: sessionCookie },
      redirect: 'manual',
    })
    expect(slashRes.status).toBe(308)
    expect(slashRes.headers.get('location')).toBe('/proxy/dsh-mba/?token=abc')

    // 5. 401 防嵌头改写（仅 /proxy/<id>/*）
    const authPageRes = await fetch(`${base}/proxy/dsh-mba/health-auth`, {
      headers: { cookie: sessionCookie },
    })
    expect(authPageRes.status).toBe(401)
    expect(authPageRes.headers.get('x-frame-options')).toBe('SAMEORIGIN')
    expect(authPageRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    expect(authPageRes.headers.get('content-security-policy')).not.toContain("frame-ancestors 'none'")

    // 6. 双实例 Set-Cookie Path 隔离 + 303 Location 保持相对 + 绝对 Location 重写
    const loginA = await fetch(`${base}/proxy/dsh-mba/login?token=ta`, {
      headers: { cookie: sessionCookie },
      redirect: 'manual',
    })
    expect(loginA.status).toBe(303)
    expect(loginA.headers.get('location')).toBe('./')
    expect(loginA.headers.get('set-cookie')).toContain('Path=/proxy/dsh-mba/')

    const loginB = await fetch(`${base}/proxy/dsh-fam/login?token=tb`, {
      headers: { cookie: sessionCookie },
      redirect: 'manual',
    })
    expect(loginB.status).toBe(303)
    expect(loginB.headers.get('set-cookie')).toContain('Path=/proxy/dsh-fam/')

    const absRedir = await fetch(`${base}/proxy/dsh-mba/abs-redirect`, {
      headers: { cookie: sessionCookie },
      redirect: 'manual',
    })
    expect(absRedir.status).toBe(302)
    expect(absRedir.headers.get('location')).toBe('/proxy/dsh-mba/dashboard?tab=1')

    // 7. POST 请求：Host/Origin/Sec-Fetch-Site 重写 + 强制剥离 starhive_session / Authorization + 仅透传 dsh-auth-*
    const postRes = await fetch(`${base}/proxy/dsh-mba/echo`, {
      method: 'POST',
      headers: {
        origin: base,
        cookie: `${sessionCookie}; starhive_desktop_session=desk; dsh-auth-mba=tok-ta; random_cookie=dropme`,
        authorization: 'Bearer should-not-leak',
        'content-type': 'text/plain',
      },
      body: 'hello-dsh',
    })
    expect(postRes.status).toBe(200)
    const echoed = (await postRes.json()) as Record<string, unknown>
    expect(echoed).toEqual({
      name: 'mba',
      host: `127.0.0.1:${upA.port}`,
      origin: upA.url,
      secFetchSite: 'same-origin',
      cookie: 'dsh-auth-mba=tok-ta',
      authorization: null,
      body: 'hello-dsh',
    })

    // 8. SSE 流式无缓冲透传
    const sseRes = await fetch(`${base}/proxy/dsh-fam/sse`, {
      headers: { cookie: sessionCookie },
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no')
    expect(await sseRes.text()).toBe('data: fam-chunk-1\n\ndata: fam-chunk-2\n\n')

    // 9. WebSocket 双向透传 + 剥离 Starhive Cookie + 跨源拦截
    const wsBlocked = await new Promise<number>(resolve => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/proxy/dsh-mba/api/remote.mux`, {
        headers: { origin: 'http://evil.example', cookie: sessionCookie },
      })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
    })
    expect(wsBlocked).toBe(403)

    const wsEcho = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/proxy/dsh-mba/api/remote.mux`, {
        headers: {
          origin: base,
          cookie: `${sessionCookie}; dsh-auth-mba=tok-ta`,
          authorization: 'Bearer leak',
        },
      })
      ws.on('open', () => ws.send('ping-mux'))
      ws.on('message', data => {
        ws.close()
        resolve(String(data))
      })
      ws.on('error', reject)
    })
    expect(wsEcho).toBe('mba:ping-mux')
    expect(upA.lastWsHeaders.host).toBe(`127.0.0.1:${upA.port}`)
    expect(upA.lastWsHeaders.cookie).toBe('dsh-auth-mba=tok-ta')
    expect(upA.lastWsHeaders.authorization).toBeUndefined()
  })

  it('forwards compression & cache negotiation headers, keeps SSE identity, invalidates cache on POST 401, and handles WS timeout/401 marker', async () => {
    const rawBundle = 'export const plugin = ' + JSON.stringify('x'.repeat(32_000)) + ';\n'
    const gzBundle = gzipSync(Buffer.from(rawBundle, 'utf8'))
    let postCount = 0
    let lastBundleReqHeaders: http.IncomingHttpHeaders = {}
    let lastSseReqHeaders: http.IncomingHttpHeaders = {}

    const upstreamSrv = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/plugins/bundle.js') {
        lastBundleReqHeaders = { ...req.headers }
        if (req.headers['if-none-match'] === '"rev-42"') {
          res.writeHead(304, { etag: '"rev-42"', 'cache-control': 'public, max-age=31536000' })
          res.end()
          return
        }
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'content-encoding': 'gzip',
          vary: 'Accept-Encoding',
          etag: '"rev-42"',
          'last-modified': 'Mon, 21 Dec 2026 00:00:00 GMT',
          'cache-control': 'public, max-age=31536000',
        })
        res.end(gzBundle)
        return
      }
      if (url.pathname === '/events') {
        lastSseReqHeaders = { ...req.headers }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.end('data: ok\n\n')
        return
      }
      if (url.pathname === '/mutate' && req.method === 'POST') {
        postCount += 1
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'expired' }))
        return
      }
      res.writeHead(200)
      res.end('ok')
    })

    const hangSockets = new Set<import('node:stream').Duplex>()
    upstreamSrv.on('upgrade', (req, socket) => {
      if (req.url === '/ws-hang') {
        hangSockets.add(socket)
        socket.once('close', () => hangSockets.delete(socket))
        socket.once('error', () => hangSockets.delete(socket))
        return // intentionally hang to test handshake timeout
      }
      if (req.url === '/ws-401') {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      socket.destroy()
    })

    await new Promise<void>(r => upstreamSrv.listen(0, '127.0.0.1', r))
    const upPort = (upstreamSrv.address() as AddressInfo).port
    closers.push(async () => {
      for (const s of hangSockets) s.destroy()
      hangSockets.clear()
      upstreamSrv.closeAllConnections()
      await new Promise<void>(r => upstreamSrv.close(() => r()))
    })

    const target: ResolvedProxyTarget = {
      config: webProxyTargetSchema.parse({
        id: 'dsh-comp',
        label: 'Comp',
        kind: 'dsh',
        targetUrl: `http://127.0.0.1:${upPort}`,
        healthPath: '/',
      }),
      upstream: new URL(`http://127.0.0.1:${upPort}`),
      mountPath: '/proxy/dsh-comp/',
      source: 'local',
      resolved: true,
    }

    const invalidate = vi.fn()
    const getCookie = vi.fn(async () => 'dsh-auth-comp=tok-1')
    const fakeAuthCache = { invalidate, getCookie } as unknown as ProxyAuthCache

    const proxySrv = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      void proxyHttpRequest(req, res, target, u.pathname, u.search, false, silentLogger, fakeAuthCache)
    })
    proxySrv.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      void proxyWebSocketUpgrade(req, socket, head, target, u.pathname, u.search, false, silentLogger, fakeAuthCache, 120)
    })
    await new Promise<void>(r => proxySrv.listen(0, '127.0.0.1', r))
    const proxyPort = (proxySrv.address() as AddressInfo).port
    closers.push(async () => {
      proxySrv.closeAllConnections()
      await new Promise<void>(r => proxySrv.close(() => r()))
    })

    const rawRequest = (path: string, opts: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string } = {}) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port: proxyPort, path, method: opts.method ?? 'GET', headers: opts.headers },
          res => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
          },
        )
        req.on('error', reject)
        if (opts.body) req.write(opts.body)
        req.end()
      })

    // 1. 普通静态 bundle 透传 Accept-Encoding / Content-Encoding / Vary / ETag / Last-Modified / Cache-Control
    const gzRes = await rawRequest('/plugins/bundle.js?rev=42', {
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    })
    expect(gzRes.status).toBe(200)
    expect(lastBundleReqHeaders['accept-encoding']).toBe('gzip, deflate, br')
    expect(gzRes.headers['content-encoding']).toBe('gzip')
    expect(gzRes.headers.vary).toBe('Accept-Encoding')
    expect(gzRes.headers.etag).toBe('"rev-42"')
    expect(gzRes.headers['last-modified']).toBe('Mon, 21 Dec 2026 00:00:00 GMT')
    expect(gzRes.headers['cache-control']).toBe('public, max-age=31536000')
    expect(gunzipSync(gzRes.body).toString('utf8')).toBe(rawBundle)

    // 2. If-None-Match / If-Modified-Since 透传并返回 304
    const notModRes = await rawRequest('/plugins/bundle.js?rev=42', {
      headers: { 'if-none-match': '"rev-42"', 'if-modified-since': 'Mon, 21 Dec 2026 00:00:00 GMT' },
    })
    expect(notModRes.status).toBe(304)
    expect(lastBundleReqHeaders['if-none-match']).toBe('"rev-42"')
    expect(lastBundleReqHeaders['if-modified-since']).toBe('Mon, 21 Dec 2026 00:00:00 GMT')

    // 3. SSE 请求仍保持 accept-encoding: identity
    const sseRes = await rawRequest('/events', {
      headers: { accept: 'text/event-stream', 'accept-encoding': 'gzip, deflate' },
    })
    expect(sseRes.status).toBe(200)
    expect(lastSseReqHeaders['accept-encoding']).toBe('identity')

    // 4. 非幂等 POST 遇上游 401：失效缓存但不重放 POST
    const postRes = await rawRequest('/mutate', { method: 'POST', body: '{"a":1}' })
    expect(postRes.status).toBe(401)
    expect(postCount).toBe(1)
    expect(invalidate).toHaveBeenCalledWith('dsh-comp')

    // 5. WS 上游握手超时 -> 504；上游 401 -> 携带 X-Starhive-Proxy-Upstream: 1 标识头
    const rawWsReq = (path: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port: proxyPort })
        let data = ''
        sock.once('connect', () => {
          sock.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${proxyPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          )
        })
        sock.on('data', chunk => {
          data += chunk.toString('latin1')
        })
        sock.once('end', () => resolve(data))
        sock.once('error', reject)
      })

    expect(await rawWsReq('/ws-hang')).toContain('HTTP/1.1 504 Gateway Timeout')
    const ws401 = await rawWsReq('/ws-401')
    expect(ws401).toContain('HTTP/1.1 401 Unauthorized')
    expect(ws401).toContain('X-Starhive-Proxy-Upstream: 1')
  })

  it('handles 401 refresh window errors, client abort, upstream RST, and old stream destruction without unhandled errors', async () => {
    const uncaught: Error[] = []
    const onUncaught = (err: Error): void => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)
    closers.push(async () => {
      process.off('uncaughtException', onUncaught)
    })

    const setupScenario = async () => {
      let firstUpstreamRes: http.ServerResponse | undefined
      let firstUpstreamClosed = false
      let resolveFirstClosed!: () => void
      const firstClosedPromise = new Promise<void>(r => {
        resolveFirstClosed = r
      })
      let resolveRefreshStarted!: () => void
      const refreshStartedPromise = new Promise<void>(r => {
        resolveRefreshStarted = r
      })
      let resolveRefresh!: (cookie: string | undefined) => void
      let rejectRefresh!: (err: Error) => void
      const refreshPromise = new Promise<string | undefined>((resolve, reject) => {
        resolveRefresh = resolve
        rejectRefresh = reject
      })
      let proxyFinished = false
      let resolveProxyFinished!: () => void
      const proxyFinishedPromise = new Promise<void>(r => {
        resolveProxyFinished = r
      })

      const upstreamSrv = http.createServer((req, res) => {
        if (String(req.headers.cookie ?? '').includes('dsh-auth-retry=tok-fresh')) {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end('refreshed-ok')
          return
        }
        firstUpstreamRes = res
        res.on('close', () => {
          firstUpstreamClosed = true
          resolveFirstClosed()
        })
        // 发送 401 响应头并保持 body 未结束，以便在刷新窗口内验证 abort / RST / destroy 行为
        res.writeHead(401, { 'content-type': 'text/plain' })
        res.flushHeaders()
      })
      await new Promise<void>(r => upstreamSrv.listen(0, '127.0.0.1', r))
      const upPort = (upstreamSrv.address() as AddressInfo).port
      closers.push(async () => {
        upstreamSrv.closeAllConnections()
        await new Promise<void>(r => upstreamSrv.close(() => r()))
      })

      const target: ResolvedProxyTarget = {
        config: webProxyTargetSchema.parse({
          id: 'dsh-retry',
          label: 'Retry',
          kind: 'dsh',
          targetUrl: `http://127.0.0.1:${upPort}`,
          healthPath: '/',
        }),
        upstream: new URL(`http://127.0.0.1:${upPort}`),
        mountPath: '/proxy/dsh-retry/',
        source: 'local',
        resolved: true,
      }

      const fakeAuthCache = {
        invalidate: vi.fn(),
        getCookie: vi.fn(async (_t: ResolvedProxyTarget, opts?: { forceRefresh?: boolean }) => {
          if (opts?.forceRefresh) {
            resolveRefreshStarted()
            return refreshPromise
          }
          return 'dsh-auth-retry=tok-stale'
        }),
      } as unknown as ProxyAuthCache

      const proxySrv = http.createServer((req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1')
        void proxyHttpRequest(req, res, target, u.pathname, u.search, false, silentLogger, fakeAuthCache).finally(() => {
          proxyFinished = true
          resolveProxyFinished()
        })
      })
      await new Promise<void>(r => proxySrv.listen(0, '127.0.0.1', r))
      const proxyPort = (proxySrv.address() as AddressInfo).port
      closers.push(async () => {
        proxySrv.closeAllConnections()
        await new Promise<void>(r => proxySrv.close(() => r()))
      })

      return {
        proxyPort,
        getFirstUpstreamRes: () => firstUpstreamRes,
        isFirstClosed: () => firstUpstreamClosed,
        isProxyFinished: () => proxyFinished,
        firstClosedPromise,
        refreshStartedPromise,
        proxyFinishedPromise,
        resolveRefresh: (v: string | undefined) => resolveRefresh(v),
        rejectRefresh: (e: Error) => rejectRefresh(e),
      }
    }

    // 1. 401 刷新挂起期间客户端主动 abort：无未捕获错误且旧上游流立即销毁
    {
      const s = await setupScenario()
      const clientReq = http.request({ hostname: '127.0.0.1', port: s.proxyPort, path: '/data', method: 'GET' })
      clientReq.on('error', () => {})
      clientReq.end()

      await s.refreshStartedPromise
      clientReq.destroy()

      await Promise.all([s.firstClosedPromise, s.proxyFinishedPromise])
      expect(s.isFirstClosed()).toBe(true)
      expect(s.isProxyFinished()).toBe(true)

      s.resolveRefresh('dsh-auth-retry=tok-fresh')
      await new Promise(r => setTimeout(r, 30))
      expect(uncaught).toEqual([])
    }

    // 2. 401 刷新挂起期间上游强制 RST 后刷新成功：无未捕获错误且重试返回 200
    {
      const s = await setupScenario()
      const resPromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: s.proxyPort, path: '/data', method: 'GET' }, res => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        })
        req.on('error', reject)
        req.end()
      })

      await s.refreshStartedPromise
      s.getFirstUpstreamRes()?.socket?.destroy()
      await s.firstClosedPromise
      await new Promise(r => setTimeout(r, 20))
      s.resolveRefresh('dsh-auth-retry=tok-fresh')

      const result = await resPromise
      await s.proxyFinishedPromise
      expect(result).toEqual({ status: 200, body: 'refreshed-ok' })
      expect(uncaught).toEqual([])
    }

    // 3. 401 刷新挂起期间上游强制 RST 后刷新失败（回退透传损坏流）：无未捕获错误且干净终止不挂死
    for (const mode of ['undefined', 'reject'] as const) {
      const s = await setupScenario()
      const clientDone = new Promise<string>(resolve => {
        const req = http.request({ hostname: '127.0.0.1', port: s.proxyPort, path: '/data', method: 'GET' }, res => {
          res.on('end', () => resolve('ended'))
          res.on('close', () => resolve('closed'))
          res.resume()
        })
        req.on('error', () => resolve('error'))
        req.end()
      })

      await s.refreshStartedPromise
      s.getFirstUpstreamRes()?.socket?.destroy()
      await s.firstClosedPromise
      await new Promise(r => setTimeout(r, 20))
      if (mode === 'undefined') {
        s.resolveRefresh(undefined)
      } else {
        s.rejectRefresh(new Error('auth refresh failed'))
      }

      const [clientOutcome] = await Promise.all([clientDone, s.proxyFinishedPromise])
      expect(['error', 'closed']).toContain(clientOutcome)
      expect(s.isProxyFinished()).toBe(true)
      expect(uncaught).toEqual([])
    }

    // 4. 401 刷新成功重发请求时旧 401 流立即 destroy 释放，不依赖旧流自行结束
    {
      const s = await setupScenario()
      const resPromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: s.proxyPort, path: '/data', method: 'GET' }, res => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        })
        req.on('error', reject)
        req.end()
      })

      await s.refreshStartedPromise
      s.resolveRefresh('dsh-auth-retry=tok-fresh')

      const [result] = await Promise.all([resPromise, s.firstClosedPromise, s.proxyFinishedPromise])
      expect(result).toEqual({ status: 200, body: 'refreshed-ok' })
      expect(s.isFirstClosed()).toBe(true)
      expect(uncaught).toEqual([])
    }
  })
})
