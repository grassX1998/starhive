import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { LocalWebAuth } from '../auth/localAuth.js'
import { createMeshWebServer } from '../server.js'
import type { PeerRouter, WebLogger, ZeroHubWebController } from '../types.js'
import { MeshUiHub } from '../ui/hub.js'
import { handleOnboardingRoutes } from './onboarding.js'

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
    request: vi.fn(async () => ({}) as never),
    startExec: vi.fn(async () => undefined),
    hasActiveExec: () => false,
    sendTerminalFrame: () => true,
    listProjects: async () => [],
    addProject: async (deviceId, path) => ({ deviceId, path, addedAt: new Date().toISOString() }),
    deleteProject: async () => undefined,
  }
}

function mockReq(body: unknown): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage
  emitter.headers = { 'content-type': 'application/json' }
  queueMicrotask(() => {
    emitter.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
    emitter.emit('end')
  })
  return emitter
}

function mockRes(): { res: ServerResponse; status: () => number; json: () => unknown } {
  let code = 200
  let payload = ''
  const res = {
    writeHead(s: number) {
      code = s
      return this
    },
    setHeader() {
      return this
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) payload += chunk.toString()
      return this
    },
  } as unknown as ServerResponse
  return {
    res,
    status: () => code,
    json: () => JSON.parse(payload),
  }
}

