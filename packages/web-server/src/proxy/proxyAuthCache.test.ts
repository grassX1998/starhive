import { createHash, createHmac, randomBytes, scryptSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  effectiveProxyTargetAuth,
  type AdminAuthVerifier,
  type DeviceSummary,
  type ProxyIssueUpstreamAuthResponse,
  type WebProxyTargetInput,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

import { LocalWebAuth } from '../auth/localAuth.js'
import { createMeshWebServer } from '../server.js'
import type { PeerRouter, WebLogger } from '../types.js'
import { MeshUiHub } from '../ui/hub.js'
import {
  ProxyAuthCache,
  computeDshAuthority,
  resolveProxyAuthDeviceId,
} from './proxyAuthCache.js'

const silentLogger: WebLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
}

function encodeBase64Url(buf: Buffer): string {
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function decodeBase64Url(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return undefined
  const padding = '='.repeat((4 - (value.length % 4)) % 4)
  const decoded = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64')
  return encodeBase64Url(decoded) === value ? decoded : undefined
}

function makeVerifier(token: string): AdminAuthVerifier {
  const salt = randomBytes(16)
  const hash = scryptSync(token, salt, 32, { N: 16384, r: 8, p: 1 })
  return {
    scheme: 'scrypt-v1',
    salt: salt.toString('base64url'),
    hash: hash.toString('base64url'),
    rev: 1,
  }
}

function signDshCookie(
  authority: string,
  secret: Buffer,
  nowMs = Date.now(),
  ttlMs = 15 * 60 * 1000,
): ProxyIssueUpstreamAuthResponse {
  const cookieName = `dsh-auth-${encodeBase64Url(createHash('sha256').update(authority).digest())}`
  const payload = {
    version: 1,
    authority,
    issuedAt: nowMs,
    expiresAt: nowMs + ttlMs,
    nonce: encodeBase64Url(createHash('sha256').update(`test-nonce:${authority}`).digest().subarray(0, 16)),
  }
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const sig = encodeBase64Url(createHmac('sha256', secret).update(body).digest())
  return {
    cookieName,
    cookieValue: `v1.${body}.${sig}`,
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
  }
}

function makeDeviceSummary(overrides: Partial<DeviceSummary> & { deviceId: string }): DeviceSummary {
  return {
    hostname: overrides.deviceId,
    os: 'linux',
    arch: 'x64',
    version: '0.1.0',
    status: 'online',
    caps: [],
    lastSeenAt: new Date().toISOString(),
    ...overrides,
  }
}

function makeRouter(opts?: {
  selfDeviceId?: string
  summaries?: DeviceSummary[]
  onlineIds?: Set<string>
  onRequest?: PeerRouter['request']
}): PeerRouter {
  const summaries = opts?.summaries ?? []
  const onlineIds = opts?.onlineIds ?? new Set(summaries.filter(s => s.status === 'online').map(s => s.deviceId))
  return {
    selfDeviceId: opts?.selfDeviceId ?? 'dev-local',
    isOnline: id => onlineIds.has(id),
    hasCap: () => false,
    hasFeature: () => true,
    hasEnginesV2: () => false,
    currentGen: () => 1,
    getSummary: id => summaries.find(s => s.deviceId === id),
    listSummaries: () => summaries,
    getLinkMode: id => (id === (opts?.selfDeviceId ?? 'dev-local') ? 'local' : onlineIds.has(id) ? 'direct' : 'offline'),
    request: opts?.onRequest ?? (async () => ({}) as never),
    startExec: async () => {},
    hasActiveExec: () => false,
    sendTerminalFrame: () => false,
    listProjects: async () => [],
    addProject: async () => {
      throw new Error('not implemented')
    },
    deleteProject: async () => {},
  }
}

async function startStrictDshUpstream(initialSecret: Buffer): Promise<{
  url: string
  authority: string
  rotateSecret: (next: Buffer) => void
  close: () => Promise<void>
}> {
  let activeSecret = initialSecret
  const wss = new WebSocketServer({ noServer: true })

  let authority = ''
  const isAuthorized = (cookieHeader: string | undefined): boolean => {
    if (!cookieHeader) return false
    const expectedName = `dsh-auth-${encodeBase64Url(createHash('sha256').update(authority).digest())}`
    for (const seg of cookieHeader.split(';')) {
      const idx = seg.indexOf('=')
      if (idx <= 0) continue
      if (seg.slice(0, idx).trim() !== expectedName) continue
      const val = seg.slice(idx + 1).trim()
      const parts = val.split('.')
      if (parts.length !== 3 || parts[0] !== 'v1') continue
      const expectedSig = encodeBase64Url(createHmac('sha256', activeSecret).update(parts[1]!).digest())
      if (parts[2] !== expectedSig) continue
      const bodyBuf = decodeBase64Url(parts[1]!)
      if (bodyBuf === undefined) continue
      let decoded: {
        version?: unknown
        authority?: unknown
        issuedAt?: unknown
        expiresAt?: unknown
        nonce?: unknown
      }
      try {
        decoded = JSON.parse(bodyBuf.toString('utf8')) as typeof decoded
      } catch {
        continue
      }
      const nowMs = Date.now()
      if (decoded.version !== 1 || decoded.authority !== authority) continue
      if (
        typeof decoded.issuedAt !== 'number' ||
        typeof decoded.expiresAt !== 'number' ||
        !Number.isFinite(decoded.issuedAt) ||
        !Number.isFinite(decoded.expiresAt) ||
        decoded.issuedAt > nowMs ||
        decoded.expiresAt <= nowMs ||
        decoded.expiresAt - decoded.issuedAt > 30 * 24 * 60 * 60 * 1000
      ) {
        continue
      }
      if (typeof decoded.nonce !== 'string') continue
      if (decodeBase64Url(decoded.nonce)?.byteLength !== 16) continue
      return true
    }
    return false
  }

  const server = http.createServer((req, res) => {
    if (!isAuthorized(req.headers.cookie)) {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('dsh web authentication required\n')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><body>dsh-console-ok</body></html>')
  })

  server.on('upgrade', (req, socket, head) => {
    if (!isAuthorized(req.headers.cookie)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', msg => ws.send(`dsh-ws:${msg.toString()}`))
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  authority = `127.0.0.1:${addr.port}`

  return {
    url: `http://${authority}`,
    authority,
    rotateSecret: next => {
      activeSecret = next
    },
    close: async () => {
      for (const c of wss.clients) c.terminate()
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

describe('ProxyAuthCache & DSH auto-auth end-to-end', () => {
  const closers: Array<() => Promise<void>> = []
  const temps: string[] = []

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) {
      await close()
    }
    for (const dir of temps.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults kind=dsh to dsh-broker, supports explicit none, and resolves local/remote peers by IP', () => {
    expect(effectiveProxyTargetAuth({ kind: 'dsh' })).toEqual({ type: 'dsh-broker' })
    expect(effectiveProxyTargetAuth({ kind: 'dsh', auth: { type: 'none' } })).toEqual({ type: 'none' })
    expect(effectiveProxyTargetAuth({ kind: 'generic' })).toEqual({ type: 'none' })

    const router = makeRouter({
      selfDeviceId: 'dev-mba',
      summaries: [
        makeDeviceSummary({ deviceId: 'dev-mba', tailnet: { ip: '100.64.0.5', name: 'mba-m4' }, linkMode: 'local' }),
        makeDeviceSummary({ deviceId: 'dev-fam', tailnet: { ip: '100.64.0.10', name: 'grass-fam' }, linkMode: 'direct' }),
        makeDeviceSummary({ deviceId: 'dev-off', tailnet: { ip: '100.64.0.20', name: 'offline-node' }, status: 'offline' }),
      ],
    })

    // 本机回环 -> selfDeviceId
    expect(
      resolveProxyAuthDeviceId(
        {
          config: { id: 'local', label: 'Local', kind: 'dsh', targetUrl: 'http://127.0.0.1:3080', healthPath: '/' },
          upstream: new URL('http://127.0.0.1:3080'),
        },
        router,
        ['100.64.0.5'],
      ),
    ).toBe('dev-mba')

    // 本机网卡 Tailnet IP -> selfDeviceId
    expect(
      resolveProxyAuthDeviceId(
        {
          config: { id: 'mba', label: 'MBA', kind: 'dsh', targetUrl: 'http://100.64.0.5:3080', healthPath: '/' },
          upstream: new URL('http://100.64.0.5:3080'),
        },
        router,
        ['100.64.0.5'],
      ),
    ).toBe('dev-mba')

    // 远端在线 Peer Tailnet IP -> 远端 deviceId
    expect(
      resolveProxyAuthDeviceId(
        {
          config: { id: 'fam', label: 'FAM', kind: 'dsh', targetUrl: 'http://100.64.0.10:3080', healthPath: '/' },
          upstream: new URL('http://100.64.0.10:3080'),
        },
        router,
        ['100.64.0.5'],
      ),
    ).toBe('dev-fam')

    // 远端离线 Peer -> undefined
    expect(
      resolveProxyAuthDeviceId(
        {
          config: { id: 'off', label: 'OFF', kind: 'dsh', targetUrl: 'http://100.64.0.20:3080', healthPath: '/' },
          upstream: new URL('http://100.64.0.20:3080'),
        },
        router,
        ['100.64.0.5'],
      ),
    ).toBeUndefined()

    // 显式 deviceId 优先
    expect(
      resolveProxyAuthDeviceId(
        {
          config: {
            id: 'explicit',
            label: 'Explicit',
            kind: 'dsh',
            targetUrl: 'http://127.0.0.1:3080',
            healthPath: '/',
            auth: { type: 'dsh-broker', deviceId: 'dev-fam' },
          },
          upstream: new URL('http://127.0.0.1:3080'),
        },
        router,
        ['100.64.0.5'],
      ),
    ).toBe('dev-fam')

    expect(computeDshAuthority(new URL('http://100.64.0.5:3080/x'))).toBe('100.64.0.5:3080')
    expect(computeDshAuthority(new URL('https://100.64.0.5:3443/x'))).toBe('https://100.64.0.5:3443')
  })

  it('deduplicates concurrent RPCs, refreshes ahead of expiry, and degrades silently on failure', async () => {
    let now = 1_760_000_000_000
    const secret = randomBytes(32)
    let rpcCalls = 0
    const logLines: string[] = []

    const router = makeRouter({
      selfDeviceId: 'dev-mba',
      summaries: [makeDeviceSummary({ deviceId: 'dev-mba', tailnet: { ip: '100.64.0.5', name: 'mba-m4' }, linkMode: 'local' })],
      onRequest: async (_devId, op, body) => {
        expect(op).toBe('proxy.issueUpstreamAuth')
        rpcCalls += 1
        await new Promise(r => setTimeout(r, 15))
        return signDshCookie((body as { authority: string }).authority, secret, now, 15 * 60 * 1000) as never
      },
    })

    const cache = new ProxyAuthCache({
      router,
      logger: {
        info: m => logLines.push(m),
        warn: m => logLines.push(m),
        error: m => logLines.push(m),
        debug: m => logLines.push(m),
      },
      nowMs: () => now,
      refreshAheadMs: 60_000,
      localAddresses: ['100.64.0.5'],
    })

    const target = {
      config: { id: 'dsh-mba', label: 'MBA', kind: 'dsh' as const, targetUrl: 'http://100.64.0.5:3080', healthPath: '/' },
      upstream: new URL('http://100.64.0.5:3080'),
    }

    // 10 并发仅触发 1 次 RPC
    const results = await Promise.all(Array.from({ length: 10 }, () => cache.getCookie(target)))
    expect(rpcCalls).toBe(1)
    expect(new Set(results).size).toBe(1)
    const firstCookie = results[0]!
    expect(firstCookie).toContain('dsh-auth-')

    // 缓存命中不重复请求
    expect(await cache.getCookie(target)).toBe(firstCookie)
    expect(rpcCalls).toBe(1)

    // 进入提前 60s 静默刷新窗口：立即返回旧值并后台触发第 2 次 RPC
    now += 14 * 60 * 1000 + 10_000
    expect(await cache.getCookie(target)).toBe(firstCookie)
    await new Promise(r => setTimeout(r, 40))
    expect(rpcCalls).toBe(2)
    const refreshedCookie = await cache.getCookie(target)
    expect(refreshedCookie).not.toBe(firstCookie)

    // 日志绝不泄露 cookie 值
    expect(logLines.join('\n')).not.toContain('v1.')
  })

  it('auto-injects cookies across HTTP/WS/Health without Set-Cookie leak, self-heals on 401 rotation, and falls back when issuing fails', async () => {
    let secret = randomBytes(32)
    let shouldFailIssue = false
    const rpcSpy = vi.fn(async (_devId: string, op: string, body: unknown) => {
      if (op !== 'proxy.issueUpstreamAuth') return {} as never
      if (shouldFailIssue) throw new Error('credentials missing')
      return signDshCookie((body as { authority: string }).authority, secret) as never
    })

    const upstream = await startStrictDshUpstream(secret)
    closers.push(upstream.close)

    const webDir = mkdtempSync(join(tmpdir(), 'starhive-auto-auth-web-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const auth = new LocalWebAuth({ getVerifier: () => makeVerifier('admin-pass-123') })
    const router = makeRouter({
      selfDeviceId: 'dev-local',
      summaries: [makeDeviceSummary({ deviceId: 'dev-local', linkMode: 'local' })],
      onRequest: rpcSpy as unknown as PeerRouter['request'],
    })
    const uiHub = new MeshUiHub({ router, logger: silentLogger })
    const targets: WebProxyTargetInput[] = [
      { id: 'dsh-auto', label: 'DSH Auto', kind: 'dsh', targetUrl: upstream.url, healthPath: '/' },
      {
        id: 'dsh-manual',
        label: 'DSH Manual',
        kind: 'dsh',
        targetUrl: upstream.url,
        healthPath: '/',
        auth: { type: 'none' },
      },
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

    // 1. 未登录 Starhive 时严禁触发自动签发 RPC
    expect((await fetch(`${base}/proxy/dsh-auto/`)).status).toBe(401)
    expect(rpcSpy).not.toHaveBeenCalled()

    // 登录 Starhive
    const loginRes = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ token: 'admin-pass-123' }),
    })
    expect(loginRes.status).toBe(200)
    const sessionCookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''

    // 2. /api/proxy/targets 仅暴露 autoAuth 布尔值，绝不暴露 targetUrl / deviceId / dshHome
    const listBody = (await (
      await fetch(`${base}/api/proxy/targets`, { headers: { cookie: sessionCookie } })
    ).json()) as { targets: Array<Record<string, unknown>> }
    expect(listBody.targets).toEqual([
      {
        id: 'dsh-auto',
        label: 'DSH Auto',
        kind: 'dsh',
        mountPath: '/proxy/dsh-auto/',
        autoAuth: true,
        order: 0,
        embedMode: 'iframe',
        source: 'local',
        resolved: true,
      },
      {
        id: 'dsh-manual',
        label: 'DSH Manual',
        kind: 'dsh',
        mountPath: '/proxy/dsh-manual/',
        order: 0,
        embedMode: 'iframe',
        source: 'local',
        resolved: true,
      },
    ])

    // 3. Health 探活自动免密绿灯
    const healthAuto = await (
      await fetch(`${base}/api/proxy/targets/dsh-auto/health`, { headers: { cookie: sessionCookie } })
    ).json()
    expect(healthAuto).toMatchObject({ id: 'dsh-auto', online: true, statusCode: 200, authRequired: false })

    // 显式 auth: { type: 'none' } 不走自动授权，返回 401 authRequired: true
    const healthManual = await (
      await fetch(`${base}/api/proxy/targets/dsh-manual/health`, { headers: { cookie: sessionCookie } })
    ).json()
    expect(healthManual).toMatchObject({ id: 'dsh-manual', online: true, statusCode: 401, authRequired: true })

    // 4. HTTP GET 自动免密直入 200 且不向浏览器下发 Set-Cookie
    const pageRes = await fetch(`${base}/proxy/dsh-auto/`, { headers: { cookie: sessionCookie } })
    expect(pageRes.status).toBe(200)
    expect(await pageRes.text()).toContain('dsh-console-ok')
    expect(pageRes.headers.get('set-cookie')).toBeNull()

    // 5. WebSocket Upgrade 自动免密建连
    const ws = new WebSocket(`ws://127.0.0.1:${port}/proxy/dsh-auto/ws`, {
      headers: { origin: base, cookie: sessionCookie },
    })
    const wsReply = await new Promise<string>((resolve, reject) => {
      ws.once('open', () => ws.send('ping-auto'))
      ws.once('message', data => resolve(data.toString()))
      ws.once('error', reject)
    })
    expect(wsReply).toBe('dsh-ws:ping-auto')
    ws.close()

    // 6. 上游密钥轮换 -> 首次遇 401 自动失效缓存并重签 1 次自愈
    const callsBeforeRotation = rpcSpy.mock.calls.length
    secret = randomBytes(32)
    upstream.rotateSecret(secret)

    const healedRes = await fetch(`${base}/proxy/dsh-auto/`, { headers: { cookie: sessionCookie } })
    expect(healedRes.status).toBe(200)
    expect(await healedRes.text()).toContain('dsh-console-ok')
    expect(rpcSpy.mock.calls.length).toBe(callsBeforeRotation + 1)

    // 7. 密钥再次轮换且重签失败 -> 静默透传 401 优雅降级
    secret = randomBytes(32)
    upstream.rotateSecret(secret)
    shouldFailIssue = true

    const fallbackRes = await fetch(`${base}/proxy/dsh-auto/`, { headers: { cookie: sessionCookie } })
    expect(fallbackRes.status).toBe(401)
    const fallbackHealth = await (
      await fetch(`${base}/api/proxy/targets/dsh-auto/health`, { headers: { cookie: sessionCookie } })
    ).json()
    expect(fallbackHealth).toMatchObject({ id: 'dsh-auto', online: true, statusCode: 401, authRequired: true })
  })
})
