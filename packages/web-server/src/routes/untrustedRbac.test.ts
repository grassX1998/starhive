import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AuthPrincipal, DeviceSummary } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'

import { ADMIN_COOKIE_NAME } from '../auth/cookies.js'
import { createMeshWebServer } from '../server.js'
import type { PeerRouter, WebAuthProvider, WebLogger, WorkspaceRuntimeInfo } from '../types.js'
import { MeshUiHub } from '../ui/hub.js'

const silentLogger: WebLogger = {
  info() {},
  warn() {},
  error() {},
}

interface UiRpcResponse {
  t: 'res'
  id: string
  ok: boolean
  body?: Record<string, unknown>
  error?: { code: string; message: string }
}

function makeRouter(): PeerRouter & {
  requestMock: ReturnType<typeof vi.fn>
  startExecMock: ReturnType<typeof vi.fn>
  addProjectMock: ReturnType<typeof vi.fn>
  deleteProjectMock: ReturnType<typeof vi.fn>
} {
  const summary: DeviceSummary = {
    deviceId: 'dev-root',
    hostname: 'root-node',
    status: 'online',
    os: 'linux',
    arch: 'x64',
    version: '0.25.0',
    lastSeenAt: null,
    caps: ['fs', 'git', 'chat'],
    tools: { codex: true, claude: true, opencode: true, agy: true },
  }
  const requestMock = vi.fn(async (_deviceId: string, op: string) => {
    if (op === 'session.list') return { sessions: [] }
    if (op === 'session.create') {
      return { session: { name: 'main', kind: 'shell', cwd: '/tmp', createdAt: new Date().toISOString() } }
    }
    if (op === 'node.webConfig.get' || op === 'node.webConfig.set') {
      return { config: { enabled: true, bind: 'loopback', port: 8443 }, urls: ['http://127.0.0.1:8443'] }
    }
    if (op === 'fs.read') return { content: 'ok', encoding: 'utf8', size: 2, truncated: false }
    if (op === 'git.status') return { branch: 'main', entries: [] }
    return {}
  })
  const startExecMock = vi.fn(async () => undefined)
  const addProjectMock = vi.fn(async (deviceId: string, path: string) => ({
    deviceId,
    path,
    addedAt: new Date().toISOString(),
  }))
  const deleteProjectMock = vi.fn(async () => undefined)

  return {
    selfDeviceId: 'dev-root',
    isOnline: () => true,
    hasCap: () => true,
    hasFeature: () => true,
    hasEnginesV2: () => true,
    currentGen: () => 1,
    getSummary: () => summary,
    listSummaries: () => [summary],
    getLinkMode: () => 'local',
    request: requestMock as unknown as PeerRouter['request'],
    startExec: startExecMock as unknown as PeerRouter['startExec'],
    hasActiveExec: () => true,
    sendTerminalFrame: () => true,
    listProjects: async () => [],
    addProject: addProjectMock,
    deleteProject: deleteProjectMock,
    requestMock,
    startExecMock,
    addProjectMock,
    deleteProjectMock,
  }
}

async function openUiWs(url: string, cookie: string, origin: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { cookie, origin } })
    ws.once('open', () => resolve(ws))
    ws.once('error', err => reject(err))
  })
}

