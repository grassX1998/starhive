import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ENGINE_LOCK,
  FEATURE_HEADER,
  type DeviceSummary,
  type EngineStatusMap,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { LocalWebAuth } from '../auth/localAuth.js'
import { createMeshWebServer } from '../server.js'
import type { PeerRouter, WebLogger, WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import { MeshUiHub } from '../ui/hub.js'

const silentLogger: WebLogger = {
  info() {},
  warn() {},
  error() {},
}

function makeDevice(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    deviceId: 'dev-linux',
    hostname: 'VM-0-5-ubuntu',
    os: 'linux',
    arch: 'x64',
    version: '0.43.0',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    engines: {
      claude: { status: 'ready', activeVersion: '2.1.100', auth: { loggedIn: true, account: 'a@b.c' } },
      codex: { status: 'missing' },
      opencode: { status: 'missing' },
      dsh: { status: 'ready', activeVersion: '0.12.0' },
      agy: { status: 'missing', auth: { loggedIn: false } },
    },
    ...overrides,
  }
}

function makeRouter(devices: DeviceSummary[], opts?: {
  features?: Record<string, Set<string>>
}): PeerRouter {
  const byId = new Map(devices.map(d => [d.deviceId, d]))
  const hasFeat = (deviceId: string, feat: string): boolean => {
    const custom = opts?.features?.[deviceId]
    if (custom !== undefined) return custom.has(feat)
    return true
  }
  return {
    selfDeviceId: devices[0]?.deviceId ?? 'dev-self',
    isOnline: id => byId.get(id)?.status === 'online',
    hasCap: () => true,
    hasFeature: (id, feat) => hasFeat(id, feat),
    hasEnginesV2: id => hasFeat(id, 'engines.v1') && hasFeat(id, 'engines.v2'),
    currentGen: () => 1,
    getSummary: id => byId.get(id),
    listSummaries: () => [...byId.values()],
    getLinkMode: id => (byId.get(id)?.status === 'online' ? 'direct' : 'offline'),
    request: vi.fn(async () => ({}) as never),
    startExec: vi.fn(async () => undefined),
    hasActiveExec: () => false,
    sendTerminalFrame: () => true,
    listProjects: async () => [],
    addProject: async (deviceId, path) => ({ deviceId, path, addedAt: new Date().toISOString() }),
    deleteProject: async () => undefined,
  }
}

