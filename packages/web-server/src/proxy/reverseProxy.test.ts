import { randomBytes, scryptSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  isAllowedProxyTargetUrl,
  webProxyTargetSchema,
  type AdminAuthVerifier,
  type WebProxyTarget,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

import { LocalWebAuth } from '../auth/localAuth.js'
import { createMeshWebServer } from '../server.js'
import type { PeerRouter, WebLogger } from '../types.js'
import { MeshUiHub } from '../ui/hub.js'
import {
  filterUpstreamCookies,
  rewriteCspFrameAncestors,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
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
    const targets: WebProxyTarget[] = [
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
})
