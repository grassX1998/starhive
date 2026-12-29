import { randomBytes, scryptSync } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { encodeTerminalFrame, type AdminAuthVerifier } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { LocalWebAuth } from './auth/localAuth.js'
import { isNoCompressPath, sendJson, WebHttpError } from './http/helpers.js'
import { serveStaticAsset } from './http/static.js'
import { createMeshWebServer } from './server.js'
import type { PeerRouter, WebLogger, ZeroHubWebController } from './types.js'
import { MeshUiHub } from './ui/hub.js'
import { UiTerminalManager } from './ui/terminals.js'
import type { UiConnection } from './ui/types.js'

const silentLogger: WebLogger = {
  info() {},
  warn() {},
  error() {},
}

function makeVerifier(password: string): AdminAuthVerifier {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 })
  return {
    scheme: 'scrypt-v1',
    rev: 1,
    salt: salt.toString('base64url'),
    hash: hash.toString('base64url'),
  }
}

function makeRouter(): PeerRouter {
  return {
    selfDeviceId: 'dev-1',
    isOnline: () => true,
    hasCap: () => true,
    hasFeature: () => true,
    hasEnginesV2: () => true,
    currentGen: () => 1,
    getSummary: () => undefined,
    listSummaries: () => [
      {
        deviceId: 'dev-1',
        hostname: 'dev-1',
        os: 'linux',
        arch: 'x64',
        version: '0.34.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        caps: ['tailnet-admin', 'fs'],
      },
    ],
    getLinkMode: () => 'local',
    request: vi.fn(async () => ({}) as never),
    startExec: vi.fn(async () => undefined),
    hasActiveExec: () => false,
    sendTerminalFrame: vi.fn(() => true),
    listProjects: async () => [],
    addProject: async (deviceId, path) => ({ deviceId, path, addedAt: new Date().toISOString() }),
    deleteProject: async () => undefined,
  }
}

function makeFakeConn(): UiConnection {
  return {
    ws: {
      readyState: 1,
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    } as never,
    closed: false,
    alive: true,
    subscribedAll: false,
    features: new Set(),
    devices: new Set(),
    channels: new Set(),
    watches: new Map(),
    chats: new Set(),
    chatSubscriptionIds: new Map(),
    bots: new Set(),
    truncatedExecs: new Set(),
    principal: { kind: 'local-admin', id: 'local-admin', role: 'admin', authMethod: 'token' },
    verifyAuth: () => true,
  }
}

