import { createHash, generateKeyPairSync } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createEmptyTailnetPolicyModel } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { BrokerClient } from '../client.js'
import { main as cliMain } from '../main.js'
import { WORKSPACE_TAILNET_POLICY_KEY, type WorkspaceTailnetPolicyRecord } from '../tailnet/index.js'
import { uniqueTmuxSocket } from '../test-helpers.js'
import { readTrustKeys } from '../trust.js'
import { inspectHubState, migrateHubToZeroHub } from './migration.js'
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

function createFixtureLegacyHub(hubRoot: string, netDir: string): {
  adminToken: string
  secretValue: string
  blobSha: string
  trustPubPem: string
} {
  const stateDir = join(hubRoot, 'state')
  const blobDir = join(stateDir, 'agent-blobs')
  mkdirSync(blobDir, { recursive: true })
  mkdirSync(netDir, { recursive: true })

  const adminToken = 'legacy-hub-admin-passphrase-2026'
  writeFileSync(join(stateDir, 'admin-token'), `${adminToken}\n`, { mode: 0o600 })

  const blobContent = Buffer.from('#!/bin/sh\necho migrated-from-hub\n', 'utf8')
  const blobSha = createHash('sha256').update(blobContent).digest('hex')
  writeFileSync(join(blobDir, blobSha), blobContent)

  const agentConfig = {
    rev: 5,
    updatedAt: '2026-11-27T05:00:00.000Z',
    model: {
      name: 'MigratedDefault',
      baseUrl: 'https://api.anthropic.com',
      keySecret: { secretId: 'model' },
      defaultModels: { claude: 'claude-3-7-sonnet' },
    },
    instructions: { text: 'Migrated global instructions from old Hub' },
    skills: [
      {
        id: 'sk-migrated',
        name: 'migrated-skill',
        description: 'Migrated skill with blob',
        body: 'Run scripts/check.sh',
        files: [
          {
            path: 'scripts/check.sh',
            size: blobContent.byteLength,
            sha256: blobSha,
            executable: true,
          },
        ],
        engines: {
          claude: { enabled: true },
          codex: { enabled: true },
          opencode: { enabled: true },
        },
      },
    ],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    deviceOverrides: {},
  }
  writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(agentConfig, null, 2))

  const secretValue = 'sk-ant-migrated-hub-secret-999'
  writeFileSync(
    join(stateDir, 'agent-secrets.json'),
    JSON.stringify({
      version: 1,
      secrets: {
        model: { value: secretValue, updatedAt: '2026-11-27T05:00:00.000Z' },
      },
    }),
  )

  writeFileSync(
    join(stateDir, 'release-source.json'),
    JSON.stringify({
      enabled: true,
      repo: 'grassX1998/starhive',
      apiBaseUrl: 'https://api.github.com',
      pollIntervalMs: 900_000,
      includePrerelease: false,
      proxyUrl: 'http://100.64.0.2:10808',
      token: 'ghp_legacy_secret_token_do_not_leak',
    }),
  )

  const { publicKey } = generateKeyPairSync('ed25519')
  const trustPubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  writeFileSync(
    join(stateDir, 'trust.json'),
    JSON.stringify(
      {
        keys: [
          {
            publicKeyPem: trustPubPem,
            fingerprint: '0123456789abcdef',
            addedAt: '2026-11-15T12:57:00.000Z',
          },
        ],
      },
      null,
      2,
    ),
  )

  writeFileSync(join(stateDir, 'headscale-api-key'), 'hs-legacy-key-secret\n', { mode: 0o600 })
  writeFileSync(join(netDir, 'config.yaml'), 'listen_addr: 127.0.0.1:18080\n')

  const db = new DatabaseSync(join(stateDir, 'gateway.db'))
  db.exec(`
    CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      hostname TEXT NOT NULL,
      display_name TEXT,
      secret_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT,
      version TEXT NOT NULL,
      os TEXT NOT NULL,
      arch TEXT NOT NULL,
      tailnet_ip TEXT,
      tailnet_name TEXT,
      auto_update INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE revoked_devices (
      device_id TEXT PRIMARY KEY,
      revoked_at TEXT NOT NULL,
      reason TEXT
    );
    CREATE TABLE tailnet_policy_revisions (
      revision INTEGER PRIMARY KEY,
      model_json TEXT NOT NULL,
      compiled_json TEXT NOT NULL,
      compiled_sha256 TEXT NOT NULL,
      message TEXT NOT NULL,
      changes_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `)
  const insertDev = db.prepare(
    `INSERT INTO devices (id, hostname, display_name, secret_hash, created_at, version, os, arch, tailnet_ip, auto_update)
     VALUES (?, ?, ?, 'hash', '2026-11-20T00:00:00Z', '0.21.0', ?, ?, ?, ?)`,
  )
  insertDev.run('dev-root', 'glu-server', 'GLU 主节点', 'linux', 'x64', '100.64.0.3', 0)
  insertDev.run('dev-trusted', 'macbook-pro', 'MacBook 管理机', 'darwin', 'arm64', '100.64.0.5', 0)
  insertDev.run('dev-worker', 'glu-research', 'GPU 算力机', 'linux', 'x64', '100.64.0.4', 1)
  insertDev.run('dev-revoked', 'old-laptop', '已淘汰旧机', 'darwin', 'x64', '100.64.0.9', 0)
  db.prepare(`INSERT INTO revoked_devices (device_id, revoked_at, reason) VALUES ('dev-revoked', '2026-11-25T00:00:00Z', 'retired')`).run()

  const model = {
    ...createEmptyTailnetPolicyModel(),
    customTags: [{ name: 'tag:role-gpu', label: 'GPU 算力' }],
  }
  db.prepare(
    `INSERT INTO tailnet_policy_revisions (revision, model_json, compiled_json, compiled_sha256, message, changes_json, created_at)
     VALUES (3, ?, '{}', 'abcdef0123456789', '迁移前策略 v3', '[]', '2026-11-27T04:00:00Z')`,
  ).run(JSON.stringify(model))
  db.close()

  return { adminToken, secretValue, blobSha, trustPubPem }
}

