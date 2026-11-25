import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BrokerClient,
  enrollDevice,
  sendControlCommand,
  type DeviceTlsMaterial,
} from '@starhive/broker'
import { FEATURE_HEADER, formatFeatureHeader } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createGateway, type GatewayInstance } from './index.js'

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} }

async function peerRpc(
  ws: WebSocket,
  id: string,
  op: string,
  body: unknown,
): Promise<{ ok: boolean; body?: unknown; error?: { code: string; message: string } }> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: Buffer | string): void => {
      const parsed = JSON.parse(raw.toString()) as {
        t: string
        id?: string
        ok?: boolean
        body?: unknown
        error?: { code: string; message: string }
      }
      if (parsed.t === 'res' && parsed.id === id) {
        ws.off('message', onMessage)
        resolve({
          ok: parsed.ok === true,
          ...(parsed.body !== undefined ? { body: parsed.body } : {}),
          ...(parsed.error !== undefined ? { error: parsed.error } : {}),
        })
      }
    }
    ws.on('message', onMessage)
    ws.once('error', reject)
    ws.send(JSON.stringify({ t: 'req', id, op, body }))
  })
}

async function openMtlsPeerWs(port: number, tls: DeviceTlsMaterial): Promise<WebSocket> {
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/peer`, {
    ca: tls.caPem,
    cert: tls.certPem,
    key: tls.keyPem,
    rejectUnauthorized: true,
    headers: {
      [FEATURE_HEADER]: formatFeatureHeader(['mesh.v1', 'chat.v2', 'chat.v3']),
    },
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return ws
}

describe('Phase 1 e2e: multi-session mTLS PeerServer, isolation, and instant revocation', () => {
  const dirs: string[] = []
  const gateways: GatewayInstance[] = []
  const brokers: BrokerClient[] = []
  const sockets: WebSocket[] = []

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      try {
        ws.terminate()
      } catch {
        // ignore
      }
    }
    for (const b of brokers.splice(0)) await b.stop()
    for (const gw of gateways.splice(0)) await gw.close()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function makeDir(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(d)
    return d
  }

  async function issueJoinToken(gwUrl: string, cookie: string): Promise<string> {
    const res = await fetch(`${gwUrl}/api/join-tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: new URL(gwUrl).origin },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { token: string }
    return data.token
  }

  it('isolates concurrent PeerSessions over mTLS and kicks revoked peers immediately', async () => {
    const gwRoot = makeDir('sh-gw-')
    const devARoot = makeDir('sh-deva-')
    const devBRoot = makeDir('sh-devb-')
    const devCRoot = makeDir('sh-devc-')
    const adminToken = 'phase1-admin-token-9876543210'

    const gw = await createGateway({
      root: gwRoot,
      port: 0,
      adminToken,
      logger: silentLogger,
    })
    gateways.push(gw)

    const loginRes = await fetch(`${gw.url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(gw.url).origin },
      body: JSON.stringify({ token: adminToken }),
    })
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''

    // Enroll 3 devices: Target (B) and two callers (A, C)
    const credA = await enrollDevice({
      gatewayUrl: gw.url,
      token: await issueJoinToken(gw.url, cookie),
      root: devARoot,
      hostname: 'ivo-wsl',
    })
    const credB = await enrollDevice({
      gatewayUrl: gw.url,
      token: await issueJoinToken(gw.url, cookie),
      root: devBRoot,
      hostname: 'glu-research',
    })
    const credC = await enrollDevice({
      gatewayUrl: gw.url,
      token: await issueJoinToken(gw.url, cookie),
      root: devCRoot,
      hostname: 'macbook',
    })

    // Start Broker B with PeerServer (:0) and control socket enabled
    const brokerB = new BrokerClient({
      credentials: credB,
      gatewayUrl: gw.url,
      root: devBRoot,
      tmuxSocket: `sh-p1-b-${process.pid}`,
      version: '0.1.0',
      hostname: 'glu-research',
      toolsDetector: async () => ({ codex: false, claude: false, opencode: false, agy: false }),
      tailnetDetector: async () => ({ ip: '127.0.0.1', name: 'glu-research' }),
      logger: silentLogger,
      mesh: {
        peerEnabled: true,
        peerPort: 0,
        peerHosts: ['127.0.0.1'],
        controlSocket: true,
        directoryPollMs: 0,
        certCheckMs: 0,
      },
    })
    brokers.push(brokerB)
    brokerB.start()
    const peerPortB = await brokerB.startPeerServer()
    expect(peerPortB).toBeGreaterThan(0)

    // Bootstrap certs for A and C via BrokerClient's certManager
    const brokerA = new BrokerClient({
      credentials: credA,
      gatewayUrl: gw.url,
      root: devARoot,
      tmuxSocket: `sh-p1-a-${process.pid}`,
      version: '0.1.0',
      hostname: 'ivo-wsl',
      toolsDetector: async () => ({ codex: false, claude: false, opencode: false, agy: false }),
      tailnetDetector: async () => null,
      logger: silentLogger,
      mesh: { directoryPollMs: 0, certCheckMs: 0 },
    })
    const brokerC = new BrokerClient({
      credentials: credC,
      gatewayUrl: gw.url,
      root: devCRoot,
      tmuxSocket: `sh-p1-c-${process.pid}`,
      version: '0.1.0',
      hostname: 'macbook',
      toolsDetector: async () => ({ codex: false, claude: false, opencode: false, agy: false }),
      tailnetDetector: async () => null,
      logger: silentLogger,
      mesh: { directoryPollMs: 0, certCheckMs: 0 },
    })
    brokers.push(brokerA, brokerC)
    const tlsA = await brokerA.meshCertManager!.ensureCert()
    const tlsC = await brokerC.meshCertManager!.ensureCert()
    expect(tlsA).not.toBeNull()
    expect(tlsC).not.toBeNull()

    // Connect BOTH Peer A and Peer C directly to Broker B over mTLS
    const wsA = await openMtlsPeerWs(peerPortB, tlsA!)
    const wsC = await openMtlsPeerWs(peerPortB, tlsC!)
    sockets.push(wsA, wsC)

    // Test mesh.v1 local projects over direct mTLS Peer connection (Authority not involved!)
    const addProj = await peerRpc(wsA, 'p1', 'projects.add', { path: devBRoot })
    expect(addProj.ok).toBe(true)
    const listProj = await peerRpc(wsC, 'p2', 'projects.list', {})
    expect(listProj.ok).toBe(true)
    expect((listProj.body as { projects: { path: string }[] }).projects.map(p => p.path)).toContain(
      devBRoot,
    )

    // Start independent long-running execs on both sessions
    const execA = await peerRpc(wsA, 'e1', 'exec.start', {
      execId: 'exec-from-a',
      cmd: 'sleep 20',
    })
    const execC = await peerRpc(wsC, 'e2', 'exec.start', {
      execId: 'exec-from-c',
      cmd: 'sleep 20',
    })
    expect(execA.ok).toBe(true)
    expect(execC.ok).toBe(true)
    expect(brokerB.deviceRuntime.totalActiveExecs()).toBe(2)

    // Disconnect Peer A -> ONLY Peer A's exec is killed; Peer C's exec stays running!
    wsA.close()
    await new Promise<void>(resolve => setTimeout(resolve, 250))
    expect(brokerB.deviceRuntime.totalActiveExecs()).toBe(1)

    // Peer C can still run RPCs cleanly
    const statRes = await peerRpc(wsC, 's1', 'fs.stat', { path: devBRoot })
    expect(statRes.ok).toBe(true)

    // Check control socket reports live peer status
    const ctrlStatus = await sendControlCommand<{ peerPort: number; activePeers: number }>(
      devBRoot,
      'peer.status',
    )
    expect(ctrlStatus.peerPort).toBe(peerPortB)
    expect(ctrlStatus.activePeers).toBe(1)

    // Revoke Peer C on Authority -> Broker B immediately kicks Peer C's live socket & rejects reconnect!
    const wsCClosed = new Promise<number>(resolve => {
      wsC.once('close', code => resolve(code))
    })
    const delRes = await fetch(`${gw.url}/api/devices/${credC.deviceId}`, {
      method: 'DELETE',
      headers: { cookie, origin: new URL(gw.url).origin },
    })
    expect(delRes.status).toBe(200)

    // Sync directory on B (or pushed via directory.sync over WS) -> kicks C immediately
    await brokerB.meshCertManager!.syncDirectory()
    const closeCode = await wsCClosed
    expect([1006, 4002]).toContain(closeCode)

    // Peer C reconnect attempt must be rejected with 403
    await expect(openMtlsPeerWs(peerPortB, tlsC!)).rejects.toThrow(/403/)
  })
})
