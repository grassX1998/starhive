import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import {
  buildDeviceLoginSigningPayload,
  type DeviceSummary,
} from '@starhive/protocol'
import { DESKTOP_COOKIE_NAME } from '@starhive/web-server'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { silentLogger } from '../log.js'
import { generateDeviceIdentity, signUtf8Ed25519, type DeviceIdentity } from '../workspace/crypto.js'
import { pollPairStatusFromPeer, submitPairRequestToPeer } from '../workspace/pairClient.js'
import {
  PairSessionRegistry,
  computeCertSpkiPin,
  decodePairingToken,
  encodePairingToken,
} from '../workspace/pairing.js'
import {
  WorkspaceRuntime,
  workspaceIdentityPath,
  workspaceSnapshotPath,
} from '../workspace/runtime.js'
import { createDesktopHost } from './desktopHost.js'
import { PeerServer } from './peerServer.js'
import type { DeviceRuntime } from './peerSession.js'

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

function unauthHttpsGet(port: number, path: string): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const req = httpsRequest(
      { host: '127.0.0.1', port, path, method: 'GET', rejectUnauthorized: false },
      res => {
        res.resume()
        resolveStatus(res.statusCode ?? 0)
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function unauthWssStatus(port: number, path: string): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}${path}`, { rejectUnauthorized: false })
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      ws.terminate()
      resolveStatus(res.statusCode ?? 0)
    })
    ws.once('open', () => {
      ws.close()
      resolveStatus(101)
    })
    ws.once('error', err => {
      reject(err)
    })
  })
}

function makeFakeDeviceRuntime(): DeviceRuntime {
  return {
    createSession: ({ peerDeviceId }) =>
      ({
        sessionId: `sess-${peerDeviceId}`,
        peerDeviceId,
        negotiated: ['mesh.v1', 'workspace.v1'],
        hasFeature: () => true,
        dispatch: async (frame: { op: string }) => {
          if (frame.op === 'session.list') return { sessions: [] }
          if (frame.op === 'projects.list') return { projects: [] }
          return {}
        },
        writeTerminal: () => false,
        close: async () => undefined,
      }) as unknown as ReturnType<DeviceRuntime['createSession']>,
  } as DeviceRuntime
}

async function waitUntil(predicate: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

describe('M2 Zero-Hub pairing over :8445 + ClientOnlyDesktopHost e2e', () => {
  const temps: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('pairs a client-only DesktopHost with SPKI pinning, keeps private key off plaintext disk, connects via mTLS, and enforces revocation', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'starhive-m2-root-'))
    const desktopDir = mkdtempSync(join(tmpdir(), 'starhive-m2-desktop-'))
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-m2-web-'))
    temps.push(rootDir, desktopDir, webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>desktop</html>')

    // 1. Initialize Root Zero-Hub node with PeerServer + PairSessionRegistry
    const { runtime: rootWs } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'Root Linux Hub',
      webPassphrase: 'root-admin-password-123',
      deviceId: 'dev-root-linux',
    })
    cleanups.push(() => rootWs.close())

    const tlsMaterial = rootWs.ensureTlsMaterial('127.0.0.1')
    const pairRegistry = new PairSessionRegistry()
    const rootSummary: DeviceSummary = {
      deviceId: rootWs.deviceId,
      hostname: 'root-linux',
      os: 'linux',
      arch: 'x64',
      version: '0.25.0',
      status: 'online',
      lastSeenAt: new Date().toISOString(),
      caps: ['fs', 'git'],
    }

    const peerServer = new PeerServer({
      runtime: makeFakeDeviceRuntime(),
      tls: tlsMaterial,
      isRevoked: id => rootWs.isRevoked(id),
      verifyPeerCert: cert => rootWs.verifyPeerCert(cert)?.deviceId,
      onPeerConnected: peerId => void rootWs.onPeerConnected(peerId).catch(() => undefined),
      onWorkspaceSync: (peerId, msg) =>
        void rootWs.handleSyncMessage(peerId, msg).catch(() => undefined),
      pairingHandler: {
        precheckSubmit: remoteIp => pairRegistry.precheckSubmit(remoteIp),
        submit: (rawBody, remoteIp) =>
          pairRegistry.submit({ workspace: rootWs, rawBody, remoteIp }),
        getStatus: (requestId, pollToken, remoteIp) =>
          pairRegistry.getStatus({
            workspace: rootWs,
            requestId,
            pollToken,
            remoteIp,
            readTrustKeys: async () => [],
          }),
      },
      getSummary: () => rootSummary,
      logger: silentLogger,
    })
    const peerListen = await peerServer.listen(['127.0.0.1'], 0)
    cleanups.push(() => peerServer.close())

    rootWs.attachTransport({
      listOnlinePeers: () => peerServer.listConnectedPeers(),
      send: (peerId, msg) => {
        peerServer.sendWorkspaceSync(peerId, msg)
      },
      disconnectPeer: peerId => {
        peerServer.kickDevice(peerId)
      },
    })
    await rootWs.updateSelfPresence({
      tailnetIp: '127.0.0.1',
      lanIps: ['127.0.0.1'],
      peerPort: peerListen.port,
      hostname: 'root-linux',
      os: 'linux',
      arch: 'x64',
      version: '0.25.0',
      webEnabled: false,
      features: ['mesh.v1', 'workspace.v1'],
      caps: ['fs', 'git'],
    })

    const serverPin = computeCertSpkiPin(tlsMaterial.certPem)

    // 2. Security negative tests: mismatched serverPin must fail before sending HTTP payload
    const badInvite = rootWs.issueInviteCode()
    const badPinToken = decodePairingToken(
      encodePairingToken({
        v: 1,
        workspaceId: rootWs.workspaceId,
        endpoints: [{ host: '127.0.0.1', port: peerListen.port }],
        serverPin: `sha256//${'B'.repeat(43)}=`,
        inviteCode: badInvite.inviteCode,
        expiresAt: badInvite.expiresAt,
      }),
    )
    const dummyId = generateDeviceIdentity('dev-dummy')
    await expect(
      submitPairRequestToPeer({
        token: badPinToken,
        identity: dummyId,
        hostname: 'BadPin',
        os: 'win32',
        arch: 'x64',
        deviceKind: 'client',
      }),
    ).rejects.toMatchObject({ code: 'PIN_MISMATCH' })

    // Wrong inviteCode rejected with 403
    const wrongInviteToken = decodePairingToken(
      encodePairingToken({
        v: 1,
        workspaceId: rootWs.workspaceId,
        endpoints: [{ host: '127.0.0.1', port: peerListen.port }],
        serverPin,
        inviteCode: 'wrong-invite-code-value',
        expiresAt: badInvite.expiresAt,
      }),
    )
    await expect(
      submitPairRequestToPeer({
        token: wrongInviteToken,
        identity: dummyId,
        hostname: 'WrongInvite',
        os: 'win32',
        arch: 'x64',
        deviceKind: 'client',
      }),
    ).rejects.toMatchObject({ status: 403 })

    // 3. Start unpaired Client-Only DesktopHost
    const desktopSecret = 'desktop-ipc-secret-for-m2-e2e-testing'
    let persistedIdentity: DeviceIdentity | null = null
    const desktopHost = await createDesktopHost({
      root: desktopDir,
      webDir,
      version: '0.25.0',
      desktopSecret,
      pairPollIntervalMs: 120,
      hostname: 'My-Windows-Laptop',
      os: 'win32',
      arch: 'x64',
      onPersistIdentity: id => {
        persistedIdentity = id
      },
      logger: silentLogger,
    })
    cleanups.push(() => desktopHost.close())
    expect(desktopHost.getMode()).toBe('unpaired')

    const desktopHeaders = {
      cookie: `${DESKTOP_COOKIE_NAME}=${desktopSecret}`,
      origin: desktopHost.origin,
      'content-type': 'application/json',
    }

    // 4. Issue valid pairingToken on Root & initiate pairing via /api/desktop/pair/start
    const issued = rootWs.issueInviteCode()
    const pairingToken = encodePairingToken({
      v: 1,
      workspaceId: rootWs.workspaceId,
      endpoints: [{ host: '127.0.0.1', port: peerListen.port }],
      serverPin,
      inviteCode: issued.inviteCode,
      expiresAt: issued.expiresAt,
    })

    const startRes = await fetch(`${desktopHost.origin}/api/desktop/pair/start`, {
      method: 'POST',
      headers: desktopHeaders,
      body: JSON.stringify({ pairingToken, label: 'My-Windows-Laptop' }),
    })
    expect(startRes.status).toBe(200)
    const startBody = (await startRes.json()) as {
      mode: string
      pairing: { phase: string; requestId: string; sasCode: string }
    }
    expect(startBody.mode).toBe('unpaired')
    expect(startBody.pairing.phase).toBe('pending')
    expect(startBody.pairing.sasCode).toMatch(/^\d{6}$/)

    // Verify invalid pollToken is rejected on PeerServer directly
    await expect(
      pollPairStatusFromPeer({
        token: decodePairingToken(pairingToken),
        requestId: startBody.pairing.requestId,
        pollToken: 'wrong-poll-token',
      }),
    ).rejects.toMatchObject({ status: 401 })

    // 5. Root inspects NS3 pending queue and approves with matching SAS code
    const pending = rootWs.listPendingJoinRequests()
    expect(pending.length).toBe(1)
    expect(pending[0]!.data.sasCode).toBe(startBody.pairing.sasCode)
    expect(pending[0]!.data.deviceKind).toBe('client')

    await rootWs.approveDevice({
      deviceId: pending[0]!.data.deviceId,
      signPubKey: pending[0]!.data.signPubKey,
      boxPubKey: pending[0]!.data.boxPubKey,
      role: 'untrusted',
      deviceKind: 'client',
      label: pending[0]!.data.hostname,
    })

    // 6. DesktopHost automatically completes pairing, persists identity via vault callback (no plaintext identity.json OR device.key!), and connects via mTLS
    await waitUntil(() => desktopHost.getMode() === 'paired', 6_000)
    expect(persistedIdentity).not.toBeNull()
    expect(existsSync(workspaceIdentityPath(desktopDir))).toBe(false)

    // Full-tree zero-plaintext-private-key assertion across desktopDir
    const desktopFiles = walkFiles(desktopDir)
    for (const filePath of desktopFiles) {
      expect(filePath.endsWith('.key')).toBe(false)
      const content = readFileSync(filePath, 'utf8')
      expect(content).not.toContain('PRIVATE KEY')
      expect(content).not.toContain('privKey')
      expect(content).not.toContain(persistedIdentity!.sign.privKey)
      expect(content).not.toContain(persistedIdentity!.box.privKey)
    }

    // Reusing the same inviteCode a second time must be rejected (one-time consume)
    await expect(
      submitPairRequestToPeer({
        token: decodePairingToken(pairingToken),
        identity: generateDeviceIdentity(),
        hostname: 'replay-attacker',
        os: 'linux',
        arch: 'x64',
        deviceKind: 'client',
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Unauthenticated PeerServer endpoints (/peer/info & /ws/peer) must still enforce mTLS -> 403
    expect(await unauthHttpsGet(peerListen.port, '/peer/info')).toBe(403)
    expect(await unauthWssStatus(peerListen.port, '/ws/peer')).toBe(403)

    // DesktopHost must NOT allow password login to bypass memory-only desktopSecret
    const pwLoginRes = await fetch(`${desktopHost.origin}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: desktopHost.origin },
      body: JSON.stringify({ token: 'root-admin-password-123' }),
    })
    expect(pwLoginRes.status).toBe(401)

    // Verify client member is hidden from Root's dialable PeerDirectory but visible in listMembers()
    expect(
      rootWs.toPeerDirectoryDocument().devices.some(d => d.deviceId === persistedIdentity!.deviceId),
    ).toBe(false)
    expect(
      rootWs.listMembers().find(m => m.deviceId === persistedIdentity!.deviceId)?.deviceKind,
    ).toBe('client')

    // Wait for DesktopHost's MtlsPeerPool to connect to Root PeerServer
    await waitUntil(() => peerServer.listConnectedPeers().includes(persistedIdentity!.deviceId), 6_000)

    // DesktopHost sees Root device online via /api/devices
    const devListRes = await fetch(`${desktopHost.origin}/api/devices`, {
      headers: { cookie: desktopHeaders.cookie },
    })
    expect(devListRes.status).toBe(200)
    const devList = (await devListRes.json()) as { devices: DeviceSummary[] }
    expect(devList.devices.some(d => d.deviceId === rootWs.deviceId && d.status === 'online')).toBe(
      true,
    )

    // Untrusted desktop client cannot rename devices (403); Root rename syncs via NS2 to DesktopHost
    const untrustedRenameRes = await fetch(
      `${desktopHost.origin}/api/devices/${encodeURIComponent(rootWs.deviceId)}`,
      {
        method: 'PATCH',
        headers: desktopHeaders,
        body: JSON.stringify({ name: '非法改名' }),
      },
    )
    expect(untrustedRenameRes.status).toBe(403)

    await rootWs.setDeviceCustomName(rootWs.deviceId, '主控节点 Alpha')
    await waitUntil(
      () => desktopHost.getWorkspaceRuntime()?.getDeviceCustomName(rootWs.deviceId) === '主控节点 Alpha',
      5_000,
    )
    const renamedListRes = await fetch(`${desktopHost.origin}/api/devices`, {
      headers: { cookie: desktopHeaders.cookie },
    })
    expect(renamedListRes.status).toBe(200)
    const renamedList = (await renamedListRes.json()) as { devices: DeviceSummary[] }
    expect(
      renamedList.devices.some(d => d.deviceId === rootWs.deviceId && d.hostname === '主控节点 Alpha'),
    ).toBe(true)

    // 7. Verify Ed25519 device login signature verification helper on Root
    const nonce = 'test-login-nonce-xyz'
    const sigPayload = buildDeviceLoginSigningPayload({
      workspaceId: rootWs.workspaceId,
      deviceId: persistedIdentity!.deviceId,
      nonce,
    })
    const sig = signUtf8Ed25519(sigPayload, persistedIdentity!.sign.privKey)
    expect(
      rootWs.verifyDeviceLoginSignature({
        workspaceId: rootWs.workspaceId,
        deviceId: persistedIdentity!.deviceId,
        nonce,
        signature: sig,
      }),
    ).toBe(true)

    // 8. Revoking the desktop client immediately disconnects mTLS, flips DesktopHost back to unpaired, deletes snapshot, and invalidates device login
    await rootWs.revokeDevice(persistedIdentity!.deviceId, 'lost laptop')
    await waitUntil(
      () => !peerServer.listConnectedPeers().includes(persistedIdentity!.deviceId),
      4_000,
    )
    await waitUntil(() => desktopHost.getMode() === 'unpaired', 4_000)
    expect(existsSync(workspaceSnapshotPath(desktopDir))).toBe(false)
    expect(
      rootWs.verifyDeviceLoginSignature({
        workspaceId: rootWs.workspaceId,
        deviceId: persistedIdentity!.deviceId,
        nonce,
        signature: sig,
      }),
    ).toBe(false)
  })

  it('separates submit rate-limit (429) from valid pollToken status polling (>12 polls) and consumes pollToken once', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'starhive-m2-rl-'))
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }))
    const { runtime: rootWs } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'RateLimit Hub',
      webPassphrase: 'root-admin-password-123',
      deviceId: 'dev-root-rl',
    })
    cleanups.push(() => rootWs.close())
    const tlsMaterial = rootWs.ensureTlsMaterial('127.0.0.1')
    const pairRegistry = new PairSessionRegistry()
    const peerServer = new PeerServer({
      runtime: makeFakeDeviceRuntime(),
      tls: tlsMaterial,
      isRevoked: id => rootWs.isRevoked(id),
      verifyPeerCert: cert => rootWs.verifyPeerCert(cert)?.deviceId,
      pairingHandler: {
        precheckSubmit: remoteIp => pairRegistry.precheckSubmit(remoteIp),
        submit: (rawBody, remoteIp) =>
          pairRegistry.submit({ workspace: rootWs, rawBody, remoteIp }),
        getStatus: (requestId, pollToken, remoteIp) =>
          pairRegistry.getStatus({
            workspace: rootWs,
            requestId,
            pollToken,
            remoteIp,
            readTrustKeys: async () => [],
          }),
      },
      getSummary: () => ({
        deviceId: rootWs.deviceId,
        hostname: 'root-rl',
        os: 'linux',
        arch: 'x64',
        version: '0.25.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        caps: ['fs'],
      }),
      logger: silentLogger,
    })
    const listen = await peerServer.listen(['127.0.0.1'], 0)
    cleanups.push(() => peerServer.close())

    const invite = rootWs.issueInviteCode(10 * 60_000)
    const token = decodePairingToken(
      encodePairingToken({
        v: 1,
        workspaceId: rootWs.workspaceId,
        endpoints: [{ host: '127.0.0.1', port: listen.port }],
        serverPin: computeCertSpkiPin(tlsMaterial.certPem),
        inviteCode: invite.inviteCode,
        expiresAt: invite.expiresAt,
      }),
    )
    const clientIdentity = generateDeviceIdentity()
    const submitRes = await submitPairRequestToPeer({
      token,
      identity: clientIdentity,
      hostname: 'long-wait-client',
      os: 'darwin',
      arch: 'arm64',
      deviceKind: 'client',
    })

    // Poll 15 times with valid pollToken — must NOT hit 429
    for (let i = 0; i < 15; i += 1) {
      const st = await pollPairStatusFromPeer({
        token,
        requestId: submitRes.requestId,
        pollToken: submitRes.pollToken,
      })
      expect(st.status).toBe('pending')
    }

    // Approve and verify pollToken succeeds once then returns 404 on replay
    const pending = rootWs.listPendingJoinRequests()
    await rootWs.approveDevice({
      deviceId: pending[0]!.data.deviceId,
      signPubKey: pending[0]!.data.signPubKey,
      boxPubKey: pending[0]!.data.boxPubKey,
      role: 'untrusted',
      deviceKind: 'client',
      label: 'long-wait-client',
    })
    const approved = await pollPairStatusFromPeer({
      token,
      requestId: submitRes.requestId,
      pollToken: submitRes.pollToken,
    })
    expect(approved.status).toBe('approved')
    await expect(
      pollPairStatusFromPeer({
        token,
        requestId: submitRes.requestId,
        pollToken: submitRes.pollToken,
      }),
    ).rejects.toMatchObject({ status: 404 })

    // Flood invalid invite submissions -> must hit 429
    const badToken = { ...token, inviteCode: 'bad-invite-flood' }
    let hit429 = false
    for (let i = 0; i < 12; i += 1) {
      try {
        await submitPairRequestToPeer({
          token: badToken,
          identity: generateDeviceIdentity(),
          hostname: `flood-${i}`,
          os: 'linux',
          arch: 'x64',
        })
      } catch (err) {
        if ((err as { status?: number }).status === 429) {
          hit429 = true
          break
        }
      }
    }
    expect(hit429).toBe(true)
  })

  it('desktopHostEntry.ts runtime import closure contains zero node-pty / tmux / terminal / peerSession modules', () => {
    const entryFile = resolve(process.cwd(), 'packages/broker/src/desktopHostEntry.ts')
    const visited = new Set<string>()
    const queue = [entryFile]
    const runtimeImportRe =
      /(?:^|[\r\n;])\s*import\s+(?!type\s+)(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|(?:^|[\r\n;])\s*export\s+(?!type\s+)[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g
    const externalSpecifiers = new Set<string>()

    while (queue.length > 0) {
      const current = queue.pop()!
      if (visited.has(current)) continue
      visited.add(current)
      const raw = readFileSync(current, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1')
      runtimeImportRe.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = runtimeImportRe.exec(raw)) !== null) {
        const spec = match[1] ?? match[2]
        if (!spec) continue
        if (!spec.startsWith('.')) {
          externalSpecifiers.add(spec)
          continue
        }
        const resolvedBase = resolve(dirname(current), spec)
        const candidates = [
          resolvedBase,
          resolvedBase.replace(/\.js$/, '.ts'),
          `${resolvedBase}.ts`,
          join(resolvedBase, 'index.ts'),
        ]
        const hit = candidates.find(c => existsSync(c))
        if (hit !== undefined && !visited.has(hit)) queue.push(hit)
      }
    }

    expect(externalSpecifiers.has('node-pty')).toBe(false)
    for (const file of visited) {
      const normalized = file.replace(/\\/g, '/')
      expect(normalized).not.toMatch(/\/tmux\.ts$/)
      expect(normalized).not.toMatch(/\/terminal\.ts$/)
      expect(normalized).not.toMatch(/\/peerSession\.ts$/)
      expect(normalized).not.toMatch(/\/browserShim\.ts$/)
    }
  })
})
