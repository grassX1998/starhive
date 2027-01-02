import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  type AgentConfig,
  type AuthPrincipal,
  type DeviceSummary,
  type SubscriptionAccountConfig,
} from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import type { PeerRouter, WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'
import { buildAccountsListResponse, handleAccountRoutes } from './accounts.js'

const ADMIN_PRINCIPAL: AuthPrincipal = {
  kind: 'local-admin',
  id: 'admin',
  role: 'admin',
  authMethod: 'token',
}

const WRITABLE_WS: WorkspaceRuntimeInfo = {
  workspaceId: 'ws-test',
  deviceId: 'dev-host',
  role: 'root',
  canWrite: true,
}

function makeReq(method: string, body?: unknown): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage
  emitter.method = method
  emitter.headers = { 'content-type': 'application/json' }
  queueMicrotask(() => {
    if (body !== undefined) {
      emitter.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
    }
    emitter.emit('end')
  })
  return emitter
}

function makeRes(): {
  res: ServerResponse
  statusCode: () => number
  json: () => unknown
} {
  let status = 200
  let raw = ''
  const headers = new Map<string, string>()
  const res = {
    set statusCode(v: number) {
      status = v
    },
    get statusCode() {
      return status
    },
    setHeader(name: string, val: string) {
      headers.set(name.toLowerCase(), String(val))
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase())
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) raw += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    },
  } as unknown as ServerResponse
  return {
    res,
    statusCode: () => status,
    json: () => (raw.length > 0 ? JSON.parse(raw) : undefined),
  }
}

function makeAccount(overrides: Partial<SubscriptionAccountConfig> = {}): SubscriptionAccountConfig {
  return {
    id: 'acc_a1b2c3d4e5f6',
    engine: 'agy',
    label: '主力 Google Pro',
    hostDeviceId: 'dev-host',
    storageKind: 'managed',
    sharedTo: 'all',
    enabled: true,
    accountEmail: 'alice@example.com',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeDevices(nowMs: number): DeviceSummary[] {
  return [
    {
      deviceId: 'dev-host',
      hostname: 'host-alpha',
      os: 'linux',
      arch: 'x64',
      version: '1.0.0',
      status: 'online',
      lastSeenAt: new Date(nowMs).toISOString(),
      engines: {
        agy: { status: 'ready', auth: { loggedIn: true, account: 'local@example.com' } },
        codex: { status: 'ready', auth: { loggedIn: false } },
      },
      accounts: [
        {
          accountId: 'acc_a1b2c3d4e5f6',
          engine: 'agy',
          authState: 'ok',
          accountEmail: 'alice@example.com',
          quota: {
            state: 'ok',
            windows: [
              {
                key: '5h:gemini',
                label: '5h',
                scope: 'gemini',
                usedPercent: 35,
                resetsAtMs: nowMs + 3_600_000,
              },
              {
                key: '5h:3p',
                label: '5h',
                scope: '3p',
                usedPercent: 80,
                resetsAtMs: nowMs - 1_000, // 已过重置时间，应内存归零为 0%
              },
            ],
            checkedAtMs: nowMs - 10_000,
          },
          activeSessions: 1,
          updatedAtMs: nowMs,
        },
      ],
    },
    {
      deviceId: 'dev-peer',
      hostname: 'peer-beta',
      os: 'linux',
      arch: 'x64',
      version: '1.0.0',
      status: 'online',
      lastSeenAt: new Date(nowMs).toISOString(),
      accounts: [
        {
          accountId: 'acc_a1b2c3d4e5f6',
          engine: 'agy',
          authState: 'ok',
          activeSessions: 2,
          updatedAtMs: nowMs,
        },
      ],
    },
  ]
}

function makeConfig(
  rev: number,
  accounts: SubscriptionAccountConfig[] = [],
): AgentConfig {
  return {
    rev,
    updatedAt: '2026-01-01T00:00:00.000Z',
    instructions: { text: '' },
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'subscription' },
      dsh: { enabled: true, authMode: 'subscription' },
    },
    skills: [],
    mcp: [],
    deviceOverrides: {},
    accounts,
  }
}

