import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEmptyTailnetPolicyModel, type TailnetPolicyStateResponse } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { BrokerClient } from '../client.js'
import { main as cliMain } from '../main.js'
import { uniqueTmuxSocket } from '../test-helpers.js'
import { generateDeviceIdentity } from './crypto.js'
import { WorkspaceRuntime } from './runtime.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function waitFor(predicate: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

async function httpsJson(input: {
  port: number
  method: 'GET' | 'POST'
  path: string
  cookie?: string
  body?: unknown
}): Promise<{ status: number; body: Record<string, unknown>; setCookie?: string }> {
  return new Promise((resolve, reject) => {
    const payload = input.body !== undefined ? JSON.stringify(input.body) : undefined
    const req = httpsRequest(
      {
        hostname: '127.0.0.1',
        port: input.port,
        path: input.path,
        method: input.method,
        rejectUnauthorized: false,
        headers: {
          host: `127.0.0.1:${input.port}`,
          origin: `https://127.0.0.1:${input.port}`,
          ...(input.cookie !== undefined ? { cookie: input.cookie } : {}),
          ...(payload !== undefined
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const rawCookie = res.headers['set-cookie']?.[0]
          const cookie = rawCookie !== undefined ? rawCookie.split(';')[0] : undefined
          resolve({
            status: res.statusCode ?? 0,
            body: text.trim() === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
            ...(cookie !== undefined ? { setCookie: cookie } : {}),
          })
        })
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function startMockHeadscale(): Promise<{
  apiUrl: string
  apiKeyFile: string
  getPolicyText: () => string
}> {
  const dir = makeTempDir('starhive-mock-hs-')
  const apiKeyFile = join(dir, 'hs-key')
  writeFileSync(apiKeyFile, 'test-hs-secret-token\n', { mode: 0o600 })

  let policyText = JSON.stringify(
    {
      tagOwners: {
        'tag:starhive-hub': ['starhive@'],
        'tag:starhive-device': ['starhive@'],
        'tag:starhive-admin': ['starhive@'],
        'tag:starhive-relay': ['starhive@'],
      },
      acls: [
        {
          action: 'accept',
          proto: 'icmp',
          src: ['tag:starhive-relay'],
          dst: ['tag:starhive-device:*'],
        },
      ],
    },
    null,
    2,
  )
  let updatedAt = '2026-11-27T01:00:00Z'

  const nodes = [
    {
      id: '3',
      name: 'glu-server',
      givenName: 'glu-server',
      ipAddresses: ['100.64.0.3'],
      online: true,
      tags: ['tag:starhive-hub'],
      availableRoutes: [],
      approvedRoutes: [],
      subnetRoutes: [],
    },
    {
      id: '4',
      name: 'macbook',
      givenName: 'macbook',
      ipAddresses: ['100.64.0.4'],
      online: true,
      tags: ['tag:starhive-device'],
      availableRoutes: [],
      approvedRoutes: [],
      subnetRoutes: [],
    },
  ]

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== 'Bearer test-hs-secret-token') {
      res.statusCode = 401
      res.end(JSON.stringify({ message: 'unauthorized' }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && url.pathname === '/api/v1/node') {
        res.end(JSON.stringify({ nodes }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/policy') {
        res.end(JSON.stringify({ policy: policyText, updatedAt }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/policy/check') {
        res.end(JSON.stringify({}))
        return
      }
      if (req.method === 'PUT' && url.pathname === '/api/v1/policy') {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { policy: string }
        policyText = parsed.policy
        updatedAt = new Date().toISOString()
        res.end(JSON.stringify({ policy: policyText, updatedAt }))
        return
      }
      if (req.method === 'POST' && /\/api\/v1\/node\/\d+\/(tags|approve_routes)$/.test(url.pathname)) {
        res.end(JSON.stringify({}))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ message: 'not found' }))
    })
  })

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') reject(new Error('no port'))
      else resolve(addr.port)
    })
  })
  cleanups.push(
    () =>
      new Promise<void>(resolve => {
        server.close(() => resolve())
      }),
  )
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    apiKeyFile,
    getPolicyText: () => policyText,
  }
}