describe('Web-Server Security Hardening (Batch 1: P1-1, P1-2, P1-3)', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('P1-1: drops unauthorized binary frames and mismatched peer frames without closing victim channel', async () => {
    const router = makeRouter()
    const sendEvent = vi.fn()
    const terminals = new UiTerminalManager({
      router,
      logger: silentLogger,
      maxBufferedBytes: () => 1024 * 1024,
      sendEvent,
    })

    const victimConn = makeFakeConn()
    const attackerConn = makeFakeConn()
    const channelId = await terminals.openTerminal(victimConn, 'dev-1', 'main', 80, 24)
    expect(terminals.hasChannel(channelId)).toBe(true)

    // 1. Attacker sends binary frame targeting victim's channel -> must be dropped without killing victim channel
    terminals.handleBinary(attackerConn, encodeTerminalFrame(channelId, Buffer.from('evil')))
    expect(terminals.hasChannel(channelId)).toBe(true)
    expect(victimConn.channels.has(channelId)).toBe(true)
    expect(sendEvent).not.toHaveBeenCalled()
    expect(router.sendTerminalFrame).not.toHaveBeenCalled()
    expect(router.request).toHaveBeenCalledTimes(1) // only term.open, no term.close!

    // 2. Stale/mismatched peer terminalData (wrong deviceId or wrong gen) -> must drop without closing channel
    terminals.terminalData('dev-other', channelId, Buffer.from('stale'), 1)
    terminals.terminalData('dev-1', channelId, Buffer.from('stale-gen'), 99)
    expect(terminals.hasChannel(channelId)).toBe(true)
    expect(sendEvent).not.toHaveBeenCalled()
    expect(victimConn.ws.send).not.toHaveBeenCalled()

    // 3. Legitimate frame still works
    terminals.terminalData('dev-1', channelId, Buffer.from('ok'), 1)
    expect(victimConn.ws.send).toHaveBeenCalledTimes(1)
  })

  it('P1-2: rate-limits /api/login & /api/login/ticket, caps password/body size, and uses async scrypt', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-ws-p12-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const verifier = makeVerifier('correct-password-123')
    const auth = new LocalWebAuth({ getVerifier: () => verifier })
    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.34.0',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })
    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`

    // 1. Oversized token (>512 chars) rejected with 400
    const tooLongRes = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(600) }),
    })
    expect(tooLongRes.status).toBe(400)

    // 2. Oversized login body (>4 KiB) rejected with 413
    const hugeBodyRes = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(5_000) }),
    })
    expect(hugeBodyRes.status).toBe(413)

    // 3. Valid password succeeds asynchronously
    const okRes = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'correct-password-123' }),
    })
    expect(okRes.status).toBe(200)

    // 4. Rate limit kicks in with 429 on repeated login attempts
    let hit429 = false
    for (let i = 0; i < 25; i += 1) {
      const r = await fetch(`${origin}/api/login`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'wrong' }),
      })
      if (r.status === 429) {
        hit429 = true
        break
      }
    }
    expect(hit429).toBe(true)

    // 5. Rate limit also applies to /api/login/ticket
    let ticket429 = false
    for (let i = 0; i < 25; i += 1) {
      const r = await fetch(`${origin}/api/login/ticket`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: 'invalid-ticket' }),
      })
      if (r.status === 429) {
        ticket429 = true
        break
      }
    }
    expect(ticket429).toBe(true)
  })

  it('P1-3: fails closed (403) across all admin write routes when workspaceInfo is undefined', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-ws-p13-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const router = makeRouter()
    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const { ticket } = auth.issueTicket()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })

    const controller: ZeroHubWebController = {
      getWorkspaceStatus: () => ({
        workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        deviceId: 'dev-1',
        role: 'root',
        canWrite: true,
        isRoot: true,
        configEpoch: 1,
        memberCount: 2,
        revokedCount: 0,
        pendingJoinCount: 0,
        members: [],
        pendingRequests: [],
      }),
      createWorkspaceInvite: vi.fn(() => {
        throw new Error('must not be called')
      }),
      approveWorkspaceJoin: vi.fn(async () => {
        throw new Error('must not be called')
      }),
      rejectWorkspaceJoin: vi.fn(async () => {
        throw new Error('must not be called')
      }),
      revokeWorkspaceMember: vi.fn(async () => {
        throw new Error('must not be called')
      }),
      getAgentConfig: () =>
        ({
          rev: 1,
          updatedAt: new Date().toISOString(),
          config: {},
          devices: {},
          secrets: [],
        }) as never,
      putAgentConfig: vi.fn(async () => {
        throw new Error('must not be called')
      }),
      syncAgentConfigProviderModels: vi.fn(async () => {
        throw new Error('must not be called')
      }),
      applyAgentConfigImport: vi.fn(async () => {
        throw new Error('must not be called')
      }),
    }

    const server = createMeshWebServer({
      webDir,
      version: '0.34.0',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      // Simulate revoked/unknown/unpaired state where getWorkspaceInfo() returns undefined
      getWorkspaceInfo: () => undefined,
      zeroHubControl: controller,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })
    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`

    const loginRes = await fetch(`${origin}/api/login/ticket`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const headers = { origin, cookie, 'content-type': 'application/json' }

    // Workspace status must clamp to read-only when workspaceInfo is undefined
    const stRes = await fetch(`${origin}/api/workspace/status`, { headers: { cookie } })
    expect(stRes.status).toBe(200)
    const stBody = (await stRes.json()) as { role: string; canWrite: boolean; isRoot: boolean }
    expect(stBody.canWrite).toBe(false)
    expect(stBody.isRoot).toBe(false)

    // All write routes MUST return 403 Fail-Closed
    const writeAttempts: Array<[string, string, unknown]> = [
      ['POST', '/api/workspace/invites', {}],
      ['POST', '/api/workspace/join-requests/req-1/approve', { role: 'trusted' }],
      ['POST', '/api/workspace/join-requests/req-1/approve', { role: 'untrusted' }],
      ['POST', '/api/workspace/join-requests/req-1/reject', {}],
      ['POST', '/api/workspace/members/dev-2/revoke', {}],
      ['DELETE', '/api/devices/dev-2', undefined],
      ['PUT', '/api/devices/dev-1/web-config', { enabled: false }],
      ['POST', '/api/tailnet/policy/publish', { model: { version: 1, groups: {}, rules: [] } }],
      ['POST', '/api/tailnet/policy/rollback', { toRevision: 1 }],
      ['PUT', '/api/agent-config', { baseRev: 1, config: {} }],
      ['POST', '/api/projects', { deviceId: 'dev-1', path: '/tmp/p' }],
      ['DELETE', '/api/projects', { deviceId: 'dev-1', path: '/tmp/p' }],
      ['POST', '/api/devices/dev-1/sessions', { cwd: '/tmp', kind: 'shell' }],
      ['DELETE', '/api/devices/dev-1/sessions/s1', undefined],
      ['POST', '/api/devices/dev-1/exec', { cmd: 'echo hi' }],
      ['POST', '/api/devices/dev-1/exec/exec-1/kill', undefined],
      ['POST', '/api/agent-config/providers/sync-models', { providerId: 'p1', persist: true }],
      ['POST', '/api/agent-config/import/apply', { deviceId: 'dev-1', items: [] }],
    ]
    for (const [method, path, body] of writeAttempts) {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      expect(res.status, `${method} ${path} should fail closed with 403`).toBe(403)
    }
    expect(controller.createWorkspaceInvite).not.toHaveBeenCalled()
    expect(controller.approveWorkspaceJoin).not.toHaveBeenCalled()
    expect(controller.rejectWorkspaceJoin).not.toHaveBeenCalled()
    expect(controller.revokeWorkspaceMember).not.toHaveBeenCalled()
    expect(controller.putAgentConfig).not.toHaveBeenCalled()
    expect(controller.syncAgentConfigProviderModels).not.toHaveBeenCalled()
    expect(controller.applyAgentConfigImport).not.toHaveBeenCalled()
  })

  it('disables response compression on BREACH-sensitive credential routes', () => {
    expect(isNoCompressPath('/api/onboarding/ssh-credential')).toBe(true)
    expect(isNoCompressPath('/api/devices/dev-1/engines/login/sess-1/submit')).toBe(true)
    expect(isNoCompressPath('/api/agent-config/secrets/s1')).toBe(true)
    expect(isNoCompressPath('/api/devices')).toBe(false)

    const payload = { ok: true, padding: 'x'.repeat(2048) }
    for (const url of [
      '/api/onboarding/ssh-credential',
      '/api/devices/dev-1/engines/login/sess-1/submit',
    ]) {
      const headers = new Map<string, string | number>()
      const res = {
        statusCode: 0,
        setHeader(k: string, v: string | number) {
          headers.set(k.toLowerCase(), v)
        },
        end: vi.fn(),
      }
      sendJson(
        { url, method: 'POST', headers: { 'accept-encoding': 'gzip, br' } } as never,
        res as never,
        200,
        payload,
      )
      expect(headers.get('content-encoding'), `${url} must not be compressed`).toBeUndefined()
    }
  })

  it('blocks symlink escape outside webDir in serveStaticAsset via realpath check', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'starhive-ws-static-sym-'))
    temps.push(baseDir)
    const webDir = join(baseDir, 'web')
    const outsideSecret = join(baseDir, 'secret.txt')
    const outsideGz = join(baseDir, 'secret.gz')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(outsideSecret, 'TOP_SECRET_DATA', 'utf8')
    writeFileSync(outsideGz, 'TOP_SECRET_GZ', 'utf8')
    writeFileSync(join(webDir, 'ok.txt'), 'hello static', 'utf8')
    writeFileSync(join(webDir, 'big.js'), 'a'.repeat(2048), 'utf8')
    symlinkSync(outsideSecret, join(webDir, 'escape.txt'))
    symlinkSync(outsideSecret, join(webDir, 'index.html'))
    symlinkSync(outsideGz, join(webDir, 'big.js.gz'))

    const makeMockRes = () => {
      const headers = new Map<string, string | number>()
      let body: Buffer | undefined
      const res = {
        statusCode: 0,
        setHeader(k: string, v: string | number) {
          headers.set(k.toLowerCase(), v)
        },
        end(chunk?: Buffer | string) {
          if (chunk !== undefined) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        },
      }
      return { res, headers, getBody: () => body }
    }

    // 1. 直接符号链接逃逸 -> 400
    await expect(
      serveStaticAsset(
        { method: 'GET', headers: {} } as never,
        makeMockRes().res as never,
        webDir,
        '/escape.txt',
      ),
    ).rejects.toMatchObject({ status: 400 } satisfies Partial<WebHttpError>)

    // 2. SPA fallback index.html 为符号链接逃逸 -> 400
    await expect(
      serveStaticAsset(
        { method: 'GET', headers: {} } as never,
        makeMockRes().res as never,
        webDir,
        '/dashboard',
      ),
    ).rejects.toMatchObject({ status: 400 } satisfies Partial<WebHttpError>)

    // 3. 预压缩 sidecar (.gz) 符号链接逃逸 -> 忽略 sidecar，不泄露外部文件内容
    const bigRes = makeMockRes()
    await serveStaticAsset(
      { method: 'GET', headers: { 'accept-encoding': 'gzip' } } as never,
      bigRes.res as never,
      webDir,
      '/big.js',
    )
    expect(bigRes.res.statusCode).toBe(200)
    expect(bigRes.getBody()?.toString('utf8')).not.toContain('TOP_SECRET_GZ')

    // 4. 目录内合法文件正常返回 200
    const okRes = makeMockRes()
    await serveStaticAsset(
      { method: 'GET', headers: {} } as never,
      okRes.res as never,
      webDir,
      '/ok.txt',
    )
    expect(okRes.res.statusCode).toBe(200)
    expect(okRes.getBody()?.toString('utf8')).toBe('hello static')
  })
})
