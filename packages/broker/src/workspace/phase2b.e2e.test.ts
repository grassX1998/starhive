import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, mkdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PROTOCOL_VERSION, normalizePlatform } from '@starhive/protocol'
import { packTarGz, sha256Hex } from '@starhive/release'
import { afterEach, describe, expect, it } from 'vitest'

import { BrokerClient } from '../client.js'
import { uniqueTmuxSocket } from '../test-helpers.js'
import { addTrustKey } from '../trust.js'
import { generateDeviceIdentity } from './crypto.js'
import { WorkspaceRuntime } from './runtime.js'
import { buildSignedJoinRequest } from './storeBootstrap.js'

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

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

async function httpsJson(input: {
  port: number
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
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

async function loginLocalWeb(port: number, passphrase: string): Promise<string> {
  const res = await httpsJson({
    port,
    method: 'POST',
    path: '/api/login',
    body: { token: passphrase },
  })
  expect(res.status).toBe(200)
  expect(res.setCookie).toBeDefined()
  return res.setCookie!
}

describe('Zero-Hub Phase 2B E2E (AgentConfig NS2 + Membership/Role + Direct GitHub Update)', () => {
  it('syncs AgentConfig/secrets/blobs over NS2, enforces management roles, handles invite/approve/revoke, and performs signed direct update without any Hub', async () => {
    const rootAdmin = makeTempDir('starhive-p2b-admin-')
    const rootWorker = makeTempDir('starhive-p2b-worker-')
    const webDir = makeTempDir('starhive-p2b-web-')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    // 准备 worker 的初始 releases/0.9.0-zh 与 current 软链，用于验证直连热更新切换
    const oldRelDir = join(rootWorker, 'releases', '0.9.0-zh')
    mkdirSync(oldRelDir, { recursive: true })
    writeFileSync(join(oldRelDir, 'main.mjs'), '// old\n')
    symlinkSync('releases/0.9.0-zh', join(rootWorker, 'current'))

    // 准备签名密钥与 mock GitHub Release 服务器
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    await addTrustKey(rootWorker, pubPem)

    const releaseSrc = makeTempDir('starhive-p2b-relsrc-')
    writeFileSync(join(releaseSrc, 'main.mjs'), '// v9.9.9 direct zero-hub release\n')
    const tgzBuf = await packTarGz({ srcDir: releaseSrc })
    const hostPlatform = normalizePlatform(process.platform, process.arch) ?? 'linux-x64'
    const manifestObj = {
      name: 'starhive-broker',
      version: '9.9.9',
      protocol: { min: 1, max: PROTOCOL_VERSION },
      sha256: sha256Hex(tgzBuf),
      node: process.version,
      platform: hostPlatform,
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), 'utf8')
    const sigBase64 = sign(null, manifestBytes, privateKey).toString('base64')

    let mockGhPort = 0
    const mockGh = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/repos/grassX1998/starhive/releases') {
        res.setHeader('content-type', 'application/json')
        res.setHeader('etag', '"etag-v999"')
        const base = `http://127.0.0.1:${mockGhPort}/dl`
        res.end(
          JSON.stringify([
            {
              tag_name: 'v9.9.9',
              name: 'Release 9.9.9',
              body: '## Highlights\n- Zero-Hub Direct Update',
              html_url: 'https://github.com/grassX1998/starhive/releases/tag/v9.9.9',
              published_at: '2026-11-27T07:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-9.9.9-${hostPlatform}.tgz`,
                  size: tgzBuf.byteLength,
                  browser_download_url: `${base}/broker.tgz`,
                },
                {
                  name: `starhive-broker-9.9.9-${hostPlatform}.manifest.json`,
                  size: manifestBytes.byteLength,
                  browser_download_url: `${base}/broker.manifest.json`,
                },
                {
                  name: `starhive-broker-9.9.9-${hostPlatform}.manifest.sig`,
                  size: sigBase64.length,
                  browser_download_url: `${base}/broker.manifest.sig`,
                },
              ],
            },
          ]),
        )
        return
      }
      if (url.pathname === '/dl/broker.tgz') {
        res.end(tgzBuf)
        return
      }
      if (url.pathname === '/dl/broker.manifest.json') {
        res.end(manifestBytes)
        return
      }
      if (url.pathname === '/dl/broker.manifest.sig') {
        res.end(sigBase64)
        return
      }
      res.statusCode = 404
      res.end('not found')
    })
    mockGhPort = await new Promise<number>((resolve, reject) => {
      mockGh.once('error', reject)
      mockGh.listen(0, '127.0.0.1', () => {
        const addr = mockGh.address()
        if (addr === null || typeof addr === 'string') reject(new Error('no port'))
        else resolve(addr.port)
      })
    })
    cleanups.push(
      () =>
        new Promise<void>(resolve => {
          mockGh.close(() => resolve())
        }),
    )

    // 1. 初始化 Root 管理节点与 Untrusted 工作节点
    const passphrase = 'zero-hub-phase2b-secret'
    const { runtime: adminWsInit } = WorkspaceRuntime.initRoot({
      root: rootAdmin,
      label: 'macbook-root',
      webPassphrase: passphrase,
      deviceId: 'dev-admin',
    })
    const workerIdentity = generateDeviceIdentity('dev-worker')
    const { snapshot: approvedSnap } = await adminWsInit.approveDevice({
      deviceId: workerIdentity.deviceId,
      signPubKey: workerIdentity.sign.pubKey,
      boxPubKey: workerIdentity.box.pubKey,
      role: 'untrusted',
      label: 'glu-worker',
    })
    WorkspaceRuntime.importSnapshot({
      root: rootWorker,
      identity: workerIdentity,
      snapshot: approvedSnap,
    })

    const portMap = new Map<string, number>()
    let workerExitCode: number | null = null

    const workerBroker = new BrokerClient({
      credentials: { deviceId: 'dev-worker', deviceSecret: '', gatewayUrl: '' },
      gatewayUrl: '',
      tmuxSocket: uniqueTmuxSocket('p2b-worker'),
      root: rootWorker,
      hostname: 'glu-worker',
      os: process.platform,
      arch: process.arch,
      version: '0.9.0-zh',
      toolsDetector: async () => ({ codex: false, claude: false }),
      tailnetDetector: async () => ({ ip: '127.0.0.1', name: 'glu-worker' }),
      updaterTimeouts: { drainMs: 500, downloadMs: 5_000 },
      updaterExit: code => {
        workerExitCode = code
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
        workspaceAntiEntropyMs: 200,
        resolvePeerEndpoint: entry => {
          const p = portMap.get(entry.deviceId)
          return p !== undefined ? { host: '127.0.0.1', port: p } : null
        },
      },
    })
    cleanups.push(() => workerBroker.stop())

    const adminBroker = new BrokerClient({
      credentials: { deviceId: 'dev-admin', deviceSecret: '', gatewayUrl: '' },
      gatewayUrl: '',
      tmuxSocket: uniqueTmuxSocket('p2b-admin'),
      root: rootAdmin,
      hostname: 'macbook-root',
      os: process.platform,
      arch: process.arch,
      version: '0.9.0-zh',
      toolsDetector: async () => ({ codex: false, claude: false }),
      tailnetDetector: async () => ({ ip: '127.0.0.1', name: 'macbook-root' }),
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
        workspaceAntiEntropyMs: 200,
        resolvePeerEndpoint: entry => {
          const p = portMap.get(entry.deviceId)
          return p !== undefined ? { host: '127.0.0.1', port: p } : null
        },
      },
    })
    cleanups.push(() => adminBroker.stop())

    workerBroker.start()
    const workerPeerPort = await workerBroker.startPeerServer()
    portMap.set('dev-worker', workerPeerPort)

    adminBroker.start()
    const adminPeerPort = await adminBroker.startPeerServer()
    portMap.set('dev-admin', adminPeerPort)

    // 等两边本地 Web 与相互 mTLS P2P 连上
    const connected = await adminBroker.activePeerPool!.ensureConnected('dev-worker', 5_000)
    expect(connected).toBe(true)
    await waitFor(
      () =>
        (adminBroker.localWeb?.activePort ?? 0) > 0 &&
        (workerBroker.localWeb?.activePort ?? 0) > 0 &&
        adminBroker.localWeb!.peerPool.isOnline('dev-worker'),
    )

    const adminWebPort = adminBroker.localWeb!.activePort
    const workerWebPort = workerBroker.localWeb!.activePort
    const adminCookie = await loginLocalWeb(adminWebPort, passphrase)
    const workerCookie = await loginLocalWeb(workerWebPort, passphrase)

    // =========================================================================
    // 场景 1：Zero-Hub AgentConfig + Encrypted Secrets + Skill Blob + 角色鉴权
    // =========================================================================
    // 1a. 普通工作节点无权修改 AgentConfig 或密钥（403 UNAUTHORIZED）
    const workerPutSecretDenied = await httpsJson({
      port: workerWebPort,
      method: 'PUT',
      path: '/api/agent-config/secrets/model',
      cookie: workerCookie,
      body: { value: 'sk-should-fail' },
    })
    expect(workerPutSecretDenied.status).toBe(403)

    const workerPutCfgDenied = await httpsJson({
      port: workerWebPort,
      method: 'PUT',
      path: '/api/agent-config',
      cookie: workerCookie,
      body: {
        rev: 0,
        config: {
          rev: 0,
          updatedAt: '1970-01-01T00:00:00.000Z',
          instructions: { text: 'hijack' },
          skills: [],
          mcp: [],
          agents: [],
          engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
          deviceOverrides: {},
        },
      },
    })
    expect(workerPutCfgDenied.status).toBe(403)

    // 1b. Root 管理节点上传 Skill 附件、写入加密密钥并保存 AgentConfig
    const attachmentContent = '#!/bin/sh\necho hello-zero-hub\n'
    const uploadRes = await httpsJson({
      port: adminWebPort,
      method: 'POST',
      path: '/api/agent-config/skills/sk-demo/files',
      cookie: adminCookie,
      body: {
        relativePath: 'scripts/run.sh',
        dataBase64: Buffer.from(attachmentContent, 'utf8').toString('base64'),
        executable: true,
      },
    })
    expect(uploadRes.status).toBe(200)
    const uploadedFile = uploadRes.body.file as {
      path: string
      sha256: string
      size: number
      executable: boolean
    }
    expect(uploadedFile.path).toBe('scripts/run.sh')

    const secretRes = await httpsJson({
      port: adminWebPort,
      method: 'PUT',
      path: '/api/agent-config/secrets/model',
      cookie: adminCookie,
      body: { value: 'sk-ant-zero-hub-top-secret' },
    })
    expect(secretRes.status).toBe(200)

    const putCfgRes = await httpsJson({
      port: adminWebPort,
      method: 'PUT',
      path: '/api/agent-config',
      cookie: adminCookie,
      body: {
        rev: 0,
        config: {
          rev: 0,
          updatedAt: '1970-01-01T00:00:00.000Z',
          model: {
            name: 'Default',
            baseUrl: 'https://api.anthropic.com',
            keySecret: { secretId: 'model' },
            defaultModels: { claude: 'claude-3-7-sonnet' },
          },
          instructions: { text: 'Zero-Hub shared system prompt' },
          skills: [
            {
              id: 'sk-demo',
              name: 'demo-skill',
              description: 'Zero-Hub skill with blob attachment',
              body: 'Use scripts/run.sh',
              files: [uploadedFile],
              engines: {
                claude: { enabled: true },
                codex: { enabled: true },
                opencode: { enabled: true },
              },
            },
          ],
          mcp: [],
          agents: [],
          engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
          deviceOverrides: {},
        },
      },
    })
    expect(putCfgRes.status).toBe(200)
    expect(putCfgRes.body.rev).toBe(1)

    // 1c. 等待 Untrusted 工作节点经 :8445 P2P 自动同步 NS2 + Blob + 解封密钥并自主渲染 rev=1！
    await waitFor(() => workerBroker.agentConfigManager?.currentRev() === 1)
    expect(workerBroker.workspaceRuntime!.store.readSecret('model')).toBe(
      'sk-ant-zero-hub-top-secret',
    )
    const workerGetCfg = await httpsJson({
      port: workerWebPort,
      method: 'GET',
      path: '/api/agent-config',
      cookie: workerCookie,
    })
    expect(workerGetCfg.status).toBe(200)
    expect((workerGetCfg.body.config as { rev: number }).rev).toBe(1)
    expect(
      (workerGetCfg.body.secrets as Record<string, { set: boolean }>).model?.set,
    ).toBe(true)

    // =========================================================================
    // 场景 2：Workspace 邀请码、待审批入域（SAS）、角色审批与吊销
    // =========================================================================
    const workerInviteDenied = await httpsJson({
      port: workerWebPort,
      method: 'POST',
      path: '/api/workspace/invites',
      cookie: workerCookie,
      body: {},
    })
    expect(workerInviteDenied.status).toBe(403)

    const inviteRes = await httpsJson({
      port: adminWebPort,
      method: 'POST',
      path: '/api/workspace/invites',
      cookie: adminCookie,
      body: {},
    })
    expect(inviteRes.status).toBe(200)
    const inviteCode = inviteRes.body.inviteCode as string
    expect(inviteCode.length).toBeGreaterThan(8)

    // 模拟新设备携带邀请码提交入域申请
    const candidateId = generateDeviceIdentity('dev-candidate')
    const joinReq = buildSignedJoinRequest({
      identity: candidateId,
      workspaceId: adminBroker.workspaceRuntime!.workspaceId,
      inviteCode,
      hostname: 'linux-gpu-box',
      os: 'linux',
      arch: 'x64',
    })
    await adminBroker.workspaceRuntime!.acceptJoinRequest(joinReq)

    const statusBefore = await httpsJson({
      port: adminWebPort,
      method: 'GET',
      path: '/api/workspace/status',
      cookie: adminCookie,
    })
    expect(statusBefore.status).toBe(200)
    const pendingList = statusBefore.body.pendingRequests as Array<{
      requestId: string
      sasCode: string
    }>
    expect(pendingList).toHaveLength(1)
    expect(pendingList[0]!.sasCode).toMatch(/^\d{6}$/)

    // Untrusted 节点无权审批入域
    const workerApproveDenied = await httpsJson({
      port: workerWebPort,
      method: 'POST',
      path: `/api/workspace/join-requests/${joinReq.data.requestId}/approve`,
      cookie: workerCookie,
      body: { role: 'untrusted' },
    })
    expect(workerApproveDenied.status).toBe(403)

    // Root 节点批准入域
    const approveRes = await httpsJson({
      port: adminWebPort,
      method: 'POST',
      path: `/api/workspace/join-requests/${joinReq.data.requestId}/approve`,
      cookie: adminCookie,
      body: { role: 'untrusted', label: 'linux-gpu-box' },
    })
    expect(approveRes.status).toBe(200)
    expect(approveRes.body.approved).toBe(true)

    // Untrusted 节点无权移除设备；Root 通过 DELETE /api/devices/:id 吊销新设备
    const workerDeleteDenied = await httpsJson({
      port: workerWebPort,
      method: 'DELETE',
      path: '/api/devices/dev-candidate',
      cookie: workerCookie,
    })
    expect(workerDeleteDenied.status).toBe(403)

    const deleteRes = await httpsJson({
      port: adminWebPort,
      method: 'DELETE',
      path: '/api/devices/dev-candidate',
      cookie: adminCookie,
    })
    expect(deleteRes.status).toBe(200)
    expect(deleteRes.body.removed).toBe(true)

    const statusAfter = await httpsJson({
      port: adminWebPort,
      method: 'GET',
      path: '/api/workspace/status',
      cookie: adminCookie,
    })
    expect(statusAfter.body.revokedCount).toBe(1)

    // =========================================================================
    // 场景 3：Zero-Hub 直连 GitHub Releases 检查与签名直连热更新（broker.directUpdate）
    // =========================================================================
    const workerSourceDenied = await httpsJson({
      port: workerWebPort,
      method: 'PUT',
      path: '/api/releases/source',
      cookie: workerCookie,
      body: { apiBaseUrl: `http://127.0.0.1:${mockGhPort}` },
    })
    expect(workerSourceDenied.status).toBe(403)

    const putSourceRes = await httpsJson({
      port: adminWebPort,
      method: 'PUT',
      path: '/api/releases/source',
      cookie: adminCookie,
      body: {
        repo: 'grassX1998/starhive',
        apiBaseUrl: `http://127.0.0.1:${mockGhPort}`,
      },
    })
    expect(putSourceRes.status).toBe(200)

    const syncRes = await httpsJson({
      port: adminWebPort,
      method: 'POST',
      path: '/api/releases/sync',
      cookie: adminCookie,
      body: { force: true },
    })
    expect(syncRes.status).toBe(200)
    expect(syncRes.body.importedCount).toBe(1)

    const devicesAfterSync = await httpsJson({
      port: adminWebPort,
      method: 'GET',
      path: '/api/devices',
      cookie: adminCookie,
    })
    expect(devicesAfterSync.status).toBe(200)
    const workerSummary = (
      devicesAfterSync.body.devices as Array<{
        deviceId: string
        updateAvailable?: { version: string }
      }>
    ).find(d => d.deviceId === 'dev-worker')
    expect(workerSummary?.updateAvailable?.version).toBe('9.9.9')

    // Untrusted 节点无权触发设备更新
    const workerUpdateDenied = await httpsJson({
      port: workerWebPort,
      method: 'POST',
      path: '/api/updates',
      cookie: workerCookie,
      body: { target: 'dev-worker', version: '9.9.9' },
    })
    expect(workerUpdateDenied.status).toBe(403)

    // Root 管理节点经 P2P RPC 触发 worker 直连热更新（下载 + Ed25519 验签 + 解压 + 切链 + exit(75)）
    const triggerRes = await httpsJson({
      port: adminWebPort,
      method: 'POST',
      path: '/api/updates',
      cookie: adminCookie,
      body: { target: 'dev-worker', version: '9.9.9' },
    })
    expect(triggerRes.status).toBe(200)

    await waitFor(() => workerExitCode === 75, 10_000)
    expect(readlinkSync(join(rootWorker, 'current'))).toBe('releases/9.9.9')
  }, 25_000)
})
