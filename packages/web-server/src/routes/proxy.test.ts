import { randomBytes, scryptSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  webProxyBatchHealthResponseSchema,
  webProxyConfigTargetsResponseSchema,
  webProxyTargetSchema,
  type AdminAuthVerifier,
  type WebProxyConfigTarget,
  type WebProxyTargetUpsertRequest,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { LocalWebAuth } from '../auth/localAuth.js'
import { statusForCode } from '../http/helpers.js'
import { rewriteCspFrameAncestors } from '../proxy/proxyHeaders.js'
import { createMeshWebServer } from '../server.js'
import type { PeerRouter, WebLogger, WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import { MeshUiHub } from '../ui/hub.js'

const silentLogger: WebLogger = { info() {}, warn() {}, error() {} }

function makeVerifier(password: string): AdminAuthVerifier {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 })
  return { rev: 1, scheme: 'scrypt-v1', salt: salt.toString('base64url'), hash: hash.toString('base64url') }
}

function makeRouter(): PeerRouter {
  return {
    selfDeviceId: 'dev-self',
    isOnline: () => false,
    hasCap: () => false,
    currentGen: () => undefined,
    getSummary: () => undefined,
    listSummaries: () => [],
    getLinkMode: () => 'offline',
    request: async () => { throw new Error('not implemented') },
    startExec: async () => { throw new Error('not implemented') },
    hasActiveExec: () => false,
    sendTerminalFrame: () => false,
    listProjects: async () => [],
    addProject: async () => { throw new Error('not implemented') },
    deleteProject: async () => { throw new Error('not implemented') },
  }
}

