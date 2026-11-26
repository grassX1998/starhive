import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BrokerClient,
  enrollDevice,
  sendControlCommand,
} from '@starhive/broker'
import { BROKER_FEATURES, FEATURE_HEADER, formatFeatureHeader } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createGateway, type GatewayInstance } from './index.js'

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} }

function localHttpsRequest(input: {
  port: number
  caPem: string
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  path: string
  cookie?: string
  body?: unknown
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const origin = `https://127.0.0.1:${input.port}`
  const payload = input.body === undefined ? undefined : JSON.stringify(input.body)
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: '127.0.0.1',
        port: input.port,
        path: input.path,
        method: input.method,
        ca: input.caPem,
        rejectUnauthorized: true,
        headers: {
          origin,
          [FEATURE_HEADER]: formatFeatureHeader(BROKER_FEATURES),
          ...(input.cookie !== undefined ? { cookie: input.cookie } : {}),
          ...(payload !== undefined
            ? {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(payload)),
              }
            : {}),
        },
        timeout: 10_000,
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('timeout')))
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function uiRpc(
  ws: WebSocket,
  id: string,
  op: string,
  body: unknown,
): Promise<{ ok: boolean; body?: unknown; error?: { code: string; message: string } }> {
  return new Promise((resolve, reject) => {
    const onMsg = (raw: Buffer | string): void => {
      const parsed = JSON.parse(raw.toString()) as {
        t: string
        id?: string
        ok?: boolean
        body?: unknown
        error?: { code: string; message: string }
      }
      if (parsed.t === 'res' && parsed.id === id) {
        ws.off('message', onMsg)
        resolve({
          ok: parsed.ok === true,
          ...(parsed.body !== undefined ? { body: parsed.body } : {}),
          ...(parsed.error !== undefined ? { error: parsed.error } : {}),
        })
      }
    }
    ws.on('message', onMsg)
    ws.once('error', reject)
    ws.send(JSON.stringify({ t: 'req', id, op, body }))
  })
}

