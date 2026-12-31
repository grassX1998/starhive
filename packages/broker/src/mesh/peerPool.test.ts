import { Agent as HttpsAgent, createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FEATURE_HEADER,
  MAX_WS_PAYLOAD_BYTES,
  type BrokerFeature,
  type DeviceSummary,
  type PeerDirectoryDocument,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

import { BotUiWorkspace } from '../bot/uiWorkspace.js'
import { HierarchicalMemoryStore } from '../memory/store.js'
import { buildBrokerRequestedFeatures } from '../rpc/helloAndHeartbeat.js'
import { TelemetryClusterAggregator } from '../telemetry/clusterAggregator.js'
import { FindingDedupeStore } from '../telemetry/findingDedupeStore.js'
import { TelemetryFindingInboxStore } from '../telemetry/findingInboxStore.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { ensureWorkspaceSelfSignedTls, REVOKE_PROOF_HEADER } from '../workspace/tls.js'
import { MtlsPeerPool } from './peerPool.js'
import { PeerServer } from './peerServer.js'
import type { DeviceRuntime, PeerSession } from './peerSession.js'

describe('MtlsPeerPool onPeerInfoRefreshed contract', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('does NOT fire onPeerInfoRefreshed on ws.open with stale version, and fires it only after /peer/info returns real version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-test-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const selfId = generateDeviceIdentity()
    const peerId = generateDeviceIdentity()
    const selfTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(dir, 'self'),
      identity: selfId,
      persistKey: false,
    })
    const peerTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(dir, 'peer'),
      identity: peerId,
      persistKey: false,
    })

    let releasePeerInfo: (() => void) | null = null
    const peerInfoGate = new Promise<void>(resolve => {
      releasePeerInfo = resolve
    })

    const server = createHttpsServer(
      {
        key: peerTls.keyPem,
        cert: peerTls.certPem,
        requestCert: true,
        rejectUnauthorized: false,
      },
      async (req, res) => {
        if (req.url === '/peer/info') {
          await peerInfoGate
          const device: DeviceSummary = {
            deviceId: peerId.deviceId,
            hostname: 'peer-host',
            os: 'linux',
            arch: 'x64',
            version: '0.27.0',
            status: 'online',
            lastSeenAt: new Date().toISOString(),
            caps: ['fs', 'chat'],
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ device }))
          return
        }
        res.writeHead(404)
        res.end()
      },
    )

    const wss = new WebSocketServer({ server, path: '/ws/peer' })
    cleanups.push(async () => {
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0

    const changedVersions: string[] = []
    const refreshedVersions: string[] = []

    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      callbacks: {
        onDeviceChanged: summary => {
          changedVersions.push(summary.version)
        },
        onPeerInfoRefreshed: summary => {
          refreshedVersions.push(summary.version)
        },
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())

    const nowIso = new Date().toISOString()
    const doc: PeerDirectoryDocument = {
      version: 1,
      epoch: 1,
      generatedAt: nowIso,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 'salt', hash: 'hash', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'peer-host',
          os: 'linux',
          arch: 'x64',
          version: '0.26.0', // stale cached version from before upgrade
          lastSeenAt: nowIso,
          peerPort: port,
          caps: ['fs'],
          features: [],
          webEnabled: false,
        },
      ],
    }

    pool.setActive(true)
    pool.syncDirectory(doc)
    expect(await pool.ensureConnected(peerId.deviceId, 5_000)).toBe(true)

    // ws.open fired onDeviceChanged immediately with cached version 0.26.0,
    // but onPeerInfoRefreshed MUST NOT have fired yet.
    expect(changedVersions).toEqual(['0.26.0'])
    expect(refreshedVersions).toEqual([])

    // Now unblock /peer/info returning real upgraded version 0.27.0
    releasePeerInfo!()
    const deadline = Date.now() + 3_000
    while (refreshedVersions.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20))
    }

    expect(refreshedVersions).toEqual(['0.27.0'])
    expect(changedVersions).toEqual(['0.26.0', '0.27.0'])
  })

  it('backs off exponentially when peer closes immediately after open (e.g. 1002 BAD_REQUEST)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-backoff-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('dev-self')
    const peerId = generateDeviceIdentity('dev-peer')
    const selfTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(dir, 'self'),
      identity: selfId,
      persistKey: false,
    })
    const peerTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(dir, 'peer'),
      identity: peerId,
      persistKey: false,
    })

    const openTimestamps: number[] = []
    const wss = new WebSocketServer({ noServer: true })
    const server = createHttpsServer(
      { key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false },
      (_req, res) => {
        res.statusCode = 404
        res.end()
      },
    )
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, ws => {
        openTimestamps.push(Date.now())
        // 建连后立刻模拟旧版节点 1002 BAD_REQUEST 踢断连接
        setTimeout(() => ws.close(1002, 'BAD_REQUEST'), 5)
      })
    })
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate()
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      reconnectMinMs: 40,
      reconnectMaxMs: 400,
      stableConnectionMs: 2_000,
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())
    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'legacy-peer',
          os: 'darwin',
          arch: 'arm64',
          version: '0.39.0',
          peerPort: port,
          webEnabled: false,
          features: ['mesh.v1', 'workspace.v1', 'future.unknown.v1'],
          caps: ['fs'],
          lastSeenAt: null,
        },
      ],
      revoked: [],
    })

    // 等待 4 次连接尝试（40 + 80 + 160 = 280ms），验证第 3 次间隔明显大于第 1 次（指数退避生效）
    const deadline = Date.now() + 2_000
    while (openTimestamps.length < 4 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    expect(openTimestamps.length).toBeGreaterThanOrEqual(4)
    const gap1 = openTimestamps[1]! - openTimestamps[0]!
    const gap3 = openTimestamps[3]! - openTimestamps[2]!
    expect(gap3).toBeGreaterThan(gap1 * 2)
  })

  it('terminates blackhole no-pong connections on both MtlsPeerPool and PeerServer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peer-heartbeat-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('hb-self')
    const peerId = generateDeviceIdentity('hb-peer')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    // 1) MtlsPeerPool 出站连接对端不回 pong（autoPong: false）→ 心跳超时自动断开并触发 onPeerDisconnected
    const blackholeWss = new WebSocketServer({ noServer: true, autoPong: false })
    const blackholeServer = createHttpsServer(
      { key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false },
      (_req, res) => { res.statusCode = 404; res.end() },
    )
    blackholeServer.on('upgrade', (req, socket, head) => {
      blackholeWss.handleUpgrade(req, socket, head, () => undefined)
    })
    cleanups.push(async () => {
      for (const client of blackholeWss.clients) client.terminate()
      blackholeWss.close()
      await new Promise<void>(resolve => blackholeServer.close(() => resolve()))
    })
    await new Promise<void>(resolve => blackholeServer.listen(0, '127.0.0.1', () => resolve()))
    const blackholePort = (blackholeServer.address() as { port: number }).port

    let disconnectedCount = 0
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port: blackholePort }),
      pingIntervalMs: 40,
      reconnectMinMs: 5_000,
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => { disconnectedCount += 1 },
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())
    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'blackhole',
          os: 'linux',
          arch: 'x64',
          version: '0.40.0',
          peerPort: blackholePort,
          webEnabled: false,
          features: [],
          caps: [],
          lastSeenAt: null,
        },
      ],
    })
    expect(await pool.ensureConnected(peerId.deviceId, 3_000)).toBe(true)
    await vi.waitFor(() => {
      expect(disconnectedCount).toBeGreaterThanOrEqual(1)
      expect(pool.isOnline(peerId.deviceId)).toBe(false)
    }, { timeout: 2_000 })

    // 2) PeerServer 入站连接客户端不回 pong（autoPong: false）→ 心跳超时强制 terminate 并关闭 PeerSession
    const sessionClose = vi.fn(async () => undefined)
    const fakeRuntime: DeviceRuntime = {
      createSession: () =>
        ({
          sessionId: 'sess-hb-1',
          negotiated: [],
          dispatch: async () => ({}),
          writeTerminal: () => undefined,
          close: sessionClose,
        }) as unknown as PeerSession,
    } as unknown as DeviceRuntime
    const peerServer = new PeerServer({
      runtime: fakeRuntime,
      tls: peerTls,
      isRevoked: () => false,
      verifyPeerCert: () => selfId.deviceId,
      getSummary: () => ({
        deviceId: peerId.deviceId,
        hostname: 'peer-srv',
        os: 'linux',
        arch: 'x64',
        version: '0.40.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        caps: [],
      }),
      pingIntervalMs: 40,
    })
    cleanups.push(() => peerServer.close())
    const { port: peerSrvPort } = await peerServer.listen(['127.0.0.1'], 0)
    const silentClient = new WebSocket(`wss://127.0.0.1:${peerSrvPort}/ws/peer`, {
      key: selfTls.keyPem,
      cert: selfTls.certPem,
      rejectUnauthorized: false,
      autoPong: false,
    })
    cleanups.push(() => { silentClient.terminate() })
    await new Promise<void>((resolve, reject) => {
      silentClient.once('open', () => resolve())
      silentClient.once('error', reject)
    })
    expect(peerServer.listConnectedPeers()).toEqual([selfId.deviceId])
    await vi.waitFor(() => {
      expect(peerServer.listConnectedPeers()).toEqual([])
      expect(sessionClose).toHaveBeenCalledTimes(1)
    }, { timeout: 2_000 })
  })

  it('clears reconnectTimer after verified onRevokeProof and blocks connectLink when selfDeviceId is revoked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peer-revoke-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('rev-self')
    const peerId = generateDeviceIdentity('rev-peer')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    let attempts = 0
    const server = createHttpsServer(
      { key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false },
      (_req, res) => { res.statusCode = 404; res.end() },
    )
    server.on('upgrade', (_req, socket) => {
      attempts += 1
      socket.write(
        `HTTP/1.1 403 Forbidden\r\n${REVOKE_PROOF_HEADER}: signed-proof-ok\r\nConnection: close\r\n\r\n`,
      )
      socket.destroy()
    })
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    let selfRevoked = false
    const onSelfRevoked = vi.fn()
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: id => selfRevoked && id === selfId.deviceId,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      reconnectMinMs: 60,
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
        onRevokeProof: async () => {
          await new Promise(r => setTimeout(r, 15))
          selfRevoked = true
          return true
        },
        onSelfRevoked,
      },
    })
    cleanups.push(() => pool.close())
    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'rev-peer',
          os: 'linux',
          arch: 'x64',
          version: '0.40.0',
          peerPort: port,
          webEnabled: false,
          features: [],
          caps: [],
          lastSeenAt: null,
        },
      ],
    })

    await vi.waitFor(() => expect(onSelfRevoked).toHaveBeenCalledTimes(1), { timeout: 2_000 })
    const attemptsAfterRevoke = attempts
    await new Promise(r => setTimeout(r, 220))
    expect(attempts).toBe(attemptsAfterRevoke)
  })

  it('PeerServer replies UNSUPPORTED_BY_DEVICE on unknown req op and ignores unknown evt op without closing WS, while closing 1002 on malformed JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peer-unknown-op-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('cli-self')
    const peerId = generateDeviceIdentity('srv-peer')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    const fakeRuntime: DeviceRuntime = {
      createSession: () =>
        ({
          sessionId: 'sess-compat-1',
          negotiated: ['mesh.v1'],
          dispatch: async (frame: { op: string }) => {
            if (frame.op === 'projects.list') return { projects: [] }
            return {}
          },
          writeTerminal: () => undefined,
          close: async () => undefined,
        }) as unknown as PeerSession,
    } as unknown as DeviceRuntime

    const peerServer = new PeerServer({
      runtime: fakeRuntime,
      tls: peerTls,
      isRevoked: () => false,
      verifyPeerCert: () => selfId.deviceId,
      getSummary: () => ({
        deviceId: peerId.deviceId,
        hostname: 'peer-compat',
        os: 'linux',
        arch: 'x64',
        version: '0.135.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        caps: [],
      }),
      pingIntervalMs: 0,
    })
    cleanups.push(() => peerServer.close())
    const { port } = await peerServer.listen(['127.0.0.1'], 0)

    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/peer`, {
      key: selfTls.keyPem,
      cert: selfTls.certPem,
      rejectUnauthorized: false,
      headers: { [FEATURE_HEADER]: 'mesh.v1' },
    })
    cleanups.push(() => { ws.terminate() })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    const received: Array<Record<string, unknown>> = []
    ws.on('message', data => {
      received.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>)
    })

    // 1. 未知 req op：回复 UNSUPPORTED_BY_DEVICE 且保持 WS OPEN
    ws.send(JSON.stringify({ t: 'req', id: 'u-1', op: 'future.unknownRpc', body: {} }))
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 2_000 })
    expect(received[0]).toMatchObject({
      t: 'res',
      id: 'u-1',
      ok: false,
      error: { code: 'UNSUPPORTED_BY_DEVICE' },
    })
    expect(ws.readyState).toBe(WebSocket.OPEN)

    // 2. 未知 evt op：静默忽略且保持 WS OPEN
    ws.send(JSON.stringify({ t: 'evt', op: 'future.unknownEvt', body: { k: 1 } }))
    // 3. 同一连接上继续发合法请求仍正常响应
    ws.send(JSON.stringify({ t: 'req', id: 'p-1', op: 'projects.list', body: {} }))
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 2_000 })
    expect(received[1]).toEqual({ t: 'res', id: 'p-1', ok: true, body: { projects: [] } })
    expect(ws.readyState).toBe(WebSocket.OPEN)

    // 4. 非法 JSON 仍触发 1002 BAD_REQUEST 断开连接
    const closed = new Promise<{ code: number; reason: string }>(resolve => {
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
    })
    ws.send('{invalid-json')
    expect(await closed).toEqual({ code: 1002, reason: 'BAD_REQUEST' })
  })

  it('cross-version regression: new node with TelemetryClusterAggregator stays connected to legacy 0.133.1 peer (mesh.v1 only, 1002 on unknown op) and dispatches broker.directUpdate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-legacy-compat-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const newId = generateDeviceIdentity('new-root')
    const legacyId = generateDeviceIdentity('legacy-0133')
    const newTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'new'), identity: newId, persistKey: false })
    const legacyTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'legacy'), identity: legacyId, persistKey: false })

    let legacy1002Count = 0
    const receivedOps: string[] = []
    const legacyWss = new WebSocketServer({ noServer: true })
    legacyWss.on('headers', headers => {
      // 模拟旧版 0.133.1 节点：握手只回传 mesh.v1（无 telemetry.pull.v1）
      headers.push(`${FEATURE_HEADER}: mesh.v1`)
    })
    const legacyServer = createHttpsServer(
      { key: legacyTls.keyPem, cert: legacyTls.certPem, requestCert: true, rejectUnauthorized: false },
      (req, res) => {
        if (req.url === '/peer/info') {
          res.statusCode = 200
          res.setHeader('content-type', 'application/json')
          res.end(
            JSON.stringify({
              protocol: 1,
              features: ['mesh.v1'],
              device: {
                deviceId: legacyId.deviceId,
                hostname: 'legacy-node',
                os: 'linux',
                arch: 'x64',
                version: '0.133.1',
                status: 'online',
                lastSeenAt: new Date().toISOString(),
                caps: [],
              },
            }),
          )
          return
        }
        res.statusCode = 404
        res.end()
      },
    )
    legacyServer.on('upgrade', (req, socket, head) => {
      legacyWss.handleUpgrade(req, socket, head, ws => {
        ws.on('message', data => {
          const msg = JSON.parse(data.toString('utf8')) as { t?: string; id?: string; op?: string }
          if (typeof msg.op === 'string') receivedOps.push(msg.op)
          if (msg.t === 'req' && msg.op === 'broker.directUpdate') {
            ws.send(JSON.stringify({ t: 'res', id: msg.id, ok: true, body: {} }))
            return
          }
          // 模拟旧版 0.133.1：遇到不认识的 op（如 telemetry.pullClusters）立即 1002 断开
          legacy1002Count += 1
          ws.close(1002, 'BAD_REQUEST')
        })
      })
    })
    cleanups.push(async () => {
      for (const client of legacyWss.clients) client.terminate()
      legacyWss.close()
      await new Promise<void>(resolve => legacyServer.close(() => resolve()))
    })
    await new Promise<void>(resolve => legacyServer.listen(0, '127.0.0.1', () => resolve()))
    const legacyPort = (legacyServer.address() as { port: number }).port

    const pool = new MtlsPeerPool({
      selfDeviceId: newId.deviceId,
      getTls: () => newTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port: legacyPort }),
      pingIntervalMs: 0,
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())

    const aggregator = new TelemetryClusterAggregator({
      brokerRoot: join(dir, 'agg'),
      selfDeviceId: newId.deviceId,
      isTrustedNode: () => true,
      getPeerRole: () => 'member',
      getPeerPool: () => pool,
      listBots: () => [],
      resolveLocalBotTarget: () => null,
      inboxStore: new TelemetryFindingInboxStore(join(dir, 'agg')),
      dedupeStore: new FindingDedupeStore(join(dir, 'agg')),
      memoryStore: new HierarchicalMemoryStore(join(dir, 'agg')),
      pollIntervalMs: 0,
    })
    cleanups.push(() => aggregator.stop())
    aggregator.attachPeerPool()

    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: legacyId.deviceId,
          hostname: 'legacy-node',
          os: 'linux',
          arch: 'x64',
          version: '0.133.1',
          peerPort: legacyPort,
          webEnabled: false,
          features: ['mesh.v1'],
          caps: [],
          lastSeenAt: null,
        },
      ],
    })

    expect(await pool.ensureConnected(legacyId.deviceId, 3_000)).toBe(true)
    await new Promise(r => setTimeout(r, 80))
    expect(legacy1002Count).toBe(0)
    expect(receivedOps).not.toContain('telemetry.pullClusters')
    expect(pool.isOnline(legacyId.deviceId)).toBe(true)

    // 远程更新通道畅通，可顺利向旧版 0.133.1 节点下发 broker.directUpdate
    const res = await pool.request(legacyId.deviceId, 'broker.directUpdate', {
      updateId: 'upd-legacy-1',
      version: '0.135.0',
      tgzUrl: 'https://example.com/broker.tgz',
      manifestUrl: 'https://example.com/broker.manifest.json',
      sigUrl: 'https://example.com/broker.manifest.sig',
    })
    expect(res).toEqual({})
    expect(receivedOps).toEqual(['broker.directUpdate'])
    expect(legacy1002Count).toBe(0)
  })

  it('pauses reconnect while 403 revoke proof verification is pending (including syncDirectory) and handles invalid vs verified proof', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-403-race-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('self-403')
    const peerId = generateDeviceIdentity('peer-403')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    let attemptCount = 0
    const server = createHttpsServer(
      { key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false },
      (_req, res) => { res.writeHead(404).end() },
    )
    server.on('upgrade', (_req, socket) => {
      attemptCount += 1
      socket.write(
        `HTTP/1.1 403 Forbidden\r\n${REVOKE_PROOF_HEADER}: signed-proof-${attemptCount}\r\nConnection: close\r\n\r\n`,
      )
      socket.destroy()
    })
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const resolvers: Array<(verified: boolean) => void> = []
    let selfRevokedCount = 0
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      reconnectMinMs: 25,
      reconnectMaxMs: 50,
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
        onRevokeProof: () => new Promise<boolean>(resolve => { resolvers.push(resolve) }),
        onSelfRevoked: () => { selfRevokedCount += 1 },
      },
    })
    cleanups.push(() => pool.close())

    const doc: PeerDirectoryDocument = {
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'peer-403',
          os: 'linux',
          arch: 'x64',
          version: '0.135.0',
          peerPort: port,
          webEnabled: false,
          features: ['mesh.v1'],
          caps: [],
          lastSeenAt: null,
        },
      ],
    }

    pool.setActive(true)
    pool.syncDirectory(doc)
    await vi.waitFor(() => expect(resolvers).toHaveLength(1), { timeout: 2_000 })

    // 慢验签期间即便超过 reconnectMinMs 且多次触发 syncDirectory，也不得二次重连
    await new Promise(r => setTimeout(r, 80))
    pool.syncDirectory(doc)
    await new Promise(r => setTimeout(r, 50))
    expect(attemptCount).toBe(1)
    expect(selfRevokedCount).toBe(0)

    // 第一次验签返回 false：恢复退避重连，发起第 2 次连接
    resolvers[0]!(false)
    await vi.waitFor(() => expect(resolvers).toHaveLength(2), { timeout: 2_000 })
    expect(attemptCount).toBe(2)

    // 第二次验签返回 true：触发 onSelfRevoked 且不再重连
    resolvers[1]!(true)
    await vi.waitFor(() => expect(selfRevokedCount).toBe(1), { timeout: 2_000 })
    await new Promise(r => setTimeout(r, 90))
    expect(attemptCount).toBe(2)
  })

  it('destroys HttpsAgent on websocket close and refreshPeerInfo completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-agent-destroy-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('self-destroy')
    const peerId = generateDeviceIdentity('peer-destroy')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    const server = createHttpsServer(
      { key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false },
      (req, res) => {
        if (req.url === '/peer/info') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            device: {
              deviceId: peerId.deviceId,
              hostname: 'peer-destroy',
              os: 'linux',
              arch: 'x64',
              version: '0.135.0',
              status: 'online',
              lastSeenAt: new Date().toISOString(),
              caps: [],
            },
          }))
          return
        }
        res.writeHead(404).end()
      },
    )
    const wss = new WebSocketServer({ server, path: '/ws/peer' })
    cleanups.push(async () => {
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const destroySpy = vi.spyOn(HttpsAgent.prototype, 'destroy')
    cleanups.push(() => destroySpy.mockRestore())

    let refreshed = false
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerInfoRefreshed: () => { refreshed = true },
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())

    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'peer-destroy',
          os: 'linux',
          arch: 'x64',
          version: '0.135.0',
          peerPort: port,
          webEnabled: false,
          features: ['mesh.v1'],
          caps: [],
          lastSeenAt: null,
        },
      ],
    })

    expect(await pool.ensureConnected(peerId.deviceId, 3_000)).toBe(true)
    await vi.waitFor(() => expect(refreshed).toBe(true), { timeout: 2_000 })
    const afterRefreshCalls = destroySpy.mock.calls.length
    expect(afterRefreshCalls).toBeGreaterThanOrEqual(1)

    pool.close()
    await vi.waitFor(() => expect(destroySpy.mock.calls.length).toBeGreaterThan(afterRefreshCalls), { timeout: 2_000 })
  })

  it('ignores stale refreshPeerInfo response from previous connection generation after reconnect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-gen-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('self-gen')
    const peerId = generateDeviceIdentity('peer-gen')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    let infoReqCount = 0
    let releaseFirstInfo: (() => void) | null = null
    let firstInfoFlushed = false
    const server = createHttpsServer(
      { key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false },
      (req, res) => {
        if (req.url === '/peer/info') {
          infoReqCount += 1
          const reqNo = infoReqCount
          const sendInfo = (version: string, caps: string[]) => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
              JSON.stringify({
                device: {
                  deviceId: peerId.deviceId,
                  hostname: 'peer-gen',
                  os: 'linux',
                  arch: 'x64',
                  version,
                  status: 'online',
                  lastSeenAt: new Date().toISOString(),
                  caps,
                },
              }),
              () => {
                if (reqNo === 1) firstInfoFlushed = true
              },
            )
          }
          if (reqNo === 1) {
            releaseFirstInfo = () => sendInfo('0.135.0', ['old-cap'])
            return
          }
          sendInfo('0.136.0', ['new-cap'])
          return
        }
        res.writeHead(404).end()
      },
    )
    const wss = new WebSocketServer({ server, path: '/ws/peer' })
    const sockets: import('ws').WebSocket[] = []
    wss.on('connection', ws => {
      sockets.push(ws)
    })
    cleanups.push(async () => {
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const refreshedVersions: string[] = []
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      reconnectMinMs: 20,
      reconnectMaxMs: 40,
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerInfoRefreshed: summary => { refreshedVersions.push(summary.version) },
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())

    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'peer-gen',
          os: 'linux',
          arch: 'x64',
          version: '0.135.0',
          peerPort: port,
          webEnabled: false,
          features: ['mesh.v1'],
          caps: [],
          lastSeenAt: null,
        },
      ],
    })

    // 1. 首条连接建立并发出第 1 次 /peer/info（被挂起）
    await vi.waitFor(() => expect(releaseFirstInfo).not.toBeNull(), { timeout: 2_000 })
    expect(sockets).toHaveLength(1)

    // 2. 服务端断开旧连接触发重连，第 2 次 /peer/info 立即返回新版本 0.136.0
    sockets[0]!.close(1001, 'upgrade')
    await vi.waitFor(() => expect(refreshedVersions).toEqual(['0.136.0']), { timeout: 3_000 })
    expect(sockets.length).toBeGreaterThanOrEqual(2)

    // 3. 放行旧 gen 迟到的 /peer/info（0.135.0），应被静默丢弃且不覆写新 summary/caps
    releaseFirstInfo!()
    await vi.waitFor(() => expect(firstInfoFlushed).toBe(true), { timeout: 2_000 })
    await new Promise(r => setTimeout(r, 60))

    expect(refreshedVersions).toEqual(['0.136.0'])
    const current = pool.getSummary(peerId.deviceId)
    expect(current?.version).toBe('0.136.0')
    expect(current?.caps).toEqual(['new-cap'])
  })

  it('PeerServer attaches persistent runtime error listener after listening', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peer-runtime-err-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const peerId = generateDeviceIdentity('srv-runtime-err')
    const peerTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(dir, 'peer'),
      identity: peerId,
      persistKey: false,
    })
    const warn = vi.fn()
    const peerServer = new PeerServer({
      runtime: { createSession: vi.fn() } as unknown as DeviceRuntime,
      tls: peerTls,
      isRevoked: () => false,
      verifyPeerCert: () => undefined,
      getSummary: () => ({
        deviceId: peerId.deviceId,
        hostname: 'peer-err',
        os: 'linux',
        arch: 'x64',
        version: '0.135.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        caps: [],
      }),
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      pingIntervalMs: 0,
    })
    cleanups.push(() => peerServer.close())
    await peerServer.listen(['127.0.0.1'], 0)
    const servers = (peerServer as unknown as { servers: Map<string, HttpsServer> }).servers
    const server = servers.get('127.0.0.1')
    expect(server).toBeDefined()
    expect(() => server!.emit('error', new Error('simulated peer runtime error'))).not.toThrow()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('simulated peer runtime error'))
  })

  it('nudgeReconnect breaks long backoff immediately and logs expected vs actual deviceId on cert mismatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-nudge-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('nudge-self')
    const peerId = generateDeviceIdentity('nudge-peer')
    const wrongId = generateDeviceIdentity('nudge-wrong')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })
    const wrongTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'wrong'), identity: wrongId, persistKey: false })

    // 1. Verify cert rejection error includes expected vs actual deviceId
    const wrongSrv = createHttpsServer({ key: wrongTls.keyPem, cert: wrongTls.certPem, requestCert: true, rejectUnauthorized: false })
    const wrongWss = new WebSocketServer({ server: wrongSrv, path: '/ws/peer' })
    cleanups.push(async () => { wrongWss.close(); await new Promise<void>(r => wrongSrv.close(() => r())) })
    await new Promise<void>(r => wrongSrv.listen(0, '127.0.0.1', () => r()))
    const wrongPort = (wrongSrv.address() as { port: number }).port

    const debugLogs: string[] = []
    const mismatchPool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => false,
      resolveEndpoint: () => ({ host: '127.0.0.1', port: wrongPort }),
      reconnectMinMs: 10_000,
      reconnectMaxMs: 15_000,
      logger: { debug: m => debugLogs.push(m), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      callbacks: {
        onDeviceChanged: () => undefined, onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined, onExecExit: () => undefined, onFsChanged: () => undefined,
        onChatEvent: () => undefined, onTaskSetupProgress: () => undefined, onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined, onProjectsChanged: () => undefined,
        onTerminalData: () => undefined, onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => mismatchPool.close())
    mismatchPool.setActive(true)
    mismatchPool.syncDirectory({
      version: 1, epoch: 1, generatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [{ deviceId: peerId.deviceId, hostname: 'peer', os: 'linux', arch: 'x64', version: '0.60.0', peerPort: wrongPort, webEnabled: false, features: ['mesh.v1'], caps: [], lastSeenAt: null }],
    })
    await vi.waitFor(() => {
      expect(debugLogs.some(m => m.includes(`peer certificate rejected for ${peerId.deviceId} (got ${wrongId.deviceId})`))).toBe(true)
    }, { timeout: 2_000 })
    mismatchPool.close()

    // 2. Verify nudgeReconnect breaks a 15s backoff timer immediately once peer starts listening
    const probeSrv = createHttpsServer({ key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false })
    await new Promise<void>(r => probeSrv.listen(0, '127.0.0.1', () => r()))
    const targetPort = (probeSrv.address() as { port: number }).port
    await new Promise<void>(r => probeSrv.close(() => r()))

    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port: targetPort }),
      reconnectMinMs: 15_000,
      reconnectMaxMs: 15_000,
      callbacks: {
        onDeviceChanged: () => undefined, onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined, onExecExit: () => undefined, onFsChanged: () => undefined,
        onChatEvent: () => undefined, onTaskSetupProgress: () => undefined, onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined, onProjectsChanged: () => undefined,
        onTerminalData: () => undefined, onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())
    pool.setActive(true)
    pool.syncDirectory({
      version: 1, epoch: 1, generatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [{ deviceId: peerId.deviceId, hostname: 'peer', os: 'linux', arch: 'x64', version: '0.60.0', peerPort: targetPort, webEnabled: false, features: ['mesh.v1'], caps: [], lastSeenAt: null }],
    })
    // Wait until initial dial fails and enters 15s backoff timer
    await vi.waitFor(() => {
      const links = (pool as unknown as { links: Map<string, { reconnectTimer: unknown }> }).links
      expect(links.get(peerId.deviceId)?.reconnectTimer).not.toBeNull()
    }, { timeout: 2_000 })

    // Now start the peer server on targetPort and call nudgeReconnect()
    const realSrv = createHttpsServer({ key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false })
    const realWss = new WebSocketServer({ server: realSrv, path: '/ws/peer' })
    cleanups.push(async () => {
      pool.close()
      realWss.close()
      await new Promise<void>(r => {
        realSrv.close(() => r())
        realSrv.closeAllConnections()
      })
    })
    await new Promise<void>(r => realSrv.listen(targetPort, '127.0.0.1', () => r()))

    const t0 = Date.now()
    pool.nudgeReconnect()
    await vi.waitFor(() => expect(pool.isOnline(peerId.deviceId)).toBe(true), { timeout: 2_000 })
    expect(Date.now() - t0).toBeLessThan(3_000)
  })

  it('negotiates telemetry.pull.v1 between PeerServer (using buildBrokerRequestedFeatures) and MtlsPeerPool and serves telemetry.pullClusters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peer-telemetry-pull-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('tp-self')
    const peerId = generateDeviceIdentity('tp-peer')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    const prodFeatures = buildBrokerRequestedFeatures({
      hasAgentConfig: true,
      hasEngines: true,
      hasChat: true,
      hasScm: true,
      hasUsage: true,
      hasRoot: true,
      hasWorkspace: true,
    })

    let serverNegotiated: readonly BrokerFeature[] = []
    const fakeRuntime: DeviceRuntime = {
      createSession: ({ negotiated }: { negotiated: readonly BrokerFeature[] }) => {
        serverNegotiated = negotiated
        return {
          sessionId: 'sess-telemetry-pull-1',
          negotiated,
          dispatch: async (frame: { op: string }) => {
            if (frame.op === 'telemetry.pullClusters') {
              if (!negotiated.includes('mesh.v1') || !negotiated.includes('telemetry.pull.v1')) {
                throw new Error('UNSUPPORTED_BY_DEVICE')
              }
              return { sourceDeviceId: peerId.deviceId, clusters: [] }
            }
            return {}
          },
          writeTerminal: () => undefined,
          close: async () => undefined,
        } as unknown as PeerSession
      },
    } as unknown as DeviceRuntime

    const peerServer = new PeerServer({
      runtime: fakeRuntime,
      tls: peerTls,
      isRevoked: () => false,
      verifyPeerCert: () => selfId.deviceId,
      supportedFeatures: () => prodFeatures,
      getSummary: () => ({
        deviceId: peerId.deviceId,
        hostname: 'peer-telemetry',
        os: 'linux',
        arch: 'x64',
        version: '0.138.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        caps: ['fs', 'git', 'chat'],
      }),
      pingIntervalMs: 0,
    })
    cleanups.push(() => peerServer.close())
    const { port } = await peerServer.listen(['127.0.0.1'], 0)

    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      pingIntervalMs: 0,
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())

    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'peer-telemetry',
          os: 'linux',
          arch: 'x64',
          version: '0.138.0',
          peerPort: port,
          webEnabled: false,
          features: ['mesh.v1'],
          caps: ['fs', 'git', 'chat'],
          lastSeenAt: null,
        },
      ],
    })

    expect(await pool.ensureConnected(peerId.deviceId, 3_000)).toBe(true)
    expect(pool.hasFeature(peerId.deviceId, 'telemetry.pull.v1')).toBe(true)
    expect(serverNegotiated).toContain('mesh.v1')
    expect(serverNegotiated).toContain('telemetry.pull.v1')

    const res = await pool.request(peerId.deviceId, 'telemetry.pullClusters', { limit: 10 })
    expect(res).toEqual({ sourceDeviceId: peerId.deviceId, clusters: [] })
  })

  it('Zero-Hub Peer WS metrics.update 更新 link.summary.metrics 并触发 onDeviceChanged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peer-metrics-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity()
    const peerId = generateDeviceIdentity()
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })
    let serverWs: WebSocket | null = null

    const server = createHttpsServer(
      { key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false },
      (req, res) => {
        if (req.url === '/peer/info') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              device: {
                deviceId: peerId.deviceId,
                hostname: 'peer-metrics',
                os: 'win32',
                arch: 'x64',
                version: '0.160.0',
                status: 'online',
                lastSeenAt: '2026-12-22T08:00:00.000Z',
                caps: ['fs', 'git'],
              },
            }),
          )
          return
        }
        res.writeHead(404).end()
      },
    )
    const wss = new WebSocketServer({ server, path: '/ws/peer' })
    wss.on('connection', ws => {
      serverWs = ws
    })
    cleanups.push(async () => {
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const changed: DeviceSummary[] = []
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      callbacks: {
        onDeviceChanged: summary => {
          changed.push(summary)
        },
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())
    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'peer-metrics',
          os: 'win32',
          arch: 'x64',
          version: '0.160.0',
          peerPort: port,
          webEnabled: false,
          features: ['mesh.v1'],
          caps: ['fs', 'git'],
          lastSeenAt: null,
        },
      ],
    })

    expect(await pool.ensureConnected(peerId.deviceId, 3_000)).toBe(true)
    await vi.waitFor(() => expect(serverWs).not.toBeNull(), { timeout: 2_000 })
    const pushedMetrics = {
      cpuLoad: { load1: 0, load5: 0, load15: 0 },
      cpuPercent: 48.5,
      cpuCores: 16,
      sampledAt: '2026-12-22T08:15:00.000Z',
      mem: { totalBytes: 32 * 1024 ** 3, usedBytes: 12 * 1024 ** 3 },
      disk: { totalBytes: 500 * 1024 ** 3, usedBytes: 250 * 1024 ** 3 },
      uptimeSec: 5400,
    }
    serverWs!.send(JSON.stringify({ t: 'evt', op: 'metrics.update', body: { metrics: pushedMetrics } }))
    await vi.waitFor(
      () => expect(pool.getSummary(peerId.deviceId)?.metrics?.cpuPercent).toBe(48.5),
      { timeout: 2_000 },
    )
    expect(changed.some(s => s.metrics?.cpuPercent === 48.5)).toBe(true)
    expect(pool.getSummary(peerId.deviceId)?.lastSeenAt).toBe('2026-12-22T08:15:00.000Z')
  })

  it('transports ~900 KB escaped JSON via ui.readData and guards oversized WS frames with BAD_REQUEST without disconnecting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peer-frame-guard-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('guard-self')
    const peerId = generateDeviceIdentity('guard-peer')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    const uiWorkspace = new BotUiWorkspace({ brokerRoot: join(dir, 'broker'), homeDir: join(dir, 'home') })
    const items = Array.from({ length: 14_000 }, (_, i) => ({
      id: i,
      text: `row-${i} "quoted" \\path\\to\\file\nline2`,
    }))
    const rawLarge = JSON.stringify({ count: items.length, items })
    expect(Buffer.byteLength(rawLarge, 'utf8')).toBeGreaterThan(850 * 1024)
    await uiWorkspace.writeDataFile('bot:starhive', 'large.json', rawLarge)

    const warnLogs: string[] = []
    const fakeRuntime: DeviceRuntime = {
      createSession: () =>
        ({
          sessionId: 'sess-guard-1',
          negotiated: ['mesh.v1', 'bot.v1'],
          dispatch: async (frame: { op: string; body: Record<string, unknown> }) => {
            if (frame.op === 'bot.rpc') {
              const action = frame.body.action
              if (action === 'ui.readData') {
                const key = (frame.body.payload as { key: string }).key
                return uiWorkspace.readData(String(frame.body.botId), key)
              }
              if (action === 'ui.readPageBundle') {
                return { huge: 'x'.repeat(MAX_WS_PAYLOAD_BYTES + 128 * 1024) }
              }
            }
            if (frame.op === 'projects.list') return { projects: [] }
            return {}
          },
          writeTerminal: () => undefined,
          close: async () => undefined,
        }) as unknown as PeerSession,
    } as unknown as DeviceRuntime

    const peerServer = new PeerServer({
      runtime: fakeRuntime,
      tls: peerTls,
      isRevoked: () => false,
      verifyPeerCert: () => selfId.deviceId,
      getSummary: () => ({
        deviceId: peerId.deviceId,
        hostname: 'peer-guard',
        os: 'linux',
        arch: 'x64',
        version: '0.160.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        caps: ['fs'],
      }),
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: msg => warnLogs.push(msg),
        error: () => undefined,
      },
      pingIntervalMs: 0,
    })
    cleanups.push(() => peerServer.close())
    const { port } = await peerServer.listen(['127.0.0.1'], 0)

    let disconnectedCount = 0
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      pingIntervalMs: 0,
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => { disconnectedCount += 1 },
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())
    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'peer-guard',
          os: 'linux',
          arch: 'x64',
          version: '0.160.0',
          peerPort: port,
          webEnabled: false,
          features: ['mesh.v1', 'bot.v1'],
          caps: ['fs'],
          lastSeenAt: null,
        },
      ],
    })
    expect(await pool.ensureConnected(peerId.deviceId, 3_000)).toBe(true)

    // 1. ~900 KB 含转义 JSON 经单份 content 成功跨节点传输且不断链
    const readRes = (await pool.request(peerId.deviceId, 'bot.rpc', {
      botId: 'bot:starhive',
      action: 'ui.readData',
      payload: { key: 'large.json' },
    })) as { content: string; json?: unknown }
    expect(readRes.json).toBeUndefined()
    expect(readRes.content).toBe(rawLarge)

    // 2. 服务端响应 > MAX_WS_PAYLOAD_BYTES 被拦截为 BAD_REQUEST，不触发 close 1009
    await expect(
      pool.request(peerId.deviceId, 'bot.rpc', {
        botId: 'bot:starhive',
        action: 'ui.readPageBundle',
        payload: { pageId: 'huge' },
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(warnLogs.some(m => m.includes('blocked oversized ws response'))).toBe(true)

    // 3. 客户端请求 > MAX_WS_PAYLOAD_BYTES 发送前本地拦截为 BAD_REQUEST
    await expect(
      pool.request(peerId.deviceId, 'bot.rpc', {
        botId: 'bot:starhive',
        action: 'send',
        payload: { text: 'y'.repeat(MAX_WS_PAYLOAD_BYTES + 64 * 1024) },
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 4. 整条 Peer WS 仍保持 OPEN，后续正常 RPC 立即成功
    expect(disconnectedCount).toBe(0)
    expect(pool.isOnline(peerId.deviceId)).toBe(true)
    const projectsRes = await pool.request(peerId.deviceId, 'projects.list', {})
    expect(projectsRes).toEqual({ projects: [] })
  })

  it('PeerServer guards burst bad frames (5 frames -> 1 warn + 1002), throttles reconnect spam within 60s, and immediately emits new error types', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peer-log-throttle-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('throttle-self')
    const peerId = generateDeviceIdentity('throttle-peer')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    const warns: string[] = []
    const infos: string[] = []
    let sessionSeq = 0
    const fakeRuntime: DeviceRuntime = {
      createSession: () =>
        ({
          sessionId: `sess-thr-${++sessionSeq}`,
          negotiated: ['mesh.v1'],
          dispatch: async () => ({}),
          writeTerminal: () => undefined,
          close: async () => undefined,
        }) as unknown as PeerSession,
    } as unknown as DeviceRuntime

    const peerServer = new PeerServer({
      runtime: fakeRuntime,
      tls: peerTls,
      isRevoked: () => false,
      verifyPeerCert: () => selfId.deviceId,
      getSummary: () => ({
        deviceId: peerId.deviceId,
        hostname: 'peer-throttle',
        os: 'linux',
        arch: 'x64',
        version: '0.197.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        caps: [],
      }),
      logger: {
        debug: () => undefined,
        info: msg => infos.push(msg),
        warn: msg => warns.push(msg),
        error: () => undefined,
      },
      pingIntervalMs: 0,
    })
    cleanups.push(() => peerServer.close())
    const { port } = await peerServer.listen(['127.0.0.1'], 0)

    const connectAndSend = async (frames: readonly string[]): Promise<{ code: number; reason: string }> => {
      const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/peer`, {
        key: selfTls.keyPem,
        cert: selfTls.certPem,
        rejectUnauthorized: false,
      })
      cleanups.push(() => { ws.terminate() })
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve())
        ws.once('error', reject)
      })
      const closed = new Promise<{ code: number; reason: string }>(resolve => {
        ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
      })
      for (const frame of frames) ws.send(frame)
      const res = await closed
      await vi.waitFor(() => expect(peerServer.activeConnectionCount).toBe(0), { timeout: 2_000 })
      return res
    }

    const badRoleFrame = (memberIndex: number): string =>
      JSON.stringify({
        t: 'evt',
        op: 'workspace.sync',
        body: {
          type: 'sync.delta',
          workspaceId: `ws_${'a'.repeat(26)}`,
          delta: {
            ns1: {
              members: Array.from({ length: memberIndex + 1 }, (_, i) => ({
                data: {
                  workspaceId: `ws_${'a'.repeat(26)}`,
                  deviceId: `dev_${i}`,
                  signPubKey: 'pk',
                  boxPubKey: 'bk',
                  role: i === memberIndex ? 'BAD ROLE!' : 'member',
                  label: 'n',
                  approvedAt: '2026-12-29T00:00:00.000Z',
                  approvedBy: 'dev_root',
                  hlc: { pt: 1000, lc: i, nodeId: 'dev_root' },
                },
                signerDeviceId: 'dev_root',
                signature: 'sig',
              })),
            },
          },
        },
      })

    // 1. 单连接连发 5 帧坏包：closingBadFrame 守卫生效，仅记 1 次 warn + 1002 关闭
    expect(await connectAndSend(Array.from({ length: 5 }, () => badRoleFrame(1)))).toEqual({
      code: 1002,
      reason: 'BAD_REQUEST',
    })
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('1002 BAD_REQUEST')
    expect(infos.filter(m => m.startsWith('peer connected:'))).toHaveLength(1)
    expect(infos.filter(m => m.startsWith('peer disconnected:'))).toHaveLength(1)

    // 2. 60s 内重连再发同类坏包（换数组下标 3）：warn 及 connected/disconnected info 均不重复刷屏
    expect(await connectAndSend([badRoleFrame(3)])).toEqual({ code: 1002, reason: 'BAD_REQUEST' })
    expect(await connectAndSend([badRoleFrame(2)])).toEqual({ code: 1002, reason: 'BAD_REQUEST' })
    expect(warns).toHaveLength(1)
    expect(infos.filter(m => m.startsWith('peer connected:'))).toHaveLength(1)
    expect(infos.filter(m => m.startsWith('peer disconnected:'))).toHaveLength(1)

    // 3. 新错误类型（非法 JSON）必须立即透出 warn，不得被旧 key 吞掉
    expect(await connectAndSend(['{not-json'])).toEqual({ code: 1002, reason: 'BAD_REQUEST' })
    expect(warns).toHaveLength(2)
    expect(warns[1]).toContain('1002 BAD_REQUEST')
  })

  it('MtlsPeerPool throttles repeated abnormal code=1002 close warns within 60s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-1002-log-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('pool-1002-self')
    const peerId = generateDeviceIdentity('pool-1002-peer')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })

    let openCount = 0
    const wss = new WebSocketServer({ noServer: true })
    const server = createHttpsServer(
      { key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false },
      (_req, res) => { res.statusCode = 404; res.end() },
    )
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, ws => {
        openCount += 1
        setTimeout(() => ws.close(1002, 'BAD_REQUEST'), 5)
      })
    })
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate()
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    const poolWarns: string[] = []
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      reconnectMinMs: 25,
      reconnectMaxMs: 50,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: msg => poolWarns.push(msg),
        error: () => undefined,
      },
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())
    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        {
          deviceId: peerId.deviceId,
          hostname: 'legacy-1002',
          os: 'linux',
          arch: 'x64',
          version: '0.150.0',
          peerPort: port,
          webEnabled: false,
          features: ['mesh.v1'],
          caps: [],
          lastSeenAt: null,
        },
      ],
    })

    await vi.waitFor(() => expect(openCount).toBeGreaterThanOrEqual(3), { timeout: 2_000 })
    const close1002Warns = poolWarns.filter(m => m.includes('closed abnormally (code=1002'))
    expect(close1002Warns).toHaveLength(1)
  })

  it('gates listRefreshedOnlineSummaries per connection gen, syncs directory version only while unrefreshed, and warns on mismatch or regression', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-gate-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('gate-self')
    const peerAId = generateDeviceIdentity('gate-peer-a')
    const peerBId = generateDeviceIdentity('gate-peer-b')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const peerATls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer-a'), identity: peerAId, persistKey: false })
    const peerBTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer-b'), identity: peerBId, persistKey: false })

    let releasePeerBInfo: (() => void) | null = null
    const peerBGate = new Promise<void>(resolve => { releasePeerBInfo = resolve })
    let peerBLiveVersion = '0.198.5'

    const startMockPeer = async (
      peerIdentity: { deviceId: string },
      tls: { keyPem: string; certPem: string },
      getVersion: () => Promise<string>,
    ): Promise<number> => {
      const server = createHttpsServer(
        { key: tls.keyPem, cert: tls.certPem, requestCert: true, rejectUnauthorized: false },
        async (req, res) => {
          if (req.url === '/peer/info') {
            const version = await getVersion()
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              device: {
                deviceId: peerIdentity.deviceId,
                hostname: peerIdentity.deviceId,
                os: 'linux',
                arch: 'x64',
                version,
                status: 'online',
                lastSeenAt: new Date().toISOString(),
                caps: ['fs'],
              },
            }))
            return
          }
          res.writeHead(404).end()
        },
      )
      const wss = new WebSocketServer({ server, path: '/ws/peer' })
      cleanups.push(async () => {
        for (const c of wss.clients) c.terminate()
        wss.close()
        await new Promise<void>(resolve => server.close(() => resolve()))
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
      return (server.address() as { port: number }).port
    }

    const portA = await startMockPeer(peerAId, peerATls, async () => '0.198.5')
    const portB = await startMockPeer(peerBId, peerBTls, async () => {
      await peerBGate
      return peerBLiveVersion
    })

    const warns: string[] = []
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: entry => ({ host: '127.0.0.1', port: entry.peerPort }),
      logger: { debug: () => undefined, info: () => undefined, warn: msg => warns.push(msg), error: () => undefined },
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())

    const makeDoc = (verA: string, verB: string): PeerDirectoryDocument => ({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        { deviceId: peerAId.deviceId, hostname: 'peer-a', os: 'linux', arch: 'x64', version: verA, peerPort: portA, webEnabled: false, features: ['mesh.v1'], caps: ['fs'], lastSeenAt: null },
        { deviceId: peerBId.deviceId, hostname: 'peer-b', os: 'linux', arch: 'x64', version: verB, peerPort: portB, webEnabled: false, features: ['mesh.v1'], caps: ['fs'], lastSeenAt: null },
      ],
    })

    pool.setActive(true)
    pool.syncDirectory(makeDoc('0.198.5', '0.166.1'))
    expect(await pool.ensureConnected(peerAId.deviceId, 3_000)).toBe(true)
    expect(await pool.ensureConnected(peerBId.deviceId, 3_000)).toBe(true)

    // Peer A 刷新完成、Peer B 仍挂起 /peer/info：listRefreshedOnlineSummaries 必须仅含 Peer A
    await vi.waitFor(() => expect(pool.isInfoRefreshed(peerAId.deviceId)).toBe(true), { timeout: 2_000 })
    expect(pool.isInfoRefreshed(peerBId.deviceId)).toBe(false)
    expect(pool.listRefreshedOnlineSummaries().map(s => s.deviceId)).toEqual([peerAId.deviceId])

    // 未刷新完成的 Peer B 可安全同步目录新版本；已刷新的 Peer A 不被陈旧目录版本覆写
    pool.syncDirectory(makeDoc('0.166.1', '0.198.0'))
    expect(pool.getSummary(peerBId.deviceId)?.version).toBe('0.198.0')
    expect(pool.getSummary(peerAId.deviceId)?.version).toBe('0.198.5')

    // 放行 Peer B /peer/info（实时 0.198.5 vs NS4 0.198.0）：纳入已刷新列表并输出版本偏差告警
    releasePeerBInfo!()
    await vi.waitFor(() => expect(pool.isInfoRefreshed(peerBId.deviceId)).toBe(true), { timeout: 2_000 })
    expect(pool.listRefreshedOnlineSummaries().map(s => s.deviceId).sort()).toEqual(
      [peerAId.deviceId, peerBId.deviceId].sort(),
    )
    expect(warns.some(m => m.includes('differs from NS4 directory version') && m.includes('0.198.5') && m.includes('0.198.0'))).toBe(true)

    // triggerRefreshPeerInfo 拉到意外回退版本（0.198.5 -> 0.197.0）输出回退告警
    peerBLiveVersion = '0.197.0'
    pool.triggerRefreshPeerInfo(peerBId.deviceId)
    await vi.waitFor(() => expect(pool.getSummary(peerBId.deviceId)?.version).toBe('0.197.0'), { timeout: 2_000 })
    expect(warns.some(m => m.includes('regressed (0.198.5 -> 0.197.0)'))).toBe(true)
  })

  it('retries failed /peer/info with bounded backoff (max 3 retries) and stops after exhaustion or success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerpool-retry-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const selfId = generateDeviceIdentity('retry-self')
    const okPeerId = generateDeviceIdentity('retry-ok')
    const failPeerId = generateDeviceIdentity('retry-fail')
    const selfTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'self'), identity: selfId, persistKey: false })
    const okTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'ok'), identity: okPeerId, persistKey: false })
    const failTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'fail'), identity: failPeerId, persistKey: false })

    let okAttempts = 0
    let failAttempts = 0
    const startServer = async (
      tls: { keyPem: string; certPem: string },
      handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
    ): Promise<number> => {
      const server = createHttpsServer(
        { key: tls.keyPem, cert: tls.certPem, requestCert: true, rejectUnauthorized: false },
        handler,
      )
      const wss = new WebSocketServer({ server, path: '/ws/peer' })
      cleanups.push(async () => {
        for (const c of wss.clients) c.terminate()
        wss.close()
        await new Promise<void>(resolve => server.close(() => resolve()))
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
      return (server.address() as { port: number }).port
    }

    const okPort = await startServer(okTls, (req, res) => {
      if (req.url === '/peer/info') {
        okAttempts += 1
        if (okAttempts < 3) {
          res.writeHead(503).end('busy')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          device: {
            deviceId: okPeerId.deviceId,
            hostname: 'retry-ok',
            os: 'linux',
            arch: 'x64',
            version: '0.198.5',
            status: 'online',
            lastSeenAt: new Date().toISOString(),
            caps: ['fs'],
          },
        }))
        return
      }
      res.writeHead(404).end()
    })

    const failPort = await startServer(failTls, (req, res) => {
      if (req.url === '/peer/info') {
        failAttempts += 1
        res.writeHead(500).end('boom')
        return
      }
      res.writeHead(404).end()
    })

    const warns: string[] = []
    const pool = new MtlsPeerPool({
      selfDeviceId: selfId.deviceId,
      getTls: () => selfTls,
      isRevoked: () => false,
      verifyServerCert: () => true,
      resolveEndpoint: entry => ({ host: '127.0.0.1', port: entry.peerPort }),
      peerInfoRetryDelaysMs: [15, 30, 45],
      logger: { debug: () => undefined, info: () => undefined, warn: msg => warns.push(msg), error: () => undefined },
      callbacks: {
        onDeviceChanged: () => undefined,
        onPeerDisconnected: () => undefined,
        onExecOutput: () => undefined,
        onExecExit: () => undefined,
        onFsChanged: () => undefined,
        onChatEvent: () => undefined,
        onTaskSetupProgress: () => undefined,
        onTaskRemoteStatus: () => undefined,
        onEnginesStatus: () => undefined,
        onProjectsChanged: () => undefined,
        onTerminalData: () => undefined,
        onTermClosed: () => undefined,
      },
    })
    cleanups.push(() => pool.close())

    pool.setActive(true)
    pool.syncDirectory({
      version: 1,
      epoch: 1,
      generatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      adminAuth: { scheme: 'scrypt-v1', salt: 's', hash: 'h', rev: 1 },
      revoked: [],
      devices: [
        { deviceId: okPeerId.deviceId, hostname: 'retry-ok', os: 'linux', arch: 'x64', version: '0.166.1', peerPort: okPort, webEnabled: false, features: ['mesh.v1'], caps: [], lastSeenAt: null },
        { deviceId: failPeerId.deviceId, hostname: 'retry-fail', os: 'linux', arch: 'x64', version: '0.166.1', peerPort: failPort, webEnabled: false, features: ['mesh.v1'], caps: [], lastSeenAt: null },
      ],
    })

    await vi.waitFor(() => expect(pool.isInfoRefreshed(okPeerId.deviceId)).toBe(true), { timeout: 2_000 })
    expect(okAttempts).toBe(3)
    expect(pool.getSummary(okPeerId.deviceId)?.version).toBe('0.198.5')

    // 持续失败节点：初始 1 次 + 最多 3 次退避重试 = 共 4 次后停止并输出 retries exhausted 告警
    await vi.waitFor(() => expect(failAttempts).toBe(4), { timeout: 2_000 })
    await new Promise(r => setTimeout(r, 120))
    expect(failAttempts).toBe(4)
    expect(pool.isInfoRefreshed(failPeerId.deviceId)).toBe(false)
    expect(pool.listRefreshedOnlineSummaries().map(s => s.deviceId)).toEqual([okPeerId.deviceId])
    expect(warns.some(m => m.includes(failPeerId.deviceId) && m.includes('retries exhausted'))).toBe(true)
  })
})
