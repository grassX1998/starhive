import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { LocalWebAuth } from '../auth/localAuth.js'
import { createMeshWebServer } from '../server.js'
import type { PeerRouter, WebLogger, ZeroHubWebController } from '../types.js'
import { MeshUiHub } from '../ui/hub.js'

const silentLogger: WebLogger = {
  info() {},
  warn() {},
  error() {},
}

function makeRouter(): PeerRouter {
  return {
    selfDeviceId: 'dev-1',
    isOnline: () => true,
    hasCap: () => true,
    currentGen: () => 1,
    getSummary: () => undefined,
    listSummaries: () => [],
    getLinkMode: () => 'local',
    request: vi.fn(async () => ({}) as never),
    startExec: vi.fn(async () => undefined),
    hasActiveExec: () => false,
    sendTerminalFrame: () => true,
    listProjects: async () => [],
    addProject: async (deviceId, path) => ({ deviceId, path, addedAt: new Date().toISOString() }),
    deleteProject: async () => undefined,
  }
}

describe('MeshWebServer & Zero-Hub workspace routes', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('accepts >1 MiB skill file uploads, caches static assets with ETag, and blocks untrusted writes', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-web-server-'))
    temps.push(webDir)
    mkdirSync(join(webDir, 'assets'), { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<html><body>ok</body></html>')
    writeFileSync(join(webDir, 'assets/app.js'), 'console.log("hello");\n'.repeat(200))

    let canWrite = true
    const uploadSkill = vi.fn(() => ({
      file: { path: 'big.bin', sha256: 'a'.repeat(64), size: 1_200_000, executable: false },
    }))
    const controller: ZeroHubWebController = {
      getWorkspaceStatus: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-1',
        role: canWrite ? 'root' : 'member',
        canWrite,
        isRoot: canWrite,
        configEpoch: 1,
        memberCount: 1,
        revokedCount: 0,
        pendingJoinCount: 0,
        members: [],
        pendingRequests: [],
      }),
      createWorkspaceInvite: () => ({
        workspaceId: 'ws-1',
        inviteCode: 'code',
        inviteHash: 'hash',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      approveWorkspaceJoin: async () => ({ approved: true, deviceId: 'dev-2', role: 'member' }),
      rejectWorkspaceJoin: async () => ({ rejected: true, requestId: 'req-1' }),
      revokeWorkspaceMember: async () => ({ revoked: true, deviceId: 'dev-2' }),
      uploadAgentConfigSkillFile: uploadSkill,
    }

    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const { ticket } = auth.issueTicket()
    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.24.2',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getWorkspaceInfo: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-1',
        role: canWrite ? 'root' : 'member',
        canWrite,
      }),
      zeroHubControl: controller,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`

    // 1. Static asset ETag + 304
    const assetRes = await fetch(`${origin}/assets/app.js`)
    expect(assetRes.status).toBe(200)
    const etag = assetRes.headers.get('etag')
    expect(etag).toBeTruthy()
    const notMod = await fetch(`${origin}/assets/app.js`, {
      headers: { 'if-none-match': etag! },
    })
    expect(notMod.status).toBe(304)

    // 2. Login via single-use ticket
    const loginRes = await fetch(`${origin}/api/login/ticket`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    })
    expect(loginRes.status).toBe(200)
    const setCookie = loginRes.headers.get('set-cookie') ?? ''
    const cookieHeader = setCookie.split(';')[0] ?? ''

    // 3. Upload >1 MiB skill attachment (1.2 MiB raw -> ~1.6 MiB base64) succeeds (not 413!)
    const bigBase64 = Buffer.alloc(1_200_000, 0x41).toString('base64')
    const uploadRes = await fetch(`${origin}/api/agent-config/skills/sk1/files`, {
      method: 'POST',
      headers: { origin, cookie: cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ relativePath: 'big.bin', dataBase64: bigBase64 }),
    })
    expect(uploadRes.status).toBe(200)
    expect(uploadSkill).toHaveBeenCalledTimes(1)

    // 4. Reject invalid query on /api/devices
    const badQuery = await fetch(`${origin}/api/devices?status=bogus`, {
      headers: { cookie: cookieHeader },
    })
    expect(badQuery.status).toBe(400)

    // 5. Reject write when role becomes untrusted
    canWrite = false
    const forbidden = await fetch(`${origin}/api/workspace/invites`, {
      method: 'POST',
      headers: { origin, cookie: cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(forbidden.status).toBe(403)
  })

  it('forwards POST /api/agent-config/model-test to self or target deviceId with protocol checks', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-web-server-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html><body>ok</body></html>')

    const router = makeRouter()
    const requestMock = vi.fn(async () => ({
      ok: true,
      latencyMs: 85,
      checks: [
        {
          protocol: 'anthropic-messages',
          model: 'group/main',
          ok: true,
          status: 200,
          latencyMs: 70,
          toolContract: { ok: true, status: 200, latencyMs: 35, responseModel: 'claude-3-7-sonnet' },
        },
        { protocol: 'openai-responses', model: 'codex/gpt-6.2-sol', ok: true, status: 200, latencyMs: 85 },
      ],
    }))
    router.request = requestMock as unknown as PeerRouter['request']

    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const { ticket } = auth.issueTicket()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.29.1',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      zeroHubControl: {
        getWorkspaceStatus: () => ({
          workspaceId: 'ws-1',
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
        createWorkspaceInvite: () => ({
          workspaceId: 'ws-1',
          inviteCode: 'code',
          inviteHash: 'hash',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        approveWorkspaceJoin: async () => ({ approved: true, deviceId: 'dev-2', role: 'member' }),
        rejectWorkspaceJoin: async () => ({ rejected: true, requestId: 'req-1' }),
        revokeWorkspaceMember: async () => ({ revoked: true, deviceId: 'dev-2' }),
      },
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
    const cookieHeader = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

    const res = await fetch(`${origin}/api/agent-config/model-test`, {
      method: 'POST',
      headers: {
        origin,
        cookie: cookieHeader,
        'content-type': 'application/json',
        'x-starhive-features': 'agentConfig.v6',
      },
      body: JSON.stringify({
        deviceId: 'dev-mac',
        providerId: 'magpie',
        protocol: 'openai-responses',
        probeToolContract: true,
      }),
    })
    expect(res.status).toBe(200)
    const payload = (await res.json()) as {
      ok: boolean
      checks?: Array<{ protocol: string; toolContract?: { ok: boolean; responseModel?: string } }>
    }
    expect(payload.ok).toBe(true)
    expect(payload.checks).toHaveLength(2)
    expect(payload.checks?.[0]?.toolContract).toMatchObject({
      ok: true,
      responseModel: 'claude-3-7-sonnet',
    })
    expect(requestMock).toHaveBeenCalledWith(
      'dev-mac',
      'agentConfig.modelTest',
      { providerId: 'magpie', protocol: 'openai-responses', probeToolContract: true },
      30_000,
    )
  })

  it('P2-1: Desktop client-only mode falls back to online compute node and forwards providerId/protocol directly', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-web-server-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html><body>ok</body></html>')

    const requestMock = vi.fn(async () => ({ ok: true, latencyMs: 42 }))
    const router: PeerRouter = {
      ...makeRouter(),
      // Desktop ClientOnlyPeerRouter: selfDeviceId 非空，但自身不是在线 broker 节点
      selfDeviceId: 'desktop-client-1',
      isOnline: deviceId => deviceId === 'compute-old',
      listSummaries: () => [
        {
          deviceId: 'compute-old',
          hostname: 'compute-old',
          status: 'online',
          os: 'linux',
          arch: 'x64',
          version: '0.25.0',
          lastSeenAt: null,
          caps: ['fs', 'git'],
        },
      ],
      request: requestMock as unknown as PeerRouter['request'],
    }

    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const { ticket } = auth.issueTicket()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.29.1',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      zeroHubControl: {
        getWorkspaceStatus: () => ({
          workspaceId: 'ws-1',
          deviceId: 'desktop-client-1',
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
        createWorkspaceInvite: () => ({
          workspaceId: 'ws-1',
          inviteCode: 'code',
          inviteHash: 'hash',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        approveWorkspaceJoin: async () => ({ approved: true, deviceId: 'dev-2', role: 'member' }),
        rejectWorkspaceJoin: async () => ({ rejected: true, requestId: 'req-1' }),
        revokeWorkspaceMember: async () => ({ revoked: true, deviceId: 'dev-2' }),
      },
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
    const cookieHeader = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

    // 省略 deviceId 时自动回落到在线计算节点 compute-old 并透传 providerId 与 protocol
    const res = await fetch(`${origin}/api/agent-config/model-test`, {
      method: 'POST',
      headers: {
        origin,
        cookie: cookieHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ providerId: 'magpie', protocol: 'anthropic-messages' }),
    })
    expect(res.status).toBe(200)
    expect(requestMock).toHaveBeenCalledWith(
      'compute-old',
      'agentConfig.modelTest',
      { providerId: 'magpie', protocol: 'anthropic-messages' },
      30_000,
    )
  })

  it('projects/preserves agentConfig.v6 skill fields on GET/PUT, returns apiErrorResponseSchema-compliant 409 conflict with rev, and maps UNSUPPORTED_BY_DEVICE on sync to 501', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-web-server-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html><body>ok</body></html>')

    const router = makeRouter()
    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const { ticket } = auth.issueTicket()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })

    let storedConfig: import('@starhive/protocol').AgentConfig = {
      rev: 1,
      updatedAt: '2026-04-01T00:00:00.000Z',
      providers: [
        {
          id: 'default',
          name: 'Default',
          baseUrl: 'https://api.example.com',
          keySecret: { secretId: 'model.key' },
        },
      ],
      instructions: { text: '' },
      skillSources: [
        {
          id: 'src-1',
          name: 'Src 1',
          url: 'https://git.example.com/team/skills.git',
          defaultEngines: {
            codex: { enabled: true },
            agy: { enabled: true },
          },
          devices: ['dev-1'],
          syncDeviceId: 'dev-legacy',
        },
      ],
      skills: [
        {
          id: 'sk-1',
          name: 'sk-1',
          description: 'desc',
          body: 'body',
          files: [],
          engines: {
            codex: { enabled: true },
            agy: { enabled: true },
          },
          onlyDevices: ['dev-1'],
          env: { MY_VAR: { literal: 'abc' } },
        },
      ],
      mcp: [],
      engines: {
        agy: { enabled: true, authMode: 'subscription' },
        codex: { enabled: true, authMode: 'provider' },
        dsh: { enabled: true, authMode: 'provider' },
      },
      deviceOverrides: {},
    }

    const server = createMeshWebServer({
      webDir,
      version: '0.30.0',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getWorkspaceInfo: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-1',
        role: 'root',
        canWrite: true,
      }),
      zeroHubControl: {
        getWorkspaceStatus: () => ({
          workspaceId: 'ws-1',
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
        createWorkspaceInvite: () => ({
          workspaceId: 'ws-1',
          inviteCode: 'code',
          inviteHash: 'hash',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        approveWorkspaceJoin: async () => ({ approved: true, deviceId: 'dev-2', role: 'member' }),
        rejectWorkspaceJoin: async () => ({ rejected: true, requestId: 'req-1' }),
        revokeWorkspaceMember: async () => ({ revoked: true, deviceId: 'dev-2' }),
        getAgentConfig: () => ({
          config: storedConfig,
          secrets: {},
          devices: { 'dev-1': { appliedRev: 1, supportsV8: true } },
        }),
        putAgentConfig: async req => {
          if (req.rev !== storedConfig.rev) {
            return { ok: false, conflict: true, rev: storedConfig.rev }
          }
          storedConfig = { ...req.config, rev: storedConfig.rev + 1 }
          return { ok: true, rev: storedConfig.rev, updatedAt: '2026-04-01T00:02:00.000Z' }
        },
        syncAgentConfigSkillSource: async () => {
          const err = new Error('目标节点未支持 agentConfig.v8') as Error & { code: string }
          err.code = 'UNSUPPORTED_BY_DEVICE'
          throw err
        },
      },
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
    const cookieHeader = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

    // PUT：可保存指定成员设备的 skills-repo（syncDeviceId 留空）
    const v8Put = await fetch(`${origin}/api/agent-config`, {
      method: 'PUT',
      headers: {
        origin,
        cookie: cookieHeader,
        'content-type': 'application/json',
        'x-starhive-features':
          'agentConfig.v1,agentConfig.v2,agentConfig.v3,agentConfig.v4,agentConfig.v5,agentConfig.v6,agentConfig.v7,agentConfig.v8',
      },
      body: JSON.stringify({
        rev: storedConfig.rev,
        config: {
          ...storedConfig,
          skillSources: [
            {
              id: 'skills-repo',
              name: 'skills-repo',
              url: 'git@example.com:team/skills.git',
              subdir: 'skills',
              auth: { type: 'ssh' },
              defaultEngines: {
                codex: { enabled: true },
                agy: { enabled: true },
              },
              devices: ['dev-member-1'],
            },
          ],
        },
      }),
    })
    expect(v8Put.status).toBe(200)
    expect(storedConfig.skillSources?.[0]?.id).toBe('skills-repo')
    expect(storedConfig.skillSources?.[0]?.devices).toEqual(['dev-member-1'])
    expect(storedConfig.skillSources?.[0]?.syncDeviceId).toBeUndefined()

    // PUT 乐观并发冲突：返回 409，响应体符合 apiErrorResponseSchema 且附带服务端最新 rev
    const conflictPut = await fetch(`${origin}/api/agent-config`, {
      method: 'PUT',
      headers: {
        origin,
        cookie: cookieHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        rev: 1,
        config: storedConfig,
      }),
    })
    expect(conflictPut.status).toBe(409)
    const conflictBody = (await conflictPut.json()) as {
      error?: { code?: string; message?: string }
      rev?: number
    }
    expect(conflictBody).toMatchObject({
      error: { code: 'CONFLICT', message: expect.any(String) },
      rev: storedConfig.rev,
    })

    // 同步目标未支持 v8：返回 501 + 可读提示
    const syncRes = await fetch(`${origin}/api/agent-config/skill-sources/src-1/sync`, {
      method: 'POST',
      headers: { origin, cookie: cookieHeader },
    })
    expect(syncRes.status).toBe(501)
    const errJson = (await syncRes.json()) as { error?: { code?: string; message?: string } }
    expect(errJson.error?.code).toBe('UNSUPPORTED_BY_DEVICE')
  })

  it('handles PATCH /api/devices/:id for renaming & resetting devices, enforcing RBAC, validation, and same-origin', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-web-server-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html><body>ok</body></html>')

    const router = makeRouter()
    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const { ticket } = auth.issueTicket()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })

    let canWrite = true
    const renamedCalls: Array<{ deviceId: string; name: string | null }> = []
    const server = createMeshWebServer({
      webDir,
      version: '0.40.5',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getWorkspaceInfo: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-1',
        role: canWrite ? 'root' : 'member',
        canWrite,
      }),
      zeroHubControl: {
        getWorkspaceStatus: () => ({
          workspaceId: 'ws-1',
          deviceId: 'dev-1',
          role: canWrite ? 'root' : 'member',
          canWrite,
          isRoot: canWrite,
          configEpoch: 1,
          memberCount: 1,
          revokedCount: 0,
          pendingJoinCount: 0,
          members: [],
          pendingRequests: [],
        }),
        createWorkspaceInvite: () => ({
          workspaceId: 'ws-1',
          inviteCode: 'code',
          inviteHash: 'hash',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        approveWorkspaceJoin: async () => ({ approved: true, deviceId: 'dev-2', role: 'member' }),
        rejectWorkspaceJoin: async () => ({ rejected: true, requestId: 'req-1' }),
        revokeWorkspaceMember: async () => ({ revoked: true, deviceId: 'dev-2' }),
        renameDevice: async (deviceId, name) => {
          renamedCalls.push({ deviceId, name })
          const trimmed = name === null ? '' : name.trim()
          const customName = trimmed.length === 0 || trimmed === 'alpha-host' ? null : trimmed
          return {
            device: {
              deviceId,
              hostname: customName ?? 'alpha-host',
              os: 'linux',
              arch: 'x64',
              version: '0.40.5',
              status: 'online',
              lastSeenAt: '2026-04-01T00:00:00.000Z',
            },
            systemHostname: 'alpha-host',
            customName,
          }
        },
      },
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
    const cookieHeader = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

    // 1. Trusted rename succeeds
    const renameRes = await fetch(`${origin}/api/devices/dev-1`, {
      method: 'PATCH',
      headers: {
        origin,
        cookie: cookieHeader,
        'content-type': 'application/json',
        'x-starhive-features': 'engines.v1,engines.v2,mesh.v1',
      },
      body: JSON.stringify({ name: '生产主节点' }),
    })
    expect(renameRes.status).toBe(200)
    expect(await renameRes.json()).toMatchObject({
      device: { deviceId: 'dev-1', hostname: '生产主节点' },
      systemHostname: 'alpha-host',
      customName: '生产主节点',
    })

    // 2. Reset to default with null
    const resetRes = await fetch(`${origin}/api/devices/dev-1`, {
      method: 'PATCH',
      headers: { origin, cookie: cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ name: null }),
    })
    expect(resetRes.status).toBe(200)
    expect(await resetRes.json()).toMatchObject({
      device: { deviceId: 'dev-1', hostname: 'alpha-host' },
      systemHostname: 'alpha-host',
      customName: null,
    })

    // 3. Invalid payload rejected with 400
    const badRes = await fetch(`${origin}/api/devices/dev-1`, {
      method: 'PATCH',
      headers: { origin, cookie: cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'line1\nline2' }),
    })
    expect(badRes.status).toBe(400)

    // 4. Cross-origin PATCH rejected with 403
    const crossOriginRes = await fetch(`${origin}/api/devices/dev-1`, {
      method: 'PATCH',
      headers: {
        origin: 'https://evil.example',
        cookie: cookieHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'hacked' }),
    })
    expect(crossOriginRes.status).toBe(403)

    // 5. Untrusted role rejected with 403
    canWrite = false
    const forbiddenRes = await fetch(`${origin}/api/devices/dev-1`, {
      method: 'PATCH',
      headers: { origin, cookie: cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'denied' }),
    })
    expect(forbiddenRes.status).toBe(403)
    expect(renamedCalls).toHaveLength(2)
  })

  it('maps WorkspaceStoreError(NOT_A_MEMBER) from controller to HTTP 403 UNAUTHORIZED', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-web-server-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html><body>ok</body></html>')

    const router = makeRouter()
    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const { ticket } = auth.issueTicket()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.161.0',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getWorkspaceInfo: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-1',
        role: 'member',
        canWrite: true,
      }),
      zeroHubControl: {
        getWorkspaceStatus: () => ({
          workspaceId: 'ws-1',
          deviceId: 'dev-1',
          role: 'member',
          canWrite: true,
          isRoot: false,
          configEpoch: 1,
          memberCount: 1,
          revokedCount: 0,
          pendingJoinCount: 0,
          members: [],
          pendingRequests: [],
        }),
        createWorkspaceInvite: () => {
          const err = new Error('当前设备不是工作区成员') as Error & { code: string }
          err.code = 'NOT_A_MEMBER'
          throw err
        },
        approveWorkspaceJoin: async () => ({ approved: true, deviceId: 'dev-2', role: 'member' }),
        rejectWorkspaceJoin: async () => ({ rejected: true, requestId: 'req-1' }),
        revokeWorkspaceMember: async () => ({ revoked: true, deviceId: 'dev-2' }),
      },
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
    const cookieHeader = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

    const res = await fetch(`${origin}/api/workspace/invites`, {
      method: 'POST',
      headers: { origin, cookie: cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error?: { code?: string; message?: string } }
    expect(body.error?.code).toBe('UNAUTHORIZED')
    expect(body.error?.message).toContain('当前设备不是工作区成员')
  })
})