describe('MeshWebServer engine management routes', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  async function startTestServer(params: {
    router: PeerRouter
    controller?: ZeroHubWebController
    getWorkspaceInfo?: () => WorkspaceRuntimeInfo | undefined
  }) {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-engines-route-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')
    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const { ticket } = auth.issueTicket()
    const uiHub = new MeshUiHub({ router: params.router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.43.0',
      startedAt: new Date().toISOString(),
      auth,
      router: params.router,
      uiHub,
      ...(params.getWorkspaceInfo !== undefined ? { getWorkspaceInfo: params.getWorkspaceInfo } : {}),
      ...(params.controller !== undefined ? { zeroHubControl: params.controller } : {}),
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
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!
    return { origin, cookie, uiHub }
  }

  function makeController(overrides: Partial<ZeroHubWebController> = {}): ZeroHubWebController {
    return {
      getWorkspaceStatus: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-root',
        role: 'root',
        canWrite: true,
        isRoot: true,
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
      approveWorkspaceJoin: async () => ({ approved: true, deviceId: 'd', role: 'untrusted' }),
      rejectWorkspaceJoin: async () => ({ rejected: true, requestId: 'r' }),
      revokeWorkspaceMember: async () => ({ revoked: true, deviceId: 'd' }),
      ...overrides,
    }
  }

  it('serves all 9 migrated engine routes and respects REST feature projection & write role guards', async () => {
    const dev = makeDevice()
    const router = makeRouter([dev])
    let role: 'root' | 'trusted' | 'untrusted' = 'root'
    const now = new Date().toISOString()

    const getDeviceEngines = vi.fn(() => ({
      policy: 'manual' as const,
      engines: dev.engines as EngineStatusMap,
    }))
    const updateDeviceEnginePolicy = vi.fn(async (_id: string, policy: 'auto' | 'manual' | 'off') => ({
      policy,
    }))
    const ensureDeviceEngine = vi.fn(
      async (_id: string, engine: 'agy' | 'claude' | 'codex' | 'opencode' | 'dsh') => ({
        engine,
        version: ENGINE_LOCK[engine]?.['linux-x64'].version ?? 'system',
      }),
    )
    const updateDeviceSystemEngine = vi.fn(
      async (_id: string, engine: 'agy' | 'claude' | 'codex' | 'opencode' | 'dsh') => ({
        engine,
        accepted: true as const,
      }),
    )
    const updateSystemEngineAll = vi.fn(
      async (engine: 'agy' | 'claude' | 'codex' | 'opencode' | 'dsh') => ({
        engine,
        dispatched: ['dev-linux'],
        results: [{ deviceId: 'dev-linux', hostname: 'VM-0-5-ubuntu', status: 'accepted' as const }],
      }),
    )
    const checkEngineUpdates = vi.fn(async () => ({
      checkedAt: now,
      engines: [
        {
          engine: 'agy' as const,
          lockedVersion: ENGINE_LOCK.agy['linux-x64'].version,
          configuredVersion: ENGINE_LOCK.agy['linux-x64'].version,
          latestVersion: '1.6.0',
        },
      ],
    }))
    const updateEngineVersions = vi.fn(async () => ({
      rev: 7,
      updatedAt: now,
      dispatched: [{ deviceId: 'dev-linux', engine: 'agy' as const, version: '1.6.0' }],
    }))
    const getEngineAutoUpdateStatus = vi.fn(() => ({
      running: false,
      lastCheckedAt: now,
      items: [{ engine: 'agy' as const, effectiveEnabled: true, status: 'up-to-date' as const }],
    }))
    const runEngineAutoUpdate = vi.fn(async () => ({
      checkedAt: now,
      items: [{ engine: 'agy' as const, effectiveEnabled: true, status: 'updated' as const, toVersion: '1.6.0' }],
    }))

    const controller = makeController({
      getAgentConfig: () => ({
        config: {
          rev: 7,
          updatedAt: now,
          model: { name: 'm', baseUrl: 'https://a.invalid', keySecret: { secretId: 'k' }, defaultModels: {} },
          instructions: { text: '' },
          skills: [],
          mcp: [],
          agents: [],
          engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
          deviceOverrides: {},
        },
        secrets: {},
        devices: {},
      }),
      getDeviceEngines,
      updateDeviceEnginePolicy,
      ensureDeviceEngine,
      updateDeviceSystemEngine,
      updateSystemEngineAll,
      checkEngineUpdates,
      updateEngineVersions,
      getEngineAutoUpdateStatus,
      runEngineAutoUpdate,
    })

    const { origin, cookie, uiHub } = await startTestServer({
      router,
      controller,
      getWorkspaceInfo: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-root',
        role,
        canWrite: role !== 'untrusted',
      }),
    })
    const agentConfigChangedSpy = vi.spyOn(uiHub, 'agentConfigChanged')
    const fullHeaders = {
      origin,
      cookie,
      'content-type': 'application/json',
      [FEATURE_HEADER]: 'engines.v1,engines.v2,agentConfig.v3',
    }

    // 1. GET /api/devices/:id/engines (full vs legacy feature headers)
    const fullGet = await fetch(`${origin}/api/devices/dev-linux/engines`, {
      headers: { cookie, [FEATURE_HEADER]: 'engines.v1,engines.v2,agentConfig.v3' },
    })
    expect(fullGet.status).toBe(200)
    const fullBody = (await fullGet.json()) as { policy: string; engines: EngineStatusMap }
    expect(fullBody.policy).toBe('manual')
    expect(fullBody.engines.agy).toBeDefined()
    expect(fullBody.engines.dsh).toEqual({ status: 'ready', activeVersion: '0.12.0' })
    expect(fullBody.engines.claude.auth?.loggedIn).toBe(true)

    // 2. PUT /api/devices/:id/engines/policy
    const putPolicy = await fetch(`${origin}/api/devices/dev-linux/engines/policy`, {
      method: 'PUT',
      headers: fullHeaders,
      body: JSON.stringify({ policy: 'off' }),
    })
    expect(putPolicy.status).toBe(200)
    expect(await putPolicy.json()).toEqual({ policy: 'off' })
    expect(updateDeviceEnginePolicy).toHaveBeenCalledWith('dev-linux', 'off')

    // 3. POST /api/devices/:id/engines/:engine/ensure
    const ensureRes = await fetch(`${origin}/api/devices/dev-linux/engines/agy/ensure`, {
      method: 'POST',
      headers: fullHeaders,
      body: JSON.stringify({}),
    })
    expect(ensureRes.status).toBe(200)
    expect(await ensureRes.json()).toEqual({
      engine: 'agy',
      version: ENGINE_LOCK.agy['linux-x64'].version,
    })
    expect(ensureDeviceEngine).toHaveBeenCalledWith('dev-linux', 'agy')

    // 4. POST /api/devices/:id/engines/:engine/update
    const updateOne = await fetch(`${origin}/api/devices/dev-linux/engines/agy/update`, {
      method: 'POST',
      headers: fullHeaders,
      body: JSON.stringify({}),
    })
    expect(updateOne.status).toBe(200)
    expect(await updateOne.json()).toEqual({ engine: 'agy', accepted: true })

    // 5. POST /api/agent-config/engines/system-update
    const bulkRes = await fetch(`${origin}/api/agent-config/engines/system-update`, {
      method: 'POST',
      headers: fullHeaders,
      body: JSON.stringify({ engine: 'agy' }),
    })
    expect(bulkRes.status).toBe(200)
    expect((await bulkRes.json()).dispatched).toEqual(['dev-linux'])

    // 6. GET /api/agent-config/engines/check-updates
    const checkRes = await fetch(`${origin}/api/agent-config/engines/check-updates`, {
      headers: { cookie },
    })
    expect(checkRes.status).toBe(200)
    expect((await checkRes.json()).engines[0].latestVersion).toBe('1.6.0')

    // 7. PUT /api/agent-config/engines/versions
    const verRes = await fetch(`${origin}/api/agent-config/engines/versions`, {
      method: 'PUT',
      headers: fullHeaders,
      body: JSON.stringify({ targets: { agy: '1.6.0' }, applyOnline: true }),
    })
    expect(verRes.status).toBe(200)
    expect((await verRes.json()).rev).toBe(7)
    expect(agentConfigChangedSpy).toHaveBeenCalledWith(7)

    // 8. GET /api/agent-config/engines/auto-update
    const autoStatus = await fetch(`${origin}/api/agent-config/engines/auto-update`, {
      headers: { cookie },
    })
    expect(autoStatus.status).toBe(200)
    expect((await autoStatus.json()).items[0].status).toBe('up-to-date')

    // 9. POST /api/agent-config/engines/auto-update/run
    const autoRun = await fetch(`${origin}/api/agent-config/engines/auto-update/run`, {
      method: 'POST',
      headers: fullHeaders,
      body: JSON.stringify({ engine: 'agy' }),
    })
    expect(autoRun.status).toBe(200)
    expect(runEngineAutoUpdate).toHaveBeenCalledWith('agy')

    // 10. Trusted role also allowed (including dsh ensure & update)
    role = 'trusted'
    const trustedEnsure = await fetch(`${origin}/api/devices/dev-linux/engines/claude/ensure`, {
      method: 'POST',
      headers: fullHeaders,
      body: JSON.stringify({}),
    })
    expect(trustedEnsure.status).toBe(200)
    const dshEnsure = await fetch(`${origin}/api/devices/dev-linux/engines/dsh/ensure`, {
      method: 'POST',
      headers: fullHeaders,
      body: JSON.stringify({}),
    })
    expect(dshEnsure.status).toBe(200)
    expect(await dshEnsure.json()).toEqual({
      engine: 'dsh',
      version: 'system',
    })
    const dshUpdate = await fetch(`${origin}/api/devices/dev-linux/engines/dsh/update`, {
      method: 'POST',
      headers: fullHeaders,
      body: JSON.stringify({}),
    })
    expect(dshUpdate.status).toBe(200)
    expect(await dshUpdate.json()).toEqual({ engine: 'dsh', accepted: true })

    // 11. Untrusted role is rejected with 403 on all management Web UI / API routes (read and write)
    role = 'untrusted'
    for (const [method, path, body] of [
      ['PUT', '/api/devices/dev-linux/engines/policy', { policy: 'auto' }],
      ['POST', '/api/devices/dev-linux/engines/agy/ensure', {}],
      ['POST', '/api/devices/dev-linux/engines/agy/update', {}],
      ['POST', '/api/agent-config/engines/system-update', { engine: 'agy' }],
      ['PUT', '/api/agent-config/engines/versions', { targets: { agy: '1.6.0' } }],
      ['POST', '/api/agent-config/engines/auto-update/run', {}],
    ] as const) {
      const blocked = await fetch(`${origin}${path}`, {
        method,
        headers: fullHeaders,
        body: JSON.stringify(body),
      })
      expect(blocked.status, `${method} ${path} should return 403 for untrusted`).toBe(403)
    }

    expect((await fetch(`${origin}/api/devices/dev-linux/engines`, { headers: { cookie } })).status).toBe(403)
    expect((await fetch(`${origin}/api/agent-config/engines/check-updates`, { headers: { cookie } })).status).toBe(403)
    expect((await fetch(`${origin}/api/agent-config/engines/auto-update`, { headers: { cookie } })).status).toBe(403)
  })

  it('handles unknown engine/device, offline, unsupported feature/platform, invalid body and preserves probe-auth/login routes', async () => {
    const linux = makeDevice({ deviceId: 'dev-linux', status: 'online' })
    const offline = makeDevice({ deviceId: 'dev-offline', status: 'offline' })
    const legacy = makeDevice({ deviceId: 'dev-legacy', status: 'online' })
    const win = makeDevice({ deviceId: 'dev-win', os: 'win32', arch: 'x64', status: 'online' })

    const router = makeRouter([linux, offline, legacy, win], {
      features: {
        'dev-linux': new Set(['engines.v1', 'engines.v2', 'agentConfig.v3']),
        'dev-offline': new Set(['engines.v1', 'engines.v2']),
        'dev-legacy': new Set(['engines.v1']),
        'dev-win': new Set(['engines.v1', 'engines.v2']),
      },
    })
    const sampleSession = {
      sessionId: 'sess-1',
      engine: 'claude',
      status: 'awaiting_browser',
      needsInput: true,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }
    router.request = vi.fn(async (_deviceId, op) => {
      if (op === 'engines.probeAuth') return { engines: linux.engines } as never
      if (op === 'engines.loginStart' || op === 'engines.loginSubmit') {
        return { session: sampleSession } as never
      }
      if (op === 'engines.loginPoll') {
        return { session: sampleSession, engines: linux.engines } as never
      }
      return {} as never
    })

    // Without zeroHubControl: fallback paths for GET /engines, POST /ensure, POST /update
    const { origin, cookie } = await startTestServer({ router })
    const headers = { origin, cookie, 'content-type': 'application/json' }

    // Unknown device -> 404
    expect((await fetch(`${origin}/api/devices/nope/engines`, { headers: { cookie } })).status).toBe(404)
    expect(
      (await fetch(`${origin}/api/devices/nope/engines/agy/ensure`, { method: 'POST', headers, body: '{}' })).status,
    ).toBe(404)

    // Unknown engine -> 404
    expect(
      (await fetch(`${origin}/api/devices/dev-linux/engines/bogus/ensure`, { method: 'POST', headers, body: '{}' })).status,
    ).toBe(404)

    // Offline -> 409
    expect(
      (await fetch(`${origin}/api/devices/dev-offline/engines/agy/ensure`, { method: 'POST', headers, body: '{}' })).status,
    ).toBe(409)

    // Missing engines.v2 for agy -> 501
    expect(
      (await fetch(`${origin}/api/devices/dev-legacy/engines/agy/ensure`, { method: 'POST', headers, body: '{}' })).status,
    ).toBe(501)

    // Supported win32/x64 for agy -> 200; unsupported win32/x64 for claude -> 400
    expect(
      (await fetch(`${origin}/api/devices/dev-win/engines/agy/ensure`, { method: 'POST', headers, body: '{}' })).status,
    ).toBe(200)
    expect(
      (await fetch(`${origin}/api/devices/dev-win/engines/claude/ensure`, { method: 'POST', headers, body: '{}' })).status,
    ).toBe(400)

    // Invalid body -> 400
    expect(
      (await fetch(`${origin}/api/devices/dev-linux/engines/agy/ensure`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ unexpected: true }),
      })).status,
    ).toBe(400)

    // Valid fallback ensure -> 200 and dispatches engines.ensure RPC
    const okEnsure = await fetch(`${origin}/api/devices/dev-linux/engines/agy/ensure`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    expect(okEnsure.status).toBe(200)
    expect(router.request).toHaveBeenCalledWith('dev-linux', 'engines.ensure', {
      engine: 'agy',
      version: ENGINE_LOCK.agy['linux-x64'].version,
    })

    // Existing probe-auth and login/start routes still work unchanged
    const probeRes = await fetch(`${origin}/api/devices/dev-linux/engines/probe-auth`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    expect(probeRes.status).toBe(200)

    const loginRes = await fetch(`${origin}/api/devices/dev-linux/engines/claude/login/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    expect(loginRes.status).toBe(200)

    const pollRes = await fetch(`${origin}/api/devices/dev-linux/engines/login/sess-1`, {
      headers: { cookie, [FEATURE_HEADER]: 'engines.v1,engines.v2,agentConfig.v3' },
    })
    expect(pollRes.status).toBe(200)
    const pollBody = (await pollRes.json()) as { engines?: EngineStatusMap }
    expect(pollBody.engines?.agy).toBeDefined()
    expect(pollBody.engines?.claude.auth?.loggedIn).toBe(true)

    const submitRes = await fetch(`${origin}/api/devices/dev-linux/engines/login/sess-1/submit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: 'code-123' }),
    })
    expect(submitRes.status).toBe(200)

    const cancelRes = await fetch(`${origin}/api/devices/dev-linux/engines/login/sess-1/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    expect(cancelRes.status).toBe(200)
  })
})
