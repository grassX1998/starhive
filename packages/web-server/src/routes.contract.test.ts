import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  ENGINE_LOCK,
  type AgentConfig,
  type AgentConfigSkillSourceSyncResponse,
  type DesktopStatusResponse,
  type DeviceSummary,
  type EngineStatusMap,
  type UsageQueryResponse,
} from '@starhive/protocol'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { ADMIN_COOKIE_NAME, DESKTOP_COOKIE_NAME } from './auth/cookies.js'
import { createMeshWebServer, type MeshWebServer } from './server.js'
import type {
  DesktopPairingController,
  PeerRouter,
  WebAuthProvider,
  ZeroHubWebController,
} from './types.js'
import { MeshUiHub } from './ui/hub.js'

const WEB_API_FILES = [
  'packages/web/src/api/agentConfig.ts',
  'packages/web/src/api/devices.ts',
  'packages/web/src/api/projects.ts',
  'packages/web/src/api/workspace.ts',
]

function extractFrontendRoutes(): Array<{ file: string; method: string; rawPath: string; path: string }> {
  const repoRoot = resolve(import.meta.dirname, '../../..')
  const routes: Array<{ file: string; method: string; rawPath: string; path: string }> = []
  const callRe = /this\.request\(\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*([^,\n]+)\s*,/g

  for (const rel of WEB_API_FILES) {
    const content = readFileSync(join(repoRoot, rel), 'utf8')
    let match: RegExpExecArray | null
    while ((match = callRe.exec(content)) !== null) {
      const method = match[1] as string
      const pathExpr = (match[2] as string).trim()

      // 解析字符串字面量、模板字面量或条件表达式中的路径
      let rawPath = ''
      if (pathExpr.startsWith("'") && pathExpr.endsWith("'")) {
        rawPath = pathExpr.slice(1, -1)
      } else if (pathExpr.startsWith('`') && pathExpr.endsWith('`')) {
        rawPath = pathExpr.slice(1, -1)
      } else if (pathExpr.includes('/api/usage')) {
        rawPath = '/api/usage'
      } else {
        throw new Error(`无法解析前端 API 路径表达式: ${rel} -> ${pathExpr}`)
      }

      const concretePath = rawPath
        .replace(/\$\{suffix\}/g, '')
        .replace(/\$\{encodeURIComponent\(deviceId\)\}/g, 'dev-1')
        .replace(/\$\{encodeURIComponent\(engine\)\}/g, 'codex')
        .replace(/\$\{encodeURIComponent\(secretId\)\}/g, 'sec-1')
        .replace(/\$\{encodeURIComponent\(skillId\)\}/g, 'skill-1')
        .replace(/\$\{encodeURIComponent\(sourceId\)\}/g, 'src-1')
        .replace(/\$\{encodeURIComponent\(name\)\}/g, 'shell-1')
        .replace(/\$\{encodeURIComponent\(execId\)\}/g, 'exec-1')
        .replace(/\$\{encodeURIComponent\(sessionId\)\}/g, 'login-1')
        .replace(/\$\{encodeURIComponent\(requestId\)\}/g, 'req-1')
        .replace(/\$\{encodeURIComponent\(accountId\)\}/g, 'acc_a1b2c3d4e5f6')

      routes.push({ file: rel, method, rawPath, path: concretePath })
    }
  }
  return routes
}

function makeEngineStatusMap(): EngineStatusMap {
  return {
    codex: { status: 'ready', activeVersion: ENGINE_LOCK.codex['linux-x64'].version },
    agy: { status: 'ready', activeVersion: ENGINE_LOCK.agy['linux-x64'].version },
  }
}

function makeDevice(hostname = 'node-alpha'): DeviceSummary {
  return {
    deviceId: 'dev-1',
    hostname,
    os: 'linux',
    arch: 'x64',
    version: '0.35.0',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    caps: ['fs', 'git', 'tailnet-admin'],
    engines: makeEngineStatusMap(),
  }
}

function makeAgentConfig(): AgentConfig {
  return {
    rev: 1,
    updatedAt: new Date().toISOString(),
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider' },
      dsh: { enabled: true, authMode: 'provider' },
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    deviceOverrides: {},
    accounts: [
      {
        id: 'acc_a1b2c3d4e5f6',
        engine: 'agy',
        label: 'Test Account',
        hostDeviceId: 'dev-1',
        storageKind: 'managed',
        sharedTo: 'all',
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ],
  }
}

describe('web-server REST 路由契约测试', () => {
  let tmpDir: string
  let server: MeshWebServer
  let baseUrl: string
  let device: DeviceSummary
  let routerRequestSpy: ReturnType<typeof vi.fn>
  let createDirectUpdateSpy: ReturnType<typeof vi.fn>

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'starhive-routes-contract-'))
    writeFileSync(join(tmpDir, 'index.html'), '<!doctype html><html></html>')

    device = makeDevice()
    let enginePolicy: 'auto' | 'manual' | 'off' = 'auto'
    const config = makeAgentConfig()

    routerRequestSpy = vi.fn(async (_deviceId: string, op: string) => {
      switch (op) {
        case 'session.list':
          return { sessions: [] }
        case 'session.create':
          return {
            session: {
              name: 'shell-1',
              kind: 'shell',
              cwd: '/tmp',
              createdAt: new Date().toISOString(),
            },
          }
        case 'session.kill':
        case 'exec.kill':
        case 'engines.ensure':
        case 'engines.updateSystem':
        case 'engines.loginCancel':
          return { ok: true }
        case 'node.webConfig.get':
        case 'node.webConfig.set':
          return {
            enabled: true,
            bind: 'loopback',
            port: 8443,
            activeUrls: ['http://127.0.0.1:8443'],
          }
        case 'engines.probeAuth':
          return { engines: makeEngineStatusMap() }
        case 'engines.loginStart':
        case 'engines.loginSubmit':
          return {
            session: {
              sessionId: 'login-1',
              engine: 'agy',
              status: 'awaiting_browser',
              needsInput: false,
              startedAt: Date.now(),
              updatedAt: Date.now(),
            },
          }
        case 'engines.loginPoll':
          return {
            session: {
              sessionId: 'login-1',
              engine: 'agy',
              status: 'succeeded',
              needsInput: false,
              startedAt: Date.now(),
              updatedAt: Date.now(),
            },
            engines: makeEngineStatusMap(),
          }
        case 'account.status':
          return {
            snapshot: {
              accountId: 'acc_a1b2c3d4e5f6',
              engine: 'agy',
              authState: 'ok',
              activeSessions: 0,
              updatedAtMs: Date.now(),
            },
          }
        case 'agentConfig.modelTest':
          return { ok: true, latencyMs: 12 }
        case 'tailnet.policy.get':
          return {
            supported: true,
            managed: true,
            policyMode: 'database',
            revision: 1,
            model: { groups: {}, hosts: {}, tagOwners: {}, acls: [] },
            history: [],
          }
        case 'tailnet.policy.validate':
          return { ok: true, warnings: [], errors: [], previewJson: '{}' }
        case 'tailnet.policy.publish':
        case 'tailnet.policy.rollback':
          return { ok: true, revision: 2 }
        case 'tailnet.policy.simulate':
          return { allowed: true, matchedRules: [] }
        default:
          return {}
      }
    })

    const router: PeerRouter = {
      selfDeviceId: 'dev-1',
      isOnline: id => id === 'dev-1',
      hasCap: (id, cap) => id === 'dev-1' && (cap === 'tailnet-admin' || cap === 'fs' || cap === 'git'),
      currentGen: () => 1,
      getSummary: id => (id === 'dev-1' ? device : undefined),
      listSummaries: () => [device],
      getLinkMode: id => (id === 'dev-1' ? 'local' : 'offline'),
      request: routerRequestSpy as PeerRouter['request'],
      startExec: vi.fn(async () => undefined),
      hasActiveExec: () => true,
      sendTerminalFrame: () => true,
      listProjects: async () => [],
      addProject: async (deviceId, path) => ({ deviceId, path, addedAt: new Date().toISOString() }),
      deleteProject: async () => undefined,
      queryUsage: async () =>
        ({
          range: '7d',
          generatedAt: new Date().toISOString(),
          from: new Date().toISOString(),
          to: new Date().toISOString(),
          totals: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            requestCount: 0,
          },
          byDay: [],
          byDevice: [],
          byProject: [],
          byEngine: [],
          byModel: [],
          devices: [],
          projects: [],
          pricingMissing: false,
        }) as unknown as UsageQueryResponse,
    }

    const auth: WebAuthProvider = {
      sessionTtlMs: 3600_000,
      login: token =>
        token === 'ok-token'
          ? { cookieValue: 'admin-cookie', expiresAt: new Date(Date.now() + 3600_000).toISOString() }
          : undefined,
      loginWithTicket: ticket =>
        ticket === 'ok-ticket'
          ? { cookieValue: 'admin-cookie', expiresAt: new Date(Date.now() + 3600_000).toISOString() }
          : undefined,
      verifySessionPrincipal: cookie =>
        cookie === 'admin-cookie'
          ? { kind: 'local-admin', id: 'local-admin', role: 'admin', authMethod: 'token' }
          : undefined,
      verifySession: cookie => cookie === 'admin-cookie',
      verifyDesktopSecret: secret =>
        secret === 'desktop-secret'
          ? { kind: 'desktop', id: 'desktop-1', role: 'root', authMethod: 'desktop-ipc' }
          : undefined,
      logout: () => undefined,
    }

    const desktopStatus = {
      mode: 'paired',
      state: 'paired',
      deviceId: 'desktop-1',
    } as unknown as DesktopStatusResponse
    const desktopPairing: DesktopPairingController = {
      getStatus: () => desktopStatus,
      startPairing: async () => desktopStatus,
      cancelPairing: async () => desktopStatus,
      importBundle: async () => desktopStatus,
      attachLocalBroker: async () => desktopStatus,
    }

    const zeroHubControl: ZeroHubWebController = {
      getWorkspaceStatus: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-1',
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
        inviteCode: 'INV-123',
        inviteHash: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
      approveWorkspaceJoin: async () => ({ approved: true, deviceId: 'dev-2', role: 'member' }),
      rejectWorkspaceJoin: async requestId => ({ rejected: true, requestId }),
      revokeWorkspaceMember: async deviceId => ({ revoked: true, deviceId }),
      renameDevice: async (deviceId, name) => {
        const customName = name === null || name.trim() === '' ? null : name.trim()
        device = { ...device, hostname: customName ?? 'node-alpha' }
        return { device, systemHostname: 'node-alpha', customName }
      },
      getDeviceEngines: () => ({ policy: enginePolicy, engines: makeEngineStatusMap() }),
      updateDeviceEnginePolicy: async (_deviceId, policy) => {
        enginePolicy = policy
        return { policy }
      },
      ensureDeviceEngine: async (_deviceId, engine) => ({
        engine,
        version: ENGINE_LOCK[engine]?.['linux-x64'].version ?? '1.0.0',
      }),
      updateDeviceSystemEngine: async (_deviceId, engine) => ({ engine, accepted: true }),
      getAgentConfig: () => ({
        config,
        secrets: {},
        devices: {},
      }),
      putAgentConfig: async () => ({ ok: true, rev: 2, updatedAt: new Date().toISOString() }),
      putAgentConfigSecret: async secretId => ({
        secretId,
        set: true,
        updatedAt: new Date().toISOString(),
      }),
      deleteAgentConfigSecret: async secretId => ({ secretId, set: false }),
      uploadAgentConfigSkillFile: () => ({
        file: {
          path: 'demo.txt',
          sha256: 'b'.repeat(64),
          size: 4,
          executable: false,
        },
      }),
      syncAgentConfigSkillSource: async sourceId =>
        ({
          sourceId,
          rev: 2,
          changed: false,
          added: 0,
          updated: 0,
          removed: 0,
          syncedAt: new Date().toISOString(),
        }) as unknown as AgentConfigSkillSourceSyncResponse,
      syncAgentConfigProviderModels: async () => ({
        changed: false,
        results: [{ providerId: 'p1', ok: true, count: 1, models: [{ id: 'claude-sonnet-4' }] }],
      }),
      scanAgentConfigImport: async () => ({
        scanId: 'scan-1',
        skills: [],
        mcp: [],
        agents: [],
        plugins: [],
        hooks: [],
      }),
      applyAgentConfigImport: async () => ({ ok: true }),
      updateSystemEngineAll: async engine => ({
        engine,
        dispatched: ['dev-1'],
        results: [{ deviceId: 'dev-1', hostname: device.hostname, status: 'accepted' }],
      }),
      checkEngineUpdates: async () => ({
        checkedAt: new Date().toISOString(),
        engines: [
          {
            engine: 'codex',
            lockedVersion: ENGINE_LOCK.codex['linux-x64'].version,
            configuredVersion: ENGINE_LOCK.codex['linux-x64'].version,
            latestVersion: ENGINE_LOCK.codex['linux-x64'].version,
          },
        ],
      }),
      updateEngineVersions: async () => ({
        rev: 2,
        updatedAt: new Date().toISOString(),
        dispatched: [],
      }),
      getEngineAutoUpdateStatus: () => ({
        running: false,
        items: [{ engine: 'agy', effectiveEnabled: false, status: 'idle' }],
      }),
      runEngineAutoUpdate: async () => ({
        checkedAt: new Date().toISOString(),
        items: [{ engine: 'agy', effectiveEnabled: false, status: 'skipped' }],
      }),
      getGitHubReleases: () => ({
        syncing: false,
        source: {
          enabled: true,
          repo: 'example/starhive',
          apiBaseUrl: 'https://api.github.com',
          pollIntervalMs: 900_000,
          includePrerelease: false,
          hasToken: false,
        },
        autoUpdate: { devices: {} },
        releases: [],
      }),
      updateReleaseSource: async () => ({
        enabled: true,
        repo: 'example/starhive',
        apiBaseUrl: 'https://api.github.com',
        pollIntervalMs: 900_000,
        includePrerelease: false,
        hasToken: false,
      }),
      syncGitHubReleases: async () => ({
        importedCount: 0,
        notModified: true,
        state: {
          syncing: false,
          source: {
            enabled: true,
            repo: 'example/starhive',
            apiBaseUrl: 'https://api.github.com',
            pollIntervalMs: 900_000,
            includePrerelease: false,
            hasToken: false,
          },
          autoUpdate: { devices: {} },
          releases: [],
        },
      }),
      setAutoUpdate: async () => ({ devices: {} }),
      listUpdates: () => [],
      createDirectUpdate: (createDirectUpdateSpy = vi.fn(async (target: string, version: string) => ({
        update: {
          updateId: 'upd-1',
          target,
          from: '0.35.0',
          to: version,
          status: 'pending' as const,
          createdAt: new Date().toISOString(),
        },
      }))),
    }

    const uiHub = new MeshUiHub({
      router,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    })

    server = createMeshWebServer({
      webDir: tmpDir,
      version: '0.35.0',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      desktopPairing,
      zeroHubControl,
      getWorkspaceInfo: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-1',
        role: 'root',
        canWrite: true,
      }),
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    })

    const listened = await server.listen(['127.0.0.1'], 0)
    baseUrl = `http://127.0.0.1:${listened.port}`
  })

  afterAll(async () => {
    await server.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('前端 ApiClient 所有活跃 REST 路径均已在 web-server 注册（零 404 路由漂移）', async () => {
    const routes = extractFrontendRoutes()
    expect(routes.length).toBeGreaterThanOrEqual(45)

    const missing: string[] = []
    for (const route of routes) {
      const isDesktop = route.path.startsWith('/api/desktop/')
      const cookie = isDesktop
        ? `${DESKTOP_COOKIE_NAME}=desktop-secret`
        : `${ADMIN_COOKIE_NAME}=admin-cookie`
      const hasBody = route.method !== 'GET' && route.method !== 'HEAD'
      const res = await fetch(`${baseUrl}${route.path}`, {
        method: route.method,
        headers: {
          origin: baseUrl,
          cookie,
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
        },
        ...(hasBody ? { body: '{}' } : {}),
      })
      if (res.status === 404) {
        const text = await res.text()
        missing.push(`${route.method} ${route.path} (${route.file}) -> 404 ${text}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('补齐的 12 条 Zero-Hub REST 端点均返回 200 且符合协议契约', async () => {
    const reqJson = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          origin: baseUrl,
          cookie: `${ADMIN_COOKIE_NAME}=admin-cookie`,
          'x-starhive-features': 'engines.v1,engines.v2,agentConfig.v3,agentConfig.v4',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, json: (await res.json()) as Record<string, unknown> }
    }

    // 1. PATCH /api/devices/:id
    const renamed = await reqJson('PATCH', '/api/devices/dev-1', { name: 'Build Box' })
    expect(renamed.status).toBe(200)
    expect(renamed.json.customName).toBe('Build Box')

    // 2. GET /api/devices/:id/engines
    const engines = await reqJson('GET', '/api/devices/dev-1/engines')
    expect(engines.status).toBe(200)
    expect(engines.json.policy).toBe('auto')

    // 3. PUT /api/devices/:id/engines/policy
    const policy = await reqJson('PUT', '/api/devices/dev-1/engines/policy', { policy: 'manual' })
    expect(policy.status).toBe(200)
    expect(policy.json.policy).toBe('manual')

    // 4. POST /api/devices/:id/engines/:engine/ensure
    const ensured = await reqJson('POST', '/api/devices/dev-1/engines/codex/ensure', {})
    expect(ensured.status).toBe(200)
    expect(ensured.json.engine).toBe('codex')

    // 5. POST /api/devices/:id/engines/:engine/update
    const updated = await reqJson('POST', '/api/devices/dev-1/engines/codex/update', {})
    expect(updated.status).toBe(200)
    expect(updated.json).toEqual({ engine: 'codex', accepted: true })

    // 6. POST /api/agent-config/providers/sync-models
    const synced = await reqJson('POST', '/api/agent-config/providers/sync-models', { persist: false })
    expect(synced.status).toBe(200)
    expect(Array.isArray(synced.json.results)).toBe(true)

    // 7. POST /api/agent-config/import/scan
    const scanned = await reqJson('POST', '/api/agent-config/import/scan', { deviceId: 'dev-1' })
    expect(scanned.status).toBe(200)
    expect(scanned.json.scanId).toBe('scan-1')

    // 8. POST /api/agent-config/import/apply
    const applied = await reqJson('POST', '/api/agent-config/import/apply', {
      scanId: 'scan-1',
      selection: {},
      scope: 'global',
      expectedRev: 1,
    })
    expect(applied.status).toBe(200)
    expect(applied.json).toEqual({ ok: true })

    // 9. POST /api/agent-config/engines/system-update
    const sysAll = await reqJson('POST', '/api/agent-config/engines/system-update', { engine: 'agy' })
    expect(sysAll.status).toBe(200)
    expect(sysAll.json.dispatched).toEqual(['dev-1'])

    // 10. GET /api/agent-config/engines/check-updates
    const checkUpd = await reqJson('GET', '/api/agent-config/engines/check-updates')
    expect(checkUpd.status).toBe(200)
    expect(Array.isArray(checkUpd.json.engines)).toBe(true)

    // 11. PUT /api/agent-config/engines/versions
    const putVer = await reqJson('PUT', '/api/agent-config/engines/versions', {
      targets: { codex: ENGINE_LOCK.codex['linux-x64'].version },
    })
    expect(putVer.status).toBe(200)
    expect(putVer.json.rev).toBe(2)

    // 12. GET /api/agent-config/engines/auto-update & POST /run
    const autoStatus = await reqJson('GET', '/api/agent-config/engines/auto-update')
    expect(autoStatus.status).toBe(200)
    expect(autoStatus.json.running).toBe(false)

    const autoRun = await reqJson('POST', '/api/agent-config/engines/auto-update/run', {})
    expect(autoRun.status).toBe(200)
    expect(Array.isArray(autoRun.json.items)).toBe(true)

    // 13. POST /api/updates 透传可选 allowDowngrade（常规升级不传，显式回滚透传）
    createDirectUpdateSpy.mockClear()
    const updNormal = await reqJson('POST', '/api/updates', { target: 'dev-1', version: '0.36.0' })
    expect(updNormal.status).toBe(200)
    expect(createDirectUpdateSpy).toHaveBeenLastCalledWith('dev-1', '0.36.0')

    const updRollback = await reqJson('POST', '/api/updates', {
      target: 'dev-1',
      version: '0.34.0',
      allowDowngrade: true,
    })
    expect(updRollback.status).toBe(200)
    expect(createDirectUpdateSpy).toHaveBeenLastCalledWith('dev-1', '0.34.0', { allowDowngrade: true })
  })
})