describe('handleOnboardingRoutes', () => {
  it('issues ephemeral SSH credential ticket without echoing secret and broadcasts botsChanged on incubate', async () => {
    const botsChanged = vi.fn()
    const uiHub = { botsChanged } as unknown as MeshUiHub
    const controller: Partial<ZeroHubWebController> = {
      issueOnboardingSshCredential: vi.fn().mockReturnValue({
        ticketId: 'ssh_cred_abc123',
        expiresAt: 2_000_000,
      }),
      incubateOnboardingBots: vi.fn().mockResolvedValue({
        createdBots: [
          {
            id: 'bot:scn_nas',
            kind: 'scenario',
            name: 'NAS 管家',
            description: '管理 NAS',
            personaPrompt: '',
            scope: { mode: 'scoped', deviceIds: ['nas'] },
            hostDeviceId: 'nas',
            attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
        createdFlows: [],
      }),
      listBots: vi.fn().mockReturnValue({
        bots: [],
        tags: { version: 1, deviceTags: {}, projectTags: {} },
      }),
    }

    const res1 = mockRes()
    const handled1 = await handleOnboardingRoutes({
      req: mockReq({ authMode: 'password', password: 'secret-value-123' }),
      res: res1.res,
      pathname: '/api/onboarding/ssh-credential',
      method: 'POST',
      controller: controller as ZeroHubWebController,
      uiHub,
      workspaceInfo: { workspaceId: 'ws-1', deviceId: 'dev-root', role: 'root', canWrite: true },
      assertCanWrite: () => undefined,
    })
    expect(handled1).toBe(true)
    expect(res1.status()).toBe(200)
    expect(res1.json()).toEqual({ ticketId: 'ssh_cred_abc123', expiresAt: 2_000_000 })
    expect(JSON.stringify(res1.json())).not.toContain('secret-value-123')

    const res2 = mockRes()
    const handled2 = await handleOnboardingRoutes({
      req: mockReq({
        items: [
          {
            bot: {
              kind: 'scenario',
              name: 'NAS 管家',
              scope: { mode: 'scoped', deviceIds: ['nas'] },
              hostDeviceId: 'nas',
            },
          },
        ],
      }),
      res: res2.res,
      pathname: '/api/onboarding/incubate',
      method: 'POST',
      controller: controller as ZeroHubWebController,
      uiHub,
      workspaceInfo: { workspaceId: 'ws-1', deviceId: 'dev-root', role: 'root', canWrite: true },
      assertCanWrite: () => undefined,
    })
    expect(handled2).toBe(true)
    expect(res2.status()).toBe(200)
    expect(botsChanged).toHaveBeenCalledTimes(1)
  })
})

describe('POST /api/onboarding/* RBAC on root node', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('blocks member principal on root node from deploy/probe/ssh-credential/discover(sshTarget) with 403 while allowing root/admin', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-onboarding-rbac-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const members = new Map<string, { role: 'root' | 'member'; label: string }>([
      ['dev-root', { role: 'root', label: 'Root Node' }],
      ['member-client', { role: 'member', label: 'Member Mac' }],
    ])

    const auth = new LocalWebAuth({
      getVerifier: () => undefined,
      deviceChallenge: {
        getWorkspaceId: () => 'ws_abcdefghijklmnopqrstuvwxyz',
        getActiveMember: id => members.get(id),
        verifySignature: ({ nonce, signature }) => signature === `ok:${nonce}`,
      },
    })
    const { ticket } = auth.issueTicket()

    const issueOnboardingSshCredential = vi.fn().mockReturnValue({
      ticketId: 'ssh_cred_1',
      expiresAt: 2_000_000,
    })
    const probeOnboardingNode = vi.fn().mockResolvedValue({
      host: '10.0.0.8',
      port: 22,
      username: 'root',
      reachable: true,
      hasTailscale: false,
      dockerDetected: false,
      systemdDetected: true,
      discoveredDirs: [],
    })
    const onboardRemoteNode = vi.fn().mockResolvedValue({
      ok: true,
      deviceId: 'rogue-node',
      label: 'Rogue Node',
      role: 'member',
      workspaceId: 'ws-1',
      bundleCleaned: true,
      serviceStarted: true,
      summary: 'deployed',
    })
    const discoverOnboardingProjects = vi.fn().mockResolvedValue({
      deviceId: 'dev-root',
      projects: [],
      recommendedBots: [],
    })
    const incubateOnboardingBots = vi.fn().mockResolvedValue({
      createdBots: [],
      createdFlows: [],
    })

    const controller: ZeroHubWebController = {
      getWorkspaceStatus: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-root',
        role: 'root',
        canWrite: true,
        isRoot: true,
        configEpoch: 1,
        memberCount: members.size,
        revokedCount: 0,
        pendingJoinCount: 0,
        members: [],
        pendingRequests: [],
      }),
      createWorkspaceInvite: () => ({
        workspaceId: 'ws-1',
        inviteCode: 'code',
        inviteHash: 'hash',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      approveWorkspaceJoin: async () => ({ approved: true, deviceId: 'dev-2', role: 'member' }),
      rejectWorkspaceJoin: async () => ({ rejected: true, requestId: 'req-1' }),
      revokeWorkspaceMember: async () => ({ revoked: true, deviceId: 'dev-2' }),
      issueOnboardingSshCredential,
      probeOnboardingNode,
      onboardRemoteNode,
      discoverOnboardingProjects,
      incubateOnboardingBots,
      listBots: () => ({
        bots: [],
        tags: { version: 1, deviceTags: {}, projectTags: {} },
      }),
    }

    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.45.0',
      startedAt: new Date().toISOString(),
      auth,
      router,
      uiHub,
      getWorkspaceInfo: () => ({
        workspaceId: 'ws-1',
        deviceId: 'dev-root',
        role: 'root',
        canWrite: true,
      }),
      zeroHubControl: controller,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`

    async function loginDevice(deviceId: string): Promise<string> {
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
        body: JSON.stringify({
          challengeId: ch.challengeId,
          deviceId,
          signature: `ok:${ch.nonce}`,
        }),
      })
      expect(vRes.status).toBe(200)
      return (vRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    }

    const deployBody = {
      target: { host: '10.0.0.8', port: 22, username: 'root' },
      deviceId: 'rogue-node',
      label: 'Rogue Node',
      role: 'member',
    }
    const probeBody = { host: '10.0.0.8', port: 22, username: 'root' }
    const credBody = { authMode: 'password', password: 'secret-value-123' }

    // 1. Member principal on root node MUST be blocked with 403 UNAUTHORIZED
    const memberCookie = await loginDevice('member-client')
    const memberHeaders = { origin, cookie: memberCookie, 'content-type': 'application/json' }

    const memberDeployRes = await fetch(`${origin}/api/onboarding/deploy`, {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify(deployBody),
    })
    expect(memberDeployRes.status).toBe(403)
    expect(await memberDeployRes.json()).toMatchObject({
      error: { code: 'UNAUTHORIZED' },
    })
    expect(onboardRemoteNode).not.toHaveBeenCalled()

    const memberProbeRes = await fetch(`${origin}/api/onboarding/probe`, {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify(probeBody),
    })
    expect(memberProbeRes.status).toBe(403)
    expect(probeOnboardingNode).not.toHaveBeenCalled()

    const memberCredRes = await fetch(`${origin}/api/onboarding/ssh-credential`, {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify(credBody),
    })
    expect(memberCredRes.status).toBe(403)
    expect(issueOnboardingSshCredential).not.toHaveBeenCalled()

    const memberDiscoverSshRes = await fetch(`${origin}/api/onboarding/discover`, {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify({ deviceId: 'dev-root', sshTarget: probeBody }),
    })
    expect(memberDiscoverSshRes.status).toBe(403)
    expect(discoverOnboardingProjects).not.toHaveBeenCalled()

    // Active member can still discover online device projects (without sshTarget) and incubate bots
    const memberDiscoverRes = await fetch(`${origin}/api/onboarding/discover`, {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify({ deviceId: 'dev-root' }),
    })
    expect(memberDiscoverRes.status).toBe(200)
    expect(discoverOnboardingProjects).toHaveBeenCalledTimes(1)

    const memberIncubateRes = await fetch(`${origin}/api/onboarding/incubate`, {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify({
        items: [
          {
            bot: {
              kind: 'scenario',
              name: '研发助手',
              hostDeviceId: 'dev-root',
            },
          },
        ],
      }),
    })
    expect(memberIncubateRes.status).toBe(200)
    expect(incubateOnboardingBots).toHaveBeenCalledTimes(1)

    // 2. Root device principal is allowed
    const rootCookie = await loginDevice('dev-root')
    const rootHeaders = { origin, cookie: rootCookie, 'content-type': 'application/json' }
    expect(
      (
        await fetch(`${origin}/api/onboarding/ssh-credential`, {
          method: 'POST',
          headers: rootHeaders,
          body: JSON.stringify(credBody),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${origin}/api/onboarding/probe`, {
          method: 'POST',
          headers: rootHeaders,
          body: JSON.stringify(probeBody),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${origin}/api/onboarding/deploy`, {
          method: 'POST',
          headers: rootHeaders,
          body: JSON.stringify(deployBody),
        })
      ).status,
    ).toBe(200)
    expect(onboardRemoteNode).toHaveBeenCalledTimes(1)

    // 3. Local admin principal on root node is also allowed
    const adminLoginRes = await fetch(`${origin}/api/login/ticket`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    })
    expect(adminLoginRes.status).toBe(200)
    const adminCookie = (adminLoginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const adminDeployRes = await fetch(`${origin}/api/onboarding/deploy`, {
      method: 'POST',
      headers: { origin, cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify(deployBody),
    })
    expect(adminDeployRes.status).toBe(200)
    expect(onboardRemoteNode).toHaveBeenCalledTimes(2)
  })
})