describe('proxy CRUD API, batch health, unresolved 503, and header policies', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ["frame-ancestors 'none'", "frame-ancestors 'self'"],
    ["default-src 'self'; frame-ancestors https://other.example.com; img-src *", "default-src 'self';frame-ancestors 'self'; img-src *"],
    ["frame-ancestors 'self' https://foo.bar", "frame-ancestors 'self'"],
    ['FRAME-ANCESTORS *', "frame-ancestors 'self'"],
    ['frame-ancestors', "frame-ancestors 'self'"],
    ["frame-src 'none'; frame-ancestors 'none', frame-ancestors https://a.test", "frame-src 'none';frame-ancestors 'self',frame-ancestors 'self'"],
  ])('normalizes any CSP frame-ancestors directive: %s -> %s', (input, expected) => {
    expect(rewriteCspFrameAncestors(input)).toBe(expected)
  })

  it('enforces canWrite/same-origin on config CRUD, probes batch health, handles unresolved 503, and respects allowUpstreamAuthorization & X-Forwarded-Prefix', async () => {
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-security-policy': "default-src 'self'; frame-ancestors https://locked.example",
      })
      res.end(
        JSON.stringify({
          authorization: req.headers.authorization ?? null,
          proxyAuthorization: req.headers['proxy-authorization'] ?? null,
          cookie: req.headers.cookie ?? null,
          forwardedPrefix: req.headers['x-forwarded-prefix'] ?? null,
        }),
      )
    })
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
    const upPort = (upstream.address() as AddressInfo).port
    const upUrl = `http://127.0.0.1:${upPort}`
    closers.push(async () => {
      upstream.closeAllConnections()
      await new Promise<void>(r => upstream.close(() => r()))
    })

    const webDir = mkdtempSync(join(tmpdir(), 'starhive-proxy-routes-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const clusterTargets = new Map<string, WebProxyConfigTarget>()
    clusterTargets.set('svc-auth', {
      ...webProxyTargetSchema.parse({
        id: 'svc-auth',
        label: 'Auth Service',
        kind: 'generic',
        group: 'Core',
        order: 1,
        icon: '🔐',
        description: 'Service allowing upstream Authorization',
        embedMode: 'iframe',
        directUrl: upUrl,
        allowUpstreamAuthorization: true,
        queryAuth: { param: 'token', label: 'Token' },
        targetUrl: upUrl,
      }),
      source: 'cluster',
      resolved: true,
      resolvedTargetUrl: upUrl,
    })
    clusterTargets.set('svc-offline', {
      ...webProxyTargetSchema.parse({
        id: 'svc-offline',
        label: 'Offline Device Svc',
        kind: 'generic',
        order: 2,
        deviceEndpoint: { deviceId: 'dev-offline', port: 3000 },
      }),
      source: 'cluster',
      resolved: false,
      unresolvedReason: 'target device "dev-offline" is offline',
    })

    let canWrite = false
    const workspaceInfo = (): WorkspaceRuntimeInfo => ({
      workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      deviceId: 'dev-self',
      role: 'member',
      canWrite,
    })

    const zeroHubControl = {
      getWorkspaceStatus: () => ({}) as never,
      createWorkspaceInvite: () => ({}) as never,
      approveWorkspaceJoin: async () => ({}) as never,
      rejectWorkspaceJoin: async () => ({}) as never,
      revokeWorkspaceMember: async () => ({}) as never,
      listProxyConfigTargets: () => ({ targets: [...clusterTargets.values()] }),
      upsertProxyConfigTarget: async (id: string, input: WebProxyTargetUpsertRequest) => {
        const parsed = webProxyTargetSchema.parse({ ...input, id })
        const entry: WebProxyConfigTarget = {
          ...parsed,
          source: 'cluster',
          resolved: parsed.targetUrl !== undefined,
          ...(parsed.targetUrl !== undefined ? { resolvedTargetUrl: parsed.targetUrl } : {}),
        }
        clusterTargets.set(id, entry)
        return entry
      },
      deleteProxyConfigTarget: async (id: string) => {
        if (!clusterTargets.has(id)) {
          throw Object.assign(new Error(`missing target ${id}`), { code: 'NOT_FOUND' })
        }
        clusterTargets.delete(id)
        return { ok: true as const, id }
      },
    } satisfies ZeroHubWebController

    const auth = new LocalWebAuth({ getVerifier: () => makeVerifier('admin-pass-123') })
    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger })
    const server = createMeshWebServer({
      webDir,
      version: '0.1.0-test',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getWorkspaceInfo: workspaceInfo,
      zeroHubControl,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)
    const base = `http://127.0.0.1:${port}`

    const loginRes = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ token: 'admin-pass-123' }),
    })
    const sessionCookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''

    // 1. 公开 /api/proxy/targets 包含扩展字段且绝不泄露 targetUrl / deviceId / dshHome / deviceEndpoint
    const pubRes = await fetch(`${base}/api/proxy/targets`, { headers: { cookie: sessionCookie } })
    expect(pubRes.status).toBe(200)
    const pubBody = (await pubRes.json()) as { targets: Array<Record<string, unknown>> }
    expect(pubBody.targets).toHaveLength(2)
    expect(pubBody.targets[0]).toMatchObject({
      id: 'svc-auth',
      group: 'Core',
      order: 1,
      icon: '🔐',
      embedMode: 'iframe',
      directUrl: upUrl,
      queryAuth: { param: 'token', label: 'Token' },
      source: 'cluster',
      resolved: true,
    })
    for (const item of pubBody.targets) {
      expect(item).not.toHaveProperty('targetUrl')
      expect(item).not.toHaveProperty('deviceId')
      expect(item).not.toHaveProperty('dshHome')
      expect(item).not.toHaveProperty('deviceEndpoint')
      expect(item).not.toHaveProperty('allowUpstreamAuthorization')
    }
    expect(pubBody.targets[1]?.resolved).toBe(false)

    // 2. 并发批量探活 + 未解析目标返回 online:false + 清晰错误；代理未解析目标返回 503
    const batchRes = await fetch(`${base}/api/proxy/targets/health`, { headers: { cookie: sessionCookie } })
    expect(batchRes.status).toBe(200)
    const batch = webProxyBatchHealthResponseSchema.parse(await batchRes.json())
    expect(batch.results.map(r => [r.id, r.online])).toEqual([
      ['svc-auth', true],
      ['svc-offline', false],
    ])
    expect(batch.results[1]?.error).toContain('offline')

    const proxyOfflineRes = await fetch(`${base}/proxy/svc-offline/`, { headers: { cookie: sessionCookie } })
    expect(proxyOfflineRes.status).toBe(503)

    // 3. allowUpstreamAuthorization=true 保留 Authorization（仍剥离 starhive_* Cookie 与 Proxy-Authorization），上下游透传 X-Forwarded-Prefix，任意 frame-ancestors 规范化为 'self'
    const proxyAuthRes = await fetch(`${base}/proxy/svc-auth/check`, {
      headers: {
        cookie: `${sessionCookie}; starhive_desktop_session=secret; app_cookie=keep`,
        authorization: 'Bearer upstream-token',
        'proxy-authorization': 'Basic drop-me',
        'x-forwarded-prefix': '/spoofed',
      },
    })
    expect(proxyAuthRes.status).toBe(200)
    expect(proxyAuthRes.headers.get('x-forwarded-prefix')).toBe('/proxy/svc-auth')
    expect(proxyAuthRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    expect(proxyAuthRes.headers.get('content-security-policy')).not.toContain('locked.example')
    expect(await proxyAuthRes.json()).toEqual({
      authorization: 'Bearer upstream-token',
      proxyAuthorization: null,
      cookie: 'app_cookie=keep',
      forwardedPrefix: '/proxy/svc-auth',
    })

    // 4. 配置 CRUD 路由：canWrite=false 一律 403；跨源 PUT/DELETE 一律 403
    expect(
      (await fetch(`${base}/api/proxy/config/targets`, { headers: { cookie: sessionCookie } })).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}/api/proxy/config/targets/new-svc`, {
          method: 'PUT',
          headers: { cookie: sessionCookie, origin: base, 'content-type': 'application/json' },
          body: JSON.stringify({ label: 'New', kind: 'generic', targetUrl: upUrl }),
        })
      ).status,
    ).toBe(403)

    canWrite = true

    // 跨源写操作被拒绝
    expect(
      (
        await fetch(`${base}/api/proxy/config/targets/new-svc`, {
          method: 'PUT',
          headers: { cookie: sessionCookie, origin: 'http://evil.example', 'content-type': 'application/json' },
          body: JSON.stringify({ label: 'New', kind: 'generic', targetUrl: upUrl }),
        })
      ).status,
    ).toBe(403)

    // 合法 GET / PUT / DELETE 闭环
    const cfgListRes = await fetch(`${base}/api/proxy/config/targets`, { headers: { cookie: sessionCookie } })
    expect(cfgListRes.status).toBe(200)
    expect(webProxyConfigTargetsResponseSchema.parse(await cfgListRes.json()).targets).toHaveLength(2)

    const putRes = await fetch(`${base}/api/proxy/config/targets/new-svc`, {
      method: 'PUT',
      headers: { cookie: sessionCookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'New Svc', kind: 'generic', targetUrl: upUrl }),
    })
    expect(putRes.status).toBe(200)
    expect((await putRes.json()) as Record<string, unknown>).toMatchObject({
      target: { id: 'new-svc', label: 'New Svc', source: 'cluster', resolved: true },
    })

    // 路径 ID 与 body.id 冲突返回 400
    expect(
      (
        await fetch(`${base}/api/proxy/config/targets/new-svc`, {
          method: 'PUT',
          headers: { cookie: sessionCookie, origin: base, 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'other-id', label: 'Bad', kind: 'generic', targetUrl: upUrl }),
        })
      ).status,
    ).toBe(400)

    const delRes = await fetch(`${base}/api/proxy/config/targets/new-svc`, {
      method: 'DELETE',
      headers: { cookie: sessionCookie, origin: base },
    })
    expect(delRes.status).toBe(200)
    expect(await delRes.json()).toEqual({ ok: true, id: 'new-svc' })
    expect(
      (
        await fetch(`${base}/api/proxy/config/targets/new-svc`, {
          method: 'DELETE',
          headers: { cookie: sessionCookie, origin: base },
        })
      ).status,
    ).toBe(404)
  })

  it('maps proxy config controller errors consistently via statusForCode (501/409/503/504/500)', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-proxy-err-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    let nextErrorCode = 'UNSUPPORTED_BY_DEVICE'
    const zeroHubControl = {
      getWorkspaceStatus: () => ({}) as never,
      createWorkspaceInvite: () => ({}) as never,
      approveWorkspaceJoin: async () => ({}) as never,
      rejectWorkspaceJoin: async () => ({}) as never,
      revokeWorkspaceMember: async () => ({}) as never,
      listProxyConfigTargets: () => {
        throw Object.assign(new Error(`boom:${nextErrorCode}`), { code: nextErrorCode })
      },
      upsertProxyConfigTarget: async () => {
        throw Object.assign(new Error(`boom:${nextErrorCode}`), { code: nextErrorCode })
      },
      deleteProxyConfigTarget: async () => {
        throw Object.assign(new Error(`boom:${nextErrorCode}`), { code: nextErrorCode })
      },
    } satisfies ZeroHubWebController

    const auth = new LocalWebAuth({ getVerifier: () => makeVerifier('admin-pass-123') })
    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger })
    const server = createMeshWebServer({
      webDir,
      version: '0.1.0-test',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getWorkspaceInfo: () => ({
        workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        deviceId: 'dev-self',
        role: 'root',
        canWrite: true,
      }),
      zeroHubControl,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)
    const base = `http://127.0.0.1:${port}`
    const loginRes = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ token: 'admin-pass-123' }),
    })
    const sessionCookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''

    const cases: Array<[string, number, string]> = [
      ['UNSUPPORTED_BY_DEVICE', 501, 'UNSUPPORTED_BY_DEVICE'],
      ['BROKER_DISCONNECTED', statusForCode('BROKER_DISCONNECTED'), 'BROKER_DISCONNECTED'],
      ['SERVICE_UNAVAILABLE', 503, 'SERVICE_UNAVAILABLE'],
      ['TIMEOUT', 504, 'TIMEOUT'],
      ['DEVICE_REVOKED', 409, 'CONFLICT'],
      ['EUNKNOWN_CODE', 500, 'INTERNAL'],
    ]

    for (const [thrownCode, expectedStatus, expectedCode] of cases) {
      nextErrorCode = thrownCode
      const res = await fetch(`${base}/api/proxy/config/targets`, {
        headers: { cookie: sessionCookie },
      })
      expect(res.status, `code=${thrownCode}`).toBe(expectedStatus)
      const body = (await res.json()) as { error?: { code?: string; message?: string } }
      expect(body.error?.code, `code=${thrownCode}`).toBe(expectedCode)
    }
  })
})