describe('/api/accounts REST 路由', () => {
  it('GET /api/accounts 聚合多节点活跃会话、归零过期 Quota 窗口、识别可纳管本机登录且零 token 泄露', async () => {
    const nowMs = Date.now()
    const cfg = makeConfig(3, [makeAccount()])
    const devices = makeDevices(nowMs)

    const payload = buildAccountsListResponse(cfg, devices, nowMs)
    expect(payload.rev).toBe(3)
    expect(payload.accounts).toHaveLength(1)
    expect(payload.accounts[0]?.activeSessions).toBe(3)
    expect(payload.accounts[0]?.hostHostname).toBe('host-alpha')
    expect(payload.accounts[0]?.quota?.windows[0]?.usedPercent).toBe(35)
    expect(payload.accounts[0]?.quota?.windows[1]?.usedPercent).toBe(0)
    expect(payload.adoptable).toEqual([
      {
        deviceId: 'dev-host',
        hostname: 'host-alpha',
        engine: 'agy',
        account: 'local@example.com',
      },
    ])
    expect(JSON.stringify(payload)).not.toContain('refresh_token')
    expect(JSON.stringify(payload)).not.toContain('access_token')
  })

  it('完整闭环：login/start → poll 落盘 NS2 → adopt-local → PATCH → refresh-quota → DELETE', async () => {
    const nowMs = Date.now()
    let config: AgentConfig = makeConfig(1, [])
    const devices = makeDevices(nowMs)
    const uiHub = { agentConfigChanged: vi.fn() } as unknown as MeshUiHub

    const routerRequest = vi.fn(async (_deviceId: string, op: string, body: Record<string, unknown>) => {
      if (op === 'engines.loginStart') {
        return {
          session: {
            sessionId: 'sess-1',
            engine: body.engine,
            method: body.method ?? 'google',
            status: 'awaiting_browser',
            authUrl: 'https://accounts.google.com/o/oauth2/auth?x=1',
            needsInput: false,
            startedAt: nowMs,
            updatedAt: nowMs,
          },
        }
      }
      if (op === 'engines.loginPoll') {
        return {
          session: {
            sessionId: 'sess-1',
            engine: 'agy',
            method: 'google',
            status: 'succeeded',
            needsInput: false,
            auth: { loggedIn: true, account: 'newuser@example.com', source: 'host-oauth' },
            startedAt: nowMs,
            updatedAt: nowMs + 1000,
          },
        }
      }
      if (op === 'account.adoptLocal') {
        return {
          account: makeAccount({
            id: 'acc_998877665544',
            storageKind: 'host-home',
            label: (body.label as string) ?? 'Antigravity 本机订阅',
            accountEmail: 'local@example.com',
          }),
        }
      }
      if (op === 'account.status') {
        return {
          snapshot: {
            accountId: body.accountId as string,
            engine: 'agy',
            authState: 'ok',
            quota: {
              state: 'ok',
              windows: [{ key: '5h:gemini', label: '5h', scope: 'gemini', usedPercent: 18 }],
              checkedAtMs: nowMs + 2000,
            },
            activeSessions: 0,
            updatedAtMs: nowMs + 2000,
          },
        }
      }
      return { ok: true }
    })

    const router = {
      selfDeviceId: 'dev-host',
      isOnline: (id: string) => devices.some(d => d.deviceId === id && d.status === 'online'),
      getSummary: (id: string) => devices.find(d => d.deviceId === id),
      listSummaries: () => devices,
      request: routerRequest as unknown as PeerRouter['request'],
    } as unknown as PeerRouter

    const controller: Partial<ZeroHubWebController> = {
      getAgentConfig: () => ({
        config,
        secrets: {},
        devices: {},
        updatedAt: new Date(nowMs).toISOString(),
      }),
      putAgentConfig: async body => {
        if (body.rev !== config.rev) return { ok: false, conflict: true, rev: config.rev }
        config = { ...body.config, rev: config.rev + 1 }
        return { ok: true, rev: config.rev, updatedAt: new Date(nowMs).toISOString() }
      },
    }

    const call = async (method: string, pathname: string, body?: unknown) => {
      const { res, statusCode, json } = makeRes()
      const handled = await handleAccountRoutes({
        req: makeReq(method, body),
        res,
        pathname,
        method,
        principal: ADMIN_PRINCIPAL,
        controller: controller as ZeroHubWebController,
        router,
        uiHub,
        workspaceInfo: WRITABLE_WS,
        assertCanWrite: () => undefined,
      })
      expect(handled).toBe(true)
      return { status: statusCode(), body: json() as Record<string, unknown> }
    }

    // 1. start login
    const startRes = await call('POST', '/api/accounts/login/start', {
      hostDeviceId: 'dev-host',
      engine: 'agy',
      label: '新账号 A',
      sharedTo: 'all',
    })
    expect(startRes.status).toBe(200)
    const accountId = startRes.body.accountId as string
    expect(accountId).toMatch(/^acc_[a-z0-9]{8,24}$/)
    expect(routerRequest).toHaveBeenCalledWith(
      'dev-host',
      'engines.loginStart',
      expect.objectContaining({ engine: 'agy', accountId }),
    )

    // 2. poll login → succeeded → 自动落盘 NS2
    const pollRes = await call('POST', '/api/accounts/login/poll', {
      hostDeviceId: 'dev-host',
      sessionId: 'sess-1',
      accountId,
      engine: 'agy',
    })
    expect(pollRes.status).toBe(200)
    expect((pollRes.body.account as SubscriptionAccountConfig).label).toBe('新账号 A')
    expect((pollRes.body.account as SubscriptionAccountConfig).accountEmail).toBe('newuser@example.com')
    expect(config.accounts).toHaveLength(1)

    // 3. adopt-local
    const adoptRes = await call('POST', '/api/accounts/adopt-local', {
      hostDeviceId: 'dev-host',
      engine: 'agy',
    })
    expect(adoptRes.status).toBe(200)
    expect((adoptRes.body.account as SubscriptionAccountConfig).storageKind).toBe('host-home')
    expect(config.accounts).toHaveLength(2)

    // 4. PATCH 改名、停用、切白名单
    const patchRes = await call('PATCH', `/api/accounts/${accountId}`, {
      label: '主力改名',
      enabled: false,
      sharedTo: ['dev-peer'],
      maxConcurrent: 4,
      egressHint: 'HK Proxy',
    })
    expect(patchRes.status).toBe(200)
    const patched = patchRes.body.account as SubscriptionAccountConfig
    expect(patched.label).toBe('主力改名')
    expect(patched.enabled).toBe(false)
    expect(patched.sharedTo).toEqual(['dev-peer'])
    expect(patched.maxConcurrent).toBe(4)
    expect(patched.egressHint).toBe('HK Proxy')

    // 5. POST refresh-quota
    const refreshRes = await call('POST', `/api/accounts/${accountId}/refresh-quota`, {})
    expect(refreshRes.status).toBe(200)
    expect(routerRequest).toHaveBeenCalledWith(
      'dev-host',
      'account.status',
      { accountId, forceQuotaRefresh: true },
      35_000,
    )

    // 6. DELETE
    const delRes = await call('DELETE', `/api/accounts/${accountId}`)
    expect(delRes.status).toBe(200)
    expect(delRes.body.deleted).toBe(true)
    expect(config.accounts?.some(a => a.id === accountId)).toBe(false)
  })
})
