import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'

import { DESKTOP_COOKIE_NAME, LocalWebAuth } from '../auth/localAuth.js'
import { createMeshWebServer } from '../server.js'
import type {
  DesktopPairingController,
  PeerRouter,
  WebLogger,
  ZeroHubWebController,
} from '../types.js'
import { MeshUiHub } from '../ui/hub.js'

const silentLogger: WebLogger = {
  info() {},
  warn() {},
  error() {},
}

function makeRouter(): PeerRouter {
  return {
    selfDeviceId: 'dev-root',
    isOnline: () => true,
    hasCap: () => true,
    hasFeature: () => true,
    hasEnginesV2: () => true,
    currentGen: () => 1,
    getSummary: () => undefined,
    listSummaries: () => [],
    getLinkMode: () => 'local',
    request: vi.fn(async () => ({ enabled: true, bind: 'loopback', port: 8443 }) as never),
    startExec: vi.fn(async () => undefined),
    hasActiveExec: () => false,
    sendTerminalFrame: () => true,
    listProjects: async () => [],
    addProject: async (deviceId, path) => ({ deviceId, path, addedAt: new Date().toISOString() }),
    deleteProject: async () => undefined,
  }
}

function openWs(url: string, headers: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

function waitWsClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise(resolve => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1006, reason: '' })
      return
    }
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
  })
}