describe('Phase 2 e2e: Local Web BFF, 0-hop local + mTLS P2P direct, offline resilience & hot toggle', () => {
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
    return ((await res.json()) as { token: string }).token
  }

  it('serves local Web on Node A, connects directly to Node B, survives Authority shutdown, and hot-toggles Web on Node B', async () => {
    const gwRoot = makeDir('sh-p2-gw-')
    const rootA = makeDir('sh-p2-a-')
    const rootB = makeDir('sh-p2-b-')
    writeFileSync(join(rootA, 'marker-a.txt'), 'hello from ivo-wsl')
    writeFileSync(join(rootB, 'marker-b.txt'), 'hello from glu-research')
    const adminToken = 'phase2-domain-admin-password-0001'

    // 1. Start Authority (glu-server)
    const gw = await createGateway({
      root: gwRoot,
      port: 0,
      adminToken,
      logger: silentLogger,
    })
    gateways.push(gw)

    const gwLogin = await fetch(`${gw.url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(gw.url).origin },
      body: JSON.stringify({ token: adminToken }),
    })
    const gwCookie = gwLogin.headers.get('set-cookie')?.split(';')[0] ?? ''

    // 2. Enroll Node A (ivo-wsl) & Node B (glu-research)
    const credA = await enrollDevice({
      gatewayUrl: gw.url,
      token: await issueJoinToken(gw.url, gwCookie),
      root: rootA,
      hostname: 'ivo-wsl',
    })
    const credB = await enrollDevice({
      gatewayUrl: gw.url,
      token: await issueJoinToken(gw.url, gwCookie),
      root: rootB,
      hostname: 'glu-research',
    })

    // 3. Start Node B (PeerServer ON, Local Web OFF initially)
    const nodeB = new BrokerClient({
      credentials: credB,
      gatewayUrl: gw.url,
      root: rootB,
      home: rootB,
      tmuxSocket: `sh-p2-b-${process.pid}`,
      version: '0.1.0',
      hostname: 'glu-research',
      toolsDetector: async () => ({ codex: false, claude: false, opencode: false, agy: false }),
      tailnetDetector: async () => ({ ip: '127.0.0.1', name: 'glu-research' }),
      logger: silentLogger,
      mesh: {
        peerEnabled: true,
        peerPort: 0,
        peerHosts: ['127.0.0.1'],
        webSupported: true,
        webEnabled: false,
        webPort: 0,
        controlSocket: true,
        directoryPollMs: 0,
        certCheckMs: 0,
      },
    })
    brokers.push(nodeB)
    nodeB.start()
    const peerPortB = await nodeB.startPeerServer()
    expect(peerPortB).toBeGreaterThan(0)
    expect(nodeB.localWeb?.isRunning).toBe(false)

    // Update Authority with Node B's dynamically assigned peer port
    await nodeB.meshCertManager!.ensureCert({
      tailnetIp: '127.0.0.1',
      tailnetName: 'glu-research',
      peerPort: peerPortB,
      webEnabled: false,
    })

    // 4. Start Node A (ivo-wsl: PeerServer ON, Local Web ON :0)
    const nodeA = new BrokerClient({
      credentials: credA,
      gatewayUrl: gw.url,
      root: rootA,
      home: rootA,
      tmuxSocket: `sh-p2-a-${process.pid}`,
      version: '0.1.0',
      hostname: 'ivo-wsl',
      toolsDetector: async () => ({ codex: false, claude: false, opencode: false, agy: false }),
      tailnetDetector: async () => ({ ip: '127.0.0.1', name: 'ivo-wsl' }),
      logger: silentLogger,
      mesh: {
        peerEnabled: true,
        peerPort: 0,
        peerHosts: ['127.0.0.1'],
        webSupported: true,
        webEnabled: true,
        webBind: 'loopback',
        webPort: 0,
        resolvePeerEndpoint: entry =>
          entry.deviceId === credB.deviceId ? { host: '127.0.0.1', port: peerPortB } : null,
        controlSocket: true,
        directoryPollMs: 0,
        certCheckMs: 0,
      },
    })
    brokers.push(nodeA)
    nodeA.start()
    await nodeA.startPeerServer()
    await nodeA.meshCertManager!.syncDirectory()

    const webPortA = nodeA.localWeb!.activePort
    expect(webPortA).toBeGreaterThan(0)
    const caPem = nodeA.meshCertManager!.tlsMaterial!.caPem

    // Ensure Node A has established direct mTLS Peer link to Node B
    const connectedB = await nodeA.localWeb!.peerPool.ensureConnected(credB.deviceId, 5_000)
    expect(connectedB).toBe(true)

    // 5. Test `starhive web open` 60s single-use ticket login & replay rejection
    const openInfo = await sendControlCommand<{ url: string; expiresAt: string }>(rootA, 'web.open')
    const ticket = new URL(openInfo.url).hash.replace('#login_ticket=', '')
    expect(ticket.length).toBeGreaterThan(10)

    const ticketLogin = await localHttpsRequest({
      port: webPortA,
      caPem,
      method: 'POST',
      path: '/api/login/ticket',
      body: { ticket },
    })
    expect(ticketLogin.status).toBe(200)
    // Replay must fail!
    const ticketReplay = await localHttpsRequest({
      port: webPortA,
      caPem,
      method: 'POST',
      path: '/api/login/ticket',
      body: { ticket },
    })
    expect(ticketReplay.status).toBe(401)

    // 6. Test domain admin password login (scrypt-v1) on Node A
    const passLogin = await localHttpsRequest({
      port: webPortA,
      caPem,
      method: 'POST',
      path: '/api/login',
      body: { token: adminToken },
    })
    expect(passLogin.status).toBe(200)
    const rawSetCookie = passLogin.headers['set-cookie']
    const cookieA = (Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie)?.split(';')[0] ?? ''
    expect(cookieA).toContain('starhive_session=')

    // 7. Verify GET /api/devices shows Node A as 'local' and Node B as 'direct'
    const devicesRes = await localHttpsRequest({
      port: webPortA,
      caPem,
      method: 'GET',
      path: '/api/devices',
      cookie: cookieA,
    })
    expect(devicesRes.status).toBe(200)
    const { devices } = JSON.parse(devicesRes.body) as {
      devices: Array<{ deviceId: string; status: string; linkMode?: string }>
    }
    expect(devices.find(d => d.deviceId === credA.deviceId)).toMatchObject({
      status: 'online',
      linkMode: 'local',
    })
    expect(devices.find(d => d.deviceId === credB.deviceId)).toMatchObject({
      status: 'online',
      linkMode: 'direct',
    })

    // 8. Connect browser /ws/ui to Node A and run fs.list on BOTH Node A (0-hop) & Node B (direct mTLS)
    const uiWs = new WebSocket(
      `wss://127.0.0.1:${webPortA}/ws/ui?features=${encodeURIComponent(formatFeatureHeader(BROKER_FEATURES))}`,
      {
        ca: caPem,
        rejectUnauthorized: true,
        headers: { cookie: cookieA, origin: `https://127.0.0.1:${webPortA}` },
      },
    )
    sockets.push(uiWs)
    await new Promise<void>((resolve, reject) => {
      uiWs.once('open', () => resolve())
      uiWs.once('error', reject)
    })

    const fsA = await uiRpc(uiWs, 'fa1', 'fs.list', { deviceId: credA.deviceId, path: rootA })
    expect(fsA.ok).toBe(true)
    expect((fsA.body as { entries: { name: string }[] }).entries.map(e => e.name)).toContain('marker-a.txt')

    const fsB = await uiRpc(uiWs, 'fb1', 'fs.list', { deviceId: credB.deviceId, path: rootB })
    expect(fsB.ok).toBe(true)
    expect((fsB.body as { entries: { name: string }[] }).entries.map(e => e.name)).toContain('marker-b.txt')

    // 9. KILL Authority completely! Verify full offline resilience on Node A + Node B!
    await gw.close()
    gateways.pop()

    // Password login STILL works offline via cached scrypt verifier!
    const offlineLogin = await localHttpsRequest({
      port: webPortA,
      caPem,
      method: 'POST',
      path: '/api/login',
      body: { token: adminToken },
    })
    expect(offlineLogin.status).toBe(200)

    // Federated projects & direct fs.list STILL work with Authority DEAD!
    const addProjB = await localHttpsRequest({
      port: webPortA,
      caPem,
      method: 'POST',
      path: '/api/projects',
      cookie: cookieA,
      body: { deviceId: credB.deviceId, path: rootB },
    })
    expect(addProjB.status).toBe(200)

    const listProj = await localHttpsRequest({
      port: webPortA,
      caPem,
      method: 'GET',
      path: '/api/projects',
      cookie: cookieA,
    })
    expect(listProj.status).toBe(200)
    expect(
      (JSON.parse(listProj.body) as { projects: { deviceId: string; path: string }[] }).projects,
    ).toContainEqual(expect.objectContaining({ deviceId: credB.deviceId, path: rootB }))

    const fsBOffline = await uiRpc(uiWs, 'fb2', 'fs.list', { deviceId: credB.deviceId, path: rootB })
    expect(fsBOffline.ok).toBe(true)

    // Global Authority write gracefully returns 503 SERVICE_UNAVAILABLE
    const joinWhenOffline = await localHttpsRequest({
      port: webPortA,
      caPem,
      method: 'POST',
      path: '/api/join-tokens',
      cookie: cookieA,
      body: {},
    })
    expect(joinWhenOffline.status).toBe(503)

    // 10. Hot-toggle Node B's local Web ON remotely via Node A's Web, then OFF via CLI control socket!
    const enableB = await localHttpsRequest({
      port: webPortA,
      caPem,
      method: 'PUT',
      path: `/api/devices/${credB.deviceId}/web-config`,
      cookie: cookieA,
      body: { enabled: true, bind: 'loopback' },
    })
    expect(enableB.status).toBe(200)
    const cfgB = JSON.parse(enableB.body) as { config: { enabled: boolean }; urls: string[] }
    expect(cfgB.config.enabled).toBe(true)
    expect(cfgB.urls.length).toBeGreaterThan(0)
    expect(nodeB.localWeb!.isRunning).toBe(true)

    // Node B's newly enabled local Web responds directly!
    const caResB = await localHttpsRequest({
      port: nodeB.localWeb!.activePort,
      caPem,
      method: 'GET',
      path: '/ca.crt',
    })
    expect(caResB.status).toBe(200)
    expect(caResB.body).toContain('BEGIN CERTIFICATE')

    // Hot-disable Node B's local Web via CLI control socket -> PeerServer link stays alive!
    await sendControlCommand(rootB, 'web.disable')
    expect(nodeB.localWeb!.isRunning).toBe(false)
    const fsBAfterDisable = await uiRpc(uiWs, 'fb3', 'fs.list', { deviceId: credB.deviceId, path: rootB })
    expect(fsBAfterDisable.ok).toBe(true)
  }, 30_000)
})