describe('Zero-Hub Workspace runtime + CA-less mTLS + tailnet-admin P2P', () => {
  it('syncs CRDT state, routes tailnet-admin over P2P, and enforces management role without any Hub', async () => {
    const rootAdmin = makeTempDir('starhive-zh-admin-')
    const rootWorker = makeTempDir('starhive-zh-worker-')
    const webDir = makeTempDir('starhive-zh-web-')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    // 1. 初始化 Root Trusted 管理节点（不托管 Headscale）
    const { runtime: adminWsInit } = WorkspaceRuntime.initRoot({
      root: rootAdmin,
      label: 'macbook-root',
      webPassphrase: 'correct-horse-battery',
      deviceId: 'dev-admin',
    })

    // 2. 审批普通工作节点（untrusted），该节点承载本地 Headscale 能力
    const workerIdentity = generateDeviceIdentity('dev-worker')
    const { snapshot: approvedSnap } = await adminWsInit.approveDevice({
      deviceId: workerIdentity.deviceId,
      signPubKey: workerIdentity.sign.pubKey,
      boxPubKey: workerIdentity.box.pubKey,
      role: 'untrusted',
      label: 'glu-server',
    })
    WorkspaceRuntime.importSnapshot({
      root: rootWorker,
      identity: workerIdentity,
      snapshot: approvedSnap,
    })

    const mockHs = await startMockHeadscale()
    const portMap = new Map<string, number>()

    // 3. 启动两个纯 Zero-Hub Broker（无 gatewayUrl、无中心 CA、无 starhive-hub 进程！）
    let adminReady = false
    let workerReady = false
    const workerBroker = new BrokerClient({
      credentials: { deviceId: 'dev-worker', deviceSecret: '', gatewayUrl: '' },
      gatewayUrl: '',
      tmuxSocket: uniqueTmuxSocket('zh-worker'),
      root: rootWorker,
      hostname: 'glu-server',
      version: '0.9.0-zh',
      tailnetDetector: async () => ({ ip: '100.64.0.3', name: 'glu-server' }),
      toolsDetector: async () => ({ codex: false, claude: false }),
      onReady: () => {
        workerReady = true
      },
      mesh: {
        zeroHub: true,
        peerEnabled: true,
        peerPort: 0,
        peerHosts: ['127.0.0.1'],
        webSupported: true,
        webEnabled: true,
        webBind: 'loopback',
        webPort: 0,
        webDir,
        workspaceAntiEntropyMs: 500,
        resolvePeerEndpoint: entry => {
          const p = portMap.get(entry.deviceId)
          return p !== undefined ? { host: '127.0.0.1', port: p } : null
        },
        tailnetProvider: {
          kind: 'headscale',
          apiUrl: mockHs.apiUrl,
          apiKeyFile: mockHs.apiKeyFile,
          user: 'starhive',
        },
      },
    })
    cleanups.push(() => workerBroker.stop())
    workerBroker.start()
    const workerPeerPort = await workerBroker.startPeerServer()
    portMap.set('dev-worker', workerPeerPort)

    const adminBroker = new BrokerClient({
      credentials: { deviceId: 'dev-admin', deviceSecret: '', gatewayUrl: '' },
      gatewayUrl: '',
      tmuxSocket: uniqueTmuxSocket('zh-admin'),
      root: rootAdmin,
      hostname: 'macbook-root',
      version: '0.9.0-zh',
      tailnetDetector: async () => ({ ip: '100.64.0.4', name: 'macbook' }),
      toolsDetector: async () => ({ codex: false, claude: false }),
      onReady: () => {
        adminReady = true
      },
      mesh: {
        zeroHub: true,
        peerEnabled: true,
        peerPort: 0,
        peerHosts: ['127.0.0.1'],
        webSupported: true,
        webEnabled: true,
        webBind: 'loopback',
        webPort: 0,
        webDir,
        workspaceAntiEntropyMs: 500,
        resolvePeerEndpoint: entry => {
          const p = portMap.get(entry.deviceId)
          return p !== undefined ? { host: '127.0.0.1', port: p } : null
        },
        tailnetProvider: null,
      },
    })
    cleanups.push(() => adminBroker.stop())
    adminBroker.start()
    const adminPeerPort = await adminBroker.startPeerServer()
    portMap.set('dev-admin', adminPeerPort)

    expect(adminReady).toBe(true)
    expect(workerReady).toBe(true)

    // 4. 验证无中心 CA 的 Ed25519 自签名 mTLS 直连建立成功
    const connected = await adminBroker.activePeerPool!.ensureConnected('dev-worker', 5_000)
    expect(connected).toBe(true)
    await waitFor(
      () => adminBroker.localWeb!.peerRouter.hasCap('dev-worker', 'tailnet-admin'),
      5_000,
    )

    // 5. 验证实时 CRDT NS2 同步：管理节点写配置 → 工作节点自动同步收到
    await adminBroker.workspaceRuntime!.putConfig('model.default', { provider: 'anthropic' })
    await waitFor(
      () =>
        (workerBroker.workspaceRuntime!.getConfig<{ provider: string }>('model.default')?.provider) ===
        'anthropic',
      5_000,
    )

    // 6. 登录管理节点本地 Web（NS1 webAuth 口令校验）
    const adminWebPort = adminBroker.localWeb!.activePort
    expect(adminWebPort).toBeGreaterThan(0)
    const loginAdmin = await httpsJson({
      port: adminWebPort,
      method: 'POST',
      path: '/api/login',
      body: { token: 'correct-horse-battery' },
    })
    expect(loginAdmin.status).toBe(200)
    expect(loginAdmin.setCookie).toBeDefined()
    const adminCookie = loginAdmin.setCookie!

    const gwAdmin = await httpsJson({
      port: adminWebPort,
      method: 'GET',
      path: '/api/gateway',
      cookie: adminCookie,
    })
    expect(gwAdmin.status).toBe(200)
    expect(gwAdmin.body.workspace).toMatchObject({
      deviceId: 'dev-admin',
      role: 'root',
      canWrite: true,
    })

    // 7. 管理节点（本身无 Headscale）经 :8445 P2P 路由调用工作节点的 tailnet-admin 能力读取并发布策略！
    const policyGet = await httpsJson({
      port: adminWebPort,
      method: 'GET',
      path: '/api/tailnet/policy',
      cookie: adminCookie,
    })
    expect(policyGet.status).toBe(200)
    const stateRes = policyGet.body as unknown as TailnetPolicyStateResponse
    expect(stateRes.providerNodeId).toBe('dev-worker')
    expect(stateRes.providerHostname).toBe('glu-server')
    expect(stateRes.controlMode).toBe('database')

    const nextModel = {
      ...createEmptyTailnetPolicyModel(),
      customTags: [{ name: 'tag:role-dev', label: '开发机' }],
      nodePolicies: {
        '3': {
          customTags: ['tag:role-dev'],
          exposures: [
            {
              id: 'exp-1',
              name: 'Metrics',
              ports: '9090',
              proto: 'tcp' as const,
              sources: ['tag:starhive-device'],
              enabled: true,
            },
          ],
          routes: {},
          exitNodeApproved: false,
          exitNodeSources: [],
        },
      },
    }
    const publishRes = await httpsJson({
      port: adminWebPort,
      method: 'POST',
      path: '/api/tailnet/policy/publish',
      cookie: adminCookie,
      body: { model: nextModel, message: '通过 P2P 管理角色发布策略' },
    })
    expect(publishRes.status).toBe(200)
    expect(publishRes.body.revision).toBe(1)
    expect(mockHs.getPolicyText()).toContain('glu-server:9090')

    // 发布后策略模型已同步至 Workspace NS2（两端一致）
    await waitFor(
      () =>
        workerBroker.workspaceRuntime!.getConfig<{ revision: number }>('tailnet.policy')?.revision === 1,
      5_000,
    )

    // 8. 权限边界校验：普通工作节点（untrusted，即使本机托管 Headscale！）只读可查、禁止修改策略！
    const workerWebPort = workerBroker.localWeb!.activePort
    const loginWorker = await httpsJson({
      port: workerWebPort,
      method: 'POST',
      path: '/api/login',
      body: { token: 'correct-horse-battery' },
    })
    expect(loginWorker.status).toBe(200)
    const workerCookie = loginWorker.setCookie!

    const gwWorker = await httpsJson({
      port: workerWebPort,
      method: 'GET',
      path: '/api/gateway',
      cookie: workerCookie,
    })
    expect(gwWorker.body.workspace).toMatchObject({
      deviceId: 'dev-worker',
      role: 'untrusted',
      canWrite: false,
    })

    const workerGetPolicy = await httpsJson({
      port: workerWebPort,
      method: 'GET',
      path: '/api/tailnet/policy',
      cookie: workerCookie,
    })
    expect(workerGetPolicy.status).toBe(200)

    const workerPublishBlocked = await httpsJson({
      port: workerWebPort,
      method: 'POST',
      path: '/api/tailnet/policy/publish',
      cookie: workerCookie,
      body: { model: nextModel, message: 'untrusted attempt' },
    })
    expect(workerPublishBlocked.status).toBe(403)

    // 执行器层深度防御：即使绕过 BFF 直接调用 publish RPC（caller 为 untrusted），同样拒绝！
    await expect(
      workerBroker.tailnetPolicyService!.publish({ model: nextModel }, 'dev-worker'),
    ).rejects.toThrow(/管理角色/)

    // 9. 吊销工作节点后立即踢除 mTLS 连接且拒绝重连
    await adminBroker.workspaceRuntime!.revokeDevice('dev-worker', 'decommissioned')
    await waitFor(() => !adminBroker.activePeerPool!.isOnline('dev-worker'), 5_000)
    const reconnectOk = await adminBroker.activePeerPool!.ensureConnected('dev-worker', 400)
    expect(reconnectOk).toBe(false)
  }, 25_000)

  it('supports CLI workspace init, status, and members commands', async () => {
    const root = makeTempDir('starhive-zh-cli-')
    let output = ''
    const codeInit = await cliMain(
      ['workspace', 'init', '--root', root, '--label', 'cli-root', '--passphrase', 'super-secret-pass'],
      { stdout: { write: chunk => (output += chunk) } },
    )
    expect(codeInit).toBe(0)
    const initJson = JSON.parse(output) as {
      workspaceId: string
      role: string
      canWrite: boolean
      recoveryPhrase: string
    }
    expect(initJson.workspaceId).toMatch(/^ws_/)
    expect(initJson.role).toBe('root')
    expect(initJson.canWrite).toBe(true)
    expect(initJson.recoveryPhrase.split(' ')).toHaveLength(24)

    let statusOut = ''
    const codeStatus = await cliMain(['workspace', 'status', '--root', root], {
      stdout: { write: chunk => (statusOut += chunk) },
    })
    expect(codeStatus).toBe(0)
    expect(JSON.parse(statusOut)).toMatchObject({ workspaceId: initJson.workspaceId, role: 'root' })

    let membersOut = ''
    const codeMembers = await cliMain(['workspace', 'members', '--root', root], {
      stdout: { write: chunk => (membersOut += chunk) },
    })
    expect(codeMembers).toBe(0)
    const parsedMembers = JSON.parse(membersOut) as { members: Array<{ label: string; role: string }> }
    expect(parsedMembers.members).toHaveLength(1)
    expect(parsedMembers.members[0]).toMatchObject({ label: 'cli-root', role: 'root' })
  })
})