describe('MeshWebServer desktop IPC auth, device challenge login, RBAC & WS revocation', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('enforces desktop-ipc routes, device challenge RBAC clamping, and live WS revocation/logout', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-desktop-auth-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const desktopSecret = 'desktop-secret-32-bytes-minimum-test'
    const members = new Map<string, { role: 'root' | 'trusted' | 'untrusted'; label: string }>([
      ['dev-root', { role: 'root', label: 'Root Node' }],
      ['trusted-client', { role: 'trusted', label: 'Trusted Mac' }],
      ['trusted-other', { role: 'trusted', label: 'Other Trusted' }],
      ['android-untrusted', { role: 'untrusted', label: 'Android Phone' }],
    ])

    const auth = new LocalWebAuth({
      getVerifier: () => undefined,
      desktopSecret,
      getDesktopRole: () => 'untrusted',
      deviceChallenge: {
        getWorkspaceId: () => 'ws_abcdefghijklmnopqrstuvwxyz',
        getActiveMember: id => members.get(id),
        verifySignature: ({ nonce, signature }) => signature === `ok:${nonce}`,
      },
    })

    let allowAttach = true
    const desktopPairing: DesktopPairingController = {
      getStatus: () => ({
        mode: 'unpaired',
        localBrokerAvailable: true,
        pairing: { phase: 'idle' },
      }),
      startPairing: async () => ({
        mode: 'unpaired',
        localBrokerAvailable: true,
        pairing: {
          phase: 'pending',
          requestId: 'req-1',
          sasCode: '123456',
          workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
          expiresAt: '2026-12-02T12:00:00.000Z',
        },
      }),
      cancelPairing: async () => ({
        mode: 'unpaired',
        localBrokerAvailable: true,
        pairing: { phase: 'idle' },
      }),
      importBundle: async () => ({
        mode: 'paired',
        localBrokerAvailable: true,
        pairing: {
          phase: 'approved',
          workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
          deviceId: 'dev-client',
          role: 'untrusted',
        },
      }),
      attachLocalBroker: async () => {
        if (!allowAttach) throw new Error('attach disabled')
        return {
          mode: 'attached',
          localBrokerAvailable: true,
          pairing: { phase: 'idle' },
        }
      },
    }

    const zeroHubControl: ZeroHubWebController = {
      getWorkspaceStatus: () => ({
        workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
        deviceId: 'dev-root',
        role: 'root',
        canWrite: true,
        isRoot: true,
        configEpoch: 1,
        memberCount: members.size,
        revokedCount: 0,
        pendingJoinCount: 0,
        members: [...members.entries()].map(([deviceId, info]) => ({
          deviceId,
          label: info.label,
          role: info.role,
          revoked: false,
          approvedAt: '2026-12-02T10:00:00.000Z',
          approvedBy: 'dev-root',
        })),
        pendingRequests: [],
      }),
      createWorkspaceInvite: () => ({
        workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
        inviteCode: 'inv-1',
        inviteHash: 'h',
        expiresAt: '2026-12-02T12:00:00.000Z',
      }),
      approveWorkspaceJoin: async (_reqId, body) => ({
        approved: true,
        deviceId: 'new-dev',
        role: body.role,
      }),
      rejectWorkspaceJoin: async requestId => ({ rejected: true, requestId }),
      revokeWorkspaceMember: async deviceId => {
        members.delete(deviceId)
        return { revoked: true, deviceId }
      },
      syncGitHubReleases: async () => ({
        importedCount: 0,
        notModified: false,
        state: {
          source: {
            enabled: true,
            repo: 'owner/repo',
            apiBaseUrl: 'https://api.github.com',
            pollIntervalMs: 600_000,
            includePrerelease: false,
            hasToken: false,
          },
          releases: [],
          syncing: false,
          autoUpdate: {
            gateway: false,
            devices: {},
          },
        },
      }),
    }

    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.25.0',
      startedAt: '2026-12-02T10:00:00.000Z',
      auth,
      router,
      uiHub,
      getWorkspaceInfo: () => ({
        workspaceId: 'ws_abcdefghijklmnopqrstuvwxyz',
        deviceId: 'dev-root',
        role: 'root',
        canWrite: true,
      }),
      getClientMode: () => 'unpaired',
      desktopPairing,
      zeroHubControl,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`
    const wsUrl = `ws://127.0.0.1:${port}/ws/ui`
    const desktopHeaders = {
      cookie: `${DESKTOP_COOKIE_NAME}=${desktopSecret}`,
      origin,
      'content-type': 'application/json',
    }

    // 1. Desktop IPC cookie authenticates all 5 /api/desktop/* routes and clamps untrusted desktop role
    const gwRes = await fetch(`${origin}/api/gateway`, { headers: { cookie: desktopHeaders.cookie } })
    expect(gwRes.status).toBe(200)
    const gwBody = (await gwRes.json()) as {
      clientMode?: string
      principal?: { authMethod: string; role: string }
      workspace?: { role: string; canWrite: boolean }
    }
    expect(gwBody.clientMode).toBe('unpaired')
    expect(gwBody.principal?.authMethod).toBe('desktop-ipc')
    expect(gwBody.workspace?.role).toBe('untrusted')
    expect(gwBody.workspace?.canWrite).toBe(false)

    expect(
      (await fetch(`${origin}/api/desktop/status`, { headers: { cookie: desktopHeaders.cookie } }))
        .status,
    ).toBe(200)
    expect(
      (
        await fetch(`${origin}/api/desktop/pair/start`, {
          method: 'POST',
          headers: desktopHeaders,
          body: JSON.stringify({ pairingToken: 'starhive-pair-v1:abc' }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${origin}/api/desktop/pair/start`, {
          method: 'GET',
          headers: { cookie: desktopHeaders.cookie },
        })
      ).status,
    ).toBe(405)
    expect(
      (
        await fetch(`${origin}/api/desktop/pair/start`, {
          method: 'POST',
          headers: desktopHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(`${origin}/api/desktop/pair/cancel`, {
          method: 'POST',
          headers: desktopHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${origin}/api/desktop/pair/import-bundle`, {
          method: 'POST',
          headers: desktopHeaders,
          body: JSON.stringify({ bundleJson: '{}' }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${origin}/api/desktop/local-broker/attach`, {
          method: 'POST',
          headers: desktopHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${origin}/api/desktop/unknown`, {
          headers: { cookie: desktopHeaders.cookie },
        })
      ).status,
    ).toBe(404)
    allowAttach = false

    // Helper: perform native device challenge login (no Origin required)
    const loginDevice = async (deviceId: string): Promise<string> => {
      const chRes = await fetch(`${origin}/api/login/device/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId }),
      })
      expect(chRes.status).toBe(200)
      const ch = (await chRes.json()) as { challengeId: string; nonce: string }
      const vRes = await fetch(`${origin}/api/login/device/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challengeId: ch.challengeId, deviceId, signature: `ok:${ch.nonce}` }),
      })
      expect(vRes.status).toBe(200)
      return (vRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    }

    // 2. Foreign Origin on device login is rejected
    expect(
      (
        await fetch(`${origin}/api/login/device/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
          body: JSON.stringify({ deviceId: 'android-untrusted' }),
        })
      ).status,
    ).toBe(403)

    // 3. Untrusted Android device session: clamped on /api/workspace/status, blocked on writes & web-config
    const untrustedCookie = await loginDevice('android-untrusted')
    expect(
      (await fetch(`${origin}/api/desktop/status`, { headers: { cookie: untrustedCookie } })).status,
    ).toBe(403)

    const wsStatus = (await (
      await fetch(`${origin}/api/workspace/status`, { headers: { cookie: untrustedCookie } })
    ).json()) as { role: string; canWrite: boolean; isRoot: boolean }
    expect(wsStatus.role).toBe('untrusted')
    expect(wsStatus.canWrite).toBe(false)
    expect(wsStatus.isRoot).toBe(false)

    expect(
      (
        await fetch(`${origin}/api/releases/sync`, {
          method: 'POST',
          headers: { cookie: untrustedCookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403)

    expect(
      (
        await fetch(`${origin}/api/devices/dev-root/web-config`, {
          method: 'PUT',
          headers: { cookie: untrustedCookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true, bind: 'tailnet', port: 8443 }),
        })
      ).status,
    ).toBe(403)

    // 4. Trusted client on root node cannot approve trusted or revoke trusted/root, but can revoke untrusted
    const trustedCookie = await loginDevice('trusted-client')
    expect(
      (
        await fetch(`${origin}/api/workspace/join-requests/req-1/approve`, {
          method: 'POST',
          headers: { cookie: trustedCookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'trusted' }),
        })
      ).status,
    ).toBe(403)

    expect(
      (
        await fetch(`${origin}/api/workspace/members/trusted-other/revoke`, {
          method: 'POST',
          headers: { cookie: trustedCookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403)

    expect(
      (
        await fetch(`${origin}/api/devices/dev-root`, {
          method: 'DELETE',
          headers: { cookie: trustedCookie, origin },
        })
      ).status,
    ).toBe(403)

    // 5. Open WS for android-untrusted, then revoke via trusted-client -> WS closed immediately with 4001
    const androidWs = await openWs(wsUrl, { cookie: untrustedCookie, origin })
    const androidClose = waitWsClose(androidWs)
    const revokeRes = await fetch(`${origin}/api/workspace/members/android-untrusted/revoke`, {
      method: 'POST',
      headers: { cookie: trustedCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'lost phone' }),
    })
    expect(revokeRes.status).toBe(200)
    const closedInfo = await androidClose
    expect(closedInfo.code).toBe(4001)
    expect(closedInfo.reason).toBe('device_revoked')

    // 6. Open WS for trusted-client, then call /api/logout -> WS closed immediately with 4001
    const trustedWs = await openWs(wsUrl, { cookie: trustedCookie, origin })
    const trustedClose = waitWsClose(trustedWs)
    const logoutRes = await fetch(`${origin}/api/logout`, {
      method: 'POST',
      headers: { cookie: trustedCookie, origin },
    })
    expect(logoutRes.status).toBe(200)
    const logoutClosed = await trustedClose
    expect(logoutClosed.code).toBe(4001)
    expect(logoutClosed.reason).toBe('logged_out')
  })

  it('rate-limits unauthenticated /api/login/device/challenge bursts with 429', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-ratelimit-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.25.0',
      startedAt: '2026-12-02T10:00:00.000Z',
      auth,
      router,
      uiHub,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`
    let got429 = false
    for (let i = 0; i < 35; i += 1) {
      const res = await fetch(`${origin}/api/login/device/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: 'missing-device' }),
      })
      if (res.status === 429) {
        got429 = true
        break
      }
    }
    expect(got429).toBe(true)
  })
})