describe('Phase 3 Hub -> Zero-Hub migration E2E', () => {
  it('migrates full legacy Hub state into Zero-Hub Workspace, distributes member bundles, and boots pure Zero-Hub cluster without any Hub', async () => {
    const hubRoot = makeTempDir('starhive-p3-hub-')
    const netDir = makeTempDir('starhive-p3-net-')
    const rootBrokerDir = makeTempDir('starhive-p3-root-')
    const workerBrokerDir = makeTempDir('starhive-p3-worker-')
    const bundlesDir = makeTempDir('starhive-p3-bundles-')
    const webDir = makeTempDir('starhive-p3-web-')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    // 模拟本机旧 Broker credentials.json（用于自动识别 rootDeviceId）
    mkdirSync(join(rootBrokerDir, 'state'), { recursive: true })
    writeFileSync(
      join(rootBrokerDir, 'state', 'credentials.json'),
      JSON.stringify({
        deviceId: 'dev-root',
        deviceSecret: 'old-hub-secret',
        gatewayUrl: 'https://100.64.0.3:8443',
      }),
    )

    const fixture = createFixtureLegacyHub(hubRoot, netDir)

    // 1. 只读 inspect 不泄露任何明文密钥
    const inspected = inspectHubState(hubRoot)
    expect(inspected.agentConfigRev).toBe(5)
    expect(inspected.secretIds).toEqual(['model'])
    expect(inspected.blobHashes).toEqual([fixture.blobSha])
    expect(inspected.tailnetPolicyRevision).toBe(3)
    expect(inspected.hasReleaseSource).toBe(true)
    expect(inspected.hasReleaseToken).toBe(true)
    expect(inspected.activeDevices.map(d => d.deviceId)).toEqual([
      'dev-root',
      'dev-trusted',
      'dev-worker',
    ])
    expect(inspected.revokedDeviceIds).toEqual(['dev-revoked'])
    expect(JSON.stringify(inspected)).not.toContain(fixture.secretValue)
    expect(JSON.stringify(inspected)).not.toContain('ghp_legacy_secret_token')

    // 2. dry-run 零磁盘写入
    const drySummary = await migrateHubToZeroHub({
      hubRoot,
      brokerRoot: rootBrokerDir,
      netDir,
      bundlesDir,
      trustedDeviceIds: ['dev-trusted'],
      dryRun: true,
    })
    expect(drySummary.dryRun).toBe(true)
    expect(drySummary.rootDeviceId).toBe('dev-root')
    expect(drySummary.members.map(m => `${m.deviceId}:${m.role}`)).toEqual([
      'dev-root:root',
      'dev-trusted:trusted',
      'dev-worker:untrusted',
    ])
    expect(WorkspaceRuntime.exists(rootBrokerDir)).toBe(false)

    // 3. 正式执行无损迁移
    const summary = await migrateHubToZeroHub({
      hubRoot,
      brokerRoot: rootBrokerDir,
      netDir,
      bundlesDir,
      trustedDeviceIds: ['dev-trusted'],
    })
    expect(summary.dryRun).toBe(false)
    expect(summary.rootDeviceId).toBe('dev-root')
    expect(summary.authSource).toBe('admin-token')
    expect(summary.migratedAgentConfigRev).toBe(5)
    expect(summary.migratedBlobCount).toBe(1)
    expect(summary.migratedTailnetPolicyRevision).toBe(3)
    expect(summary.migratedReleaseSource).toBe(true)
    expect(summary.migratedAutoUpdateDevices).toEqual(['dev-worker'])
    expect(summary.migratedTrustKeys).toBe(1)
    expect(summary.migratedHeadscaleKeyPath).toBe(join(netDir, 'headscale-api-key'))
    expect(existsSync(summary.recoveryPhraseFile)).toBe(true)
    expect(existsSync(join(netDir, 'headscale-api-key'))).toBe(true)

    const providerCfg = JSON.parse(
      readFileSync(join(rootBrokerDir, 'state', 'tailnet-provider.json'), 'utf8'),
    ) as { apiKeyFile: string; apiUrl: string }
    expect(providerCfg.apiKeyFile).toBe(join(netDir, 'headscale-api-key'))
    expect(providerCfg.apiUrl).toBe('http://127.0.0.1:18080')

    // 4. 重复执行不带 force 会被安全拦截
    await expect(
      migrateHubToZeroHub({ hubRoot, brokerRoot: rootBrokerDir, netDir, bundlesDir }),
    ).rejects.toThrow(/already exists/)

    // 5. 使用真实 Broker CLI `workspace apply-bundle` 在 worker 节点导入迁移包
    const workerEntry = summary.members.find(m => m.deviceId === 'dev-worker')
    expect(workerEntry?.bundlePath).toBeDefined()
    let applyOut = ''
    const applyCode = await cliMain(
      [
        'workspace',
        'apply-bundle',
        workerEntry!.bundlePath!,
        '--root',
        workerBrokerDir,
        '--enable-web',
        '--bind',
        'loopback',
      ],
      {
        stdout: {
          write: chunk => {
            applyOut += chunk
          },
        },
      },
    )
    expect(applyCode).toBe(0)
    expect(JSON.parse(applyOut)).toMatchObject({
      workspaceId: summary.workspaceId,
      deviceId: 'dev-worker',
      role: 'untrusted',
      blobCount: 1,
      trustKeysAdded: 1,
    })
    expect((await readTrustKeys(workerBrokerDir)).length).toBe(1)

    // 6. 测试 `workspace export-member` CLI 可离线为新增节点签发迁移包
    const extraBundlePath = join(bundlesDir, 'extra-node.json')
    const exportCode = await cliMain(
      [
        'workspace',
        'export-member',
        'dev-extra',
        '--out',
        extraBundlePath,
        '--role',
        'untrusted',
        '--label',
        'Extra Node',
        '--root',
        rootBrokerDir,
      ],
      { stdout: { write: () => undefined } },
    )
    expect(exportCode).toBe(0)
    expect(existsSync(extraBundlePath)).toBe(true)

    // 7. 彻底脱离旧 Hub，纯 Zero-Hub 模式拉起 Root + Worker 两个 Broker，验证所有迁移数据实时生效！
    const portMap = new Map<string, number>()
    const workerBroker = new BrokerClient({
      credentials: { deviceId: 'dev-worker', deviceSecret: '', gatewayUrl: '' },
      gatewayUrl: '',
      tmuxSocket: uniqueTmuxSocket('p3-worker'),
      root: workerBrokerDir,
      hostname: 'glu-research',
      version: '0.22.0',
      toolsDetector: async () => ({ codex: false, claude: false }),
      tailnetDetector: async () => ({ ip: '127.0.0.1', name: 'glu-research' }),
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
        resolvePeerEndpoint: entry => {
          const p = portMap.get(entry.deviceId)
          return p !== undefined ? { host: '127.0.0.1', port: p } : null
        },
      },
    })
    cleanups.push(() => workerBroker.stop())
    workerBroker.start()
    portMap.set('dev-worker', await workerBroker.startPeerServer())

    const rootBroker = new BrokerClient({
      credentials: { deviceId: 'dev-root', deviceSecret: '', gatewayUrl: '' },
      gatewayUrl: '',
      tmuxSocket: uniqueTmuxSocket('p3-root'),
      root: rootBrokerDir,
      hostname: 'glu-server',
      version: '0.22.0',
      toolsDetector: async () => ({ codex: false, claude: false }),
      tailnetDetector: async () => ({ ip: '127.0.0.1', name: 'glu-server' }),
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
        tailnetProvider: null,
        resolvePeerEndpoint: entry => {
          const p = portMap.get(entry.deviceId)
          return p !== undefined ? { host: '127.0.0.1', port: p } : null
        },
      },
    })
    cleanups.push(() => rootBroker.stop())
    rootBroker.start()
    portMap.set('dev-root', await rootBroker.startPeerServer())

    expect(await rootBroker.activePeerPool!.ensureConnected('dev-worker', 5_000)).toBe(true)
    await waitFor(
      () =>
        (rootBroker.localWeb?.activePort ?? 0) > 0 &&
        (workerBroker.localWeb?.activePort ?? 0) > 0 &&
        workerBroker.agentConfigManager?.currentRev() === 5,
    )

    // 7a. 旧 Hub admin-token 可无缝登录两台节点的本地 Web！
    const rootLogin = await httpsJson({
      port: rootBroker.localWeb!.activePort,
      method: 'POST',
      path: '/api/login',
      body: { token: fixture.adminToken },
    })
    expect(rootLogin.status).toBe(200)
    const workerLogin = await httpsJson({
      port: workerBroker.localWeb!.activePort,
      method: 'POST',
      path: '/api/login',
      body: { token: fixture.adminToken },
    })
    expect(workerLogin.status).toBe(200)

    // 7b. Worker 成功解封迁移过来的加密 Secret，且本地渲染 rev=5
    expect(workerBroker.workspaceRuntime!.store.readSecret('model')).toBe(fixture.secretValue)

    // 7c. Root 本地 Web 的 /api/agent-config、/api/releases/github 与 NS2 tailnet.policy 均完整保留
    const cfgRes = await httpsJson({
      port: rootBroker.localWeb!.activePort,
      method: 'GET',
      path: '/api/agent-config',
      cookie: rootLogin.setCookie!,
    })
    expect(cfgRes.status).toBe(200)
    expect((cfgRes.body.config as { rev: number }).rev).toBe(5)
    expect((cfgRes.body.secrets as Record<string, { set: boolean }>).model?.set).toBe(true)

    const relRes = await httpsJson({
      port: rootBroker.localWeb!.activePort,
      method: 'GET',
      path: '/api/releases/github',
      cookie: rootLogin.setCookie!,
    })
    expect(relRes.status).toBe(200)
    expect((relRes.body.source as { hasToken: boolean; proxyUrl?: string }).hasToken).toBe(true)
    expect((relRes.body.source as { proxyUrl?: string }).proxyUrl).toBe('http://100.64.0.2:10808')
    expect(
      (relRes.body.autoUpdate as { devices: Record<string, boolean> }).devices['dev-worker'],
    ).toBe(true)

    const migratedPolicy = rootBroker.workspaceRuntime!.getConfig<WorkspaceTailnetPolicyRecord>(
      WORKSPACE_TAILNET_POLICY_KEY,
    )
    expect(migratedPolicy?.revision).toBe(3)
    expect(migratedPolicy?.model.customTags).toEqual([{ name: 'tag:role-gpu', label: 'GPU 算力' }])
  }, 20_000)
})