async function sendUiReq(
  ws: WebSocket,
  id: string,
  op: string,
  body: Record<string, unknown>,
): Promise<UiRpcResponse> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${id} (${op})`)), 5_000)
    const onMessage = (data: WebSocket.RawData): void => {
      const parsed = JSON.parse(data.toString('utf8')) as UiRpcResponse
      if (parsed.t === 'res' && parsed.id === id) {
        clearTimeout(timer)
        ws.off('message', onMessage)
        resolve(parsed)
      }
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ t: 'req', id, op, body }))
  })
}

describe('Web BFF untrusted RBAC for device REST routes & /ws/ui', () => {
  const dirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('blocks untrusted principal on root Web BFF REST control endpoints and /ws/ui ops while allowing trusted principal', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'sh-web-rbac-'))
    dirs.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    cleanups.push(() => uiHub.close())

    const principals: Record<string, AuthPrincipal> = {
      'cookie-untrusted': {
        kind: 'device',
        id: 'android-untrusted',
        role: 'untrusted',
        authMethod: 'device-challenge',
      },
      'cookie-trusted': {
        kind: 'device',
        id: 'laptop-trusted',
        role: 'trusted',
        authMethod: 'device-challenge',
      },
    }
    const auth: WebAuthProvider = {
      sessionTtlMs: 60_000,
      login: async () => undefined,
      verifySession: value => value in principals,
      verifySessionPrincipal: value => principals[value],
      logout: () => undefined,
    }
    const rootWorkspaceInfo: WorkspaceRuntimeInfo = {
      workspaceId: 'ws-1',
      deviceId: 'dev-root',
      role: 'root',
      canWrite: true,
    }

    const server = createMeshWebServer({
      webDir,
      version: '0.25.0',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getWorkspaceInfo: () => rootWorkspaceInfo,
      logger: silentLogger,
    })
    cleanups.push(() => server.close())
    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`
    const untrustedCookie = `${ADMIN_COOKIE_NAME}=cookie-untrusted`
    const trustedCookie = `${ADMIN_COOKIE_NAME}=cookie-trusted`

    // 1. Untrusted principal: REST control/write routes return 403 UNAUTHORIZED
    const blockedRestCalls: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'POST', path: '/api/devices/dev-root/exec', body: { cmd: 'cat /root/key' } },
      { method: 'POST', path: '/api/devices/dev-root/exec/e-1/kill' },
      { method: 'POST', path: '/api/devices/dev-root/sessions', body: { cwd: '/tmp' } },
      { method: 'DELETE', path: '/api/devices/dev-root/sessions/main' },
      { method: 'POST', path: '/api/projects', body: { deviceId: 'dev-root', path: '/tmp/proj' } },
      { method: 'DELETE', path: '/api/projects', body: { deviceId: 'dev-root', path: '/tmp/proj' } },
      { method: 'PUT', path: '/api/devices/dev-root/web-config', body: { enabled: false } },
      { method: 'POST', path: '/api/devices/dev-root/engines/probe-auth' },
    ]
    for (const call of blockedRestCalls) {
      const res = await fetch(`${origin}${call.path}`, {
        method: call.method,
        headers: {
          cookie: untrustedCookie,
          origin,
          ...(call.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
      })
      expect(res.status).toBe(403)
      const json = (await res.json()) as { error?: { code?: string } }
      expect(json.error?.code).toBe('UNAUTHORIZED')
    }
    expect(router.startExecMock).not.toHaveBeenCalled()
    expect(router.addProjectMock).not.toHaveBeenCalled()
    expect(router.deleteProjectMock).not.toHaveBeenCalled()

    // Untrusted principal: Web UI / management API is completely forbidden (403)
    for (const path of [
      '/api/devices',
      '/api/projects',
      '/api/devices/dev-root/sessions',
      '/api/devices/dev-root/web-config',
    ]) {
      const res = await fetch(`${origin}${path}`, { headers: { cookie: untrustedCookie } })
      expect(res.status).toBe(403)
    }

    // 2. Untrusted principal over /ws/ui: upgrade rejected with 403 Forbidden
    router.requestMock.mockClear()
    const wsUrl = `ws://127.0.0.1:${port}/ws/ui?features=chat.v2,chat.v3,tasks.v1,scm.v1,engines.v1,engines.v2`
    await expect(openUiWs(wsUrl, untrustedCookie, origin)).rejects.toThrow(/403/)
    expect(router.requestMock).not.toHaveBeenCalled()

    // 3. Trusted principal succeeds on both REST and /ws/ui
    const execRes = await fetch(`${origin}/api/devices/dev-root/exec`, {
      method: 'POST',
      headers: { cookie: trustedCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'echo ok' }),
    })
    expect(execRes.status).toBe(200)
    expect(router.startExecMock).toHaveBeenCalledTimes(1)

    const projRes = await fetch(`${origin}/api/projects`, {
      method: 'POST',
      headers: { cookie: trustedCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-root', path: '/tmp/proj' }),
    })
    expect(projRes.status).toBe(200)
    expect(router.addProjectMock).toHaveBeenCalledTimes(1)

    const trustedWs = await openUiWs(wsUrl, trustedCookie, origin)
    cleanups.push(() => trustedWs.close())

    const trustedFs = await sendUiReq(trustedWs, 't-fs', 'fs.read', {
      deviceId: 'dev-root',
      path: '/tmp/readme.md',
    })
    expect(trustedFs.ok).toBe(true)

    const trustedTerm = await sendUiReq(trustedWs, 't-term', 'term.open', {
      deviceId: 'dev-root',
      session: 'main',
      cols: 80,
      rows: 24,
    })
    expect(trustedTerm.ok).toBe(true)
  })

  it('closes existing /ws/ui connection with 4001 on message and heartbeat when principal downgrades to untrusted', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'sh-web-downgrade-'))
    dirs.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 40 })
    cleanups.push(() => uiHub.close())

    let currentRole: 'trusted' | 'untrusted' = 'trusted'
    const auth: WebAuthProvider = {
      sessionTtlMs: 60_000,
      login: async () => undefined,
      verifySession: value => value === 'cookie-device',
      verifySessionPrincipal: value =>
        value === 'cookie-device'
          ? {
              kind: 'device',
              id: 'laptop-1',
              role: currentRole,
              authMethod: 'device-challenge',
            }
          : undefined,
      logout: () => undefined,
    }
    const rootWorkspaceInfo: WorkspaceRuntimeInfo = {
      workspaceId: 'ws-1',
      deviceId: 'dev-root',
      role: 'root',
      canWrite: true,
    }

    const server = createMeshWebServer({
      webDir,
      version: '0.25.0',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getWorkspaceInfo: () => rootWorkspaceInfo,
      logger: silentLogger,
    })
    cleanups.push(() => server.close())
    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`
    const cookie = `${ADMIN_COOKIE_NAME}=cookie-device`
    const wsUrl = `ws://127.0.0.1:${port}/ws/ui?features=chat.v2,chat.v3`

    const waitClose = (ws: WebSocket): Promise<{ code: number; reason: string }> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for ws close')), 3_000)
        ws.once('close', (code, reason) => {
          clearTimeout(timer)
          resolve({ code, reason: reason.toString('utf8') })
        })
      })

    // 1. Message path: connect as trusted, downgrade to untrusted, next frame triggers 4001 close without forwarding
    const wsMsg = await openUiWs(wsUrl, cookie, origin)
    cleanups.push(() => wsMsg.close())
    const okRes = await sendUiReq(wsMsg, 'ok-1', 'fs.read', {
      deviceId: 'dev-root',
      path: '/tmp/a.txt',
    })
    expect(okRes.ok).toBe(true)

    router.requestMock.mockClear()
    currentRole = 'untrusted'
    const msgClosePromise = waitClose(wsMsg)
    wsMsg.send(
      JSON.stringify({
        t: 'req',
        id: 'blocked-after-downgrade',
        op: 'fs.read',
        body: { deviceId: 'dev-root', path: '/tmp/secret.txt' },
      }),
    )
    const msgClosed = await msgClosePromise
    expect(msgClosed.code).toBe(4001)
    expect(msgClosed.reason).toBe('role_downgraded')
    expect(router.requestMock).not.toHaveBeenCalled()

    // 2. Heartbeat path: connect as trusted, downgrade to untrusted without sending any frame -> closed with 4001
    currentRole = 'trusted'
    const wsHb = await openUiWs(wsUrl, cookie, origin)
    cleanups.push(() => wsHb.close())
    const hbClosePromise = waitClose(wsHb)
    currentRole = 'untrusted'
    const hbClosed = await hbClosePromise
    expect(hbClosed.code).toBe(4001)
    expect(hbClosed.reason).toBe('role_downgraded')
  })
})
