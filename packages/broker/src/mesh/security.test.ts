import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BROKER_FEATURES, type BrokerRequestFrame, type DeviceSummary } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import { createSubtaskOpHandlers } from '../chat/managerParts/subtasks.js'
import type { ChatManagerOpsContext } from '../chat/managerParts/types.js'
import { createFsManager } from '../fs.js'
import { silentLogger } from '../log.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { REVOKE_PROOF_HEADER } from '../workspace/tls.js'
import { MtlsPeerPool } from './peerPool.js'
import { createWorkspacePeerPool } from './peerPoolFactory.js'
import { PeerServer } from './peerServer.js'
import { DeviceRuntime } from './peerSession.js'

function makeSummary(deviceId: string): DeviceSummary {
  return {
    deviceId,
    hostname: deviceId,
    os: 'linux',
    arch: 'x64',
    version: '0.34.0',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    caps: ['fs', 'git'],
  }
}

function makeDeviceRuntime(input: {
  deviceId: string
  home: string
  brokerRoot: string
  workspace: WorkspaceRuntime | null
}) {
  return new DeviceRuntime({
    deviceId: input.deviceId,
    home: input.home,
    brokerRoot: input.brokerRoot,
    toolsEnv: process.env,
    timeouts: {
      maxExecOutputBytes: 64 * 1024,
      execKillGraceMs: 500,
      execDefaultTimeoutMs: 5_000,
      maxWsBufferedBytes: 1024 * 1024,
      ptyBackpressurePollMs: 50,
    } as never,
    logger: silentLogger,
    chatSupported: false,
    tmux: {
      list: async () => [],
      create: async () => {
        throw new Error('should not be called')
      },
      kill: async () => undefined,
    } as never,
    git: {} as never,
    chat: null,
    scm: null,
    taskMonitor: null,
    engines: null,
    systemEngines: null,
    agentConfig: null,
    updater: { start: vi.fn(), startDirect: vi.fn(), isUpdating: () => false } as never,
    projects: {
      list: () => [],
      add: vi.fn(() => ({ project: { path: '/tmp/p', addedAt: new Date().toISOString() } })),
      remove: vi.fn(),
    } as never,
    localUsage: null,
    webController: {
      getConfig: () => ({ config: { enabled: true, bind: 'loopback', port: 8443 }, urls: [] }),
      setConfig: vi.fn(async () => ({
        config: { enabled: true, bind: 'tailnet' as const, port: 8443 },
        urls: [],
      })),
    },
    workspace: input.workspace,
  })
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error('waitUntil timed out')
    await new Promise<void>(resolve => setTimeout(resolve, 25))
  }
}

describe('PeerServer RBAC, FS Isolation, Subtask Auth & Self-Revocation (Batch 1)', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('P0-1: enforces member parity and physically rejects revoked/unknown peers in PeerSession', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'starhive-rbac-root-'))
    const workerDir = mkdtempSync(join(tmpdir(), 'starhive-rbac-worker-'))
    const homeDir = mkdtempSync(join(tmpdir(), 'starhive-rbac-home-'))
    temps.push(rootDir, workerDir, homeDir)
    writeFileSync(join(homeDir, 'hello.txt'), 'hello-world', 'utf8')

    const { runtime: rootWs } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'Root',
      webPassphrase: 'root-passphrase-1234',
      deviceId: 'dev-root',
    })
    closers.push(async () => rootWs.close())

    const memberId = generateDeviceIdentity('dev-member')
    const { snapshot: workerSnap } = await rootWs.approveDevice({
      deviceId: memberId.deviceId,
      signPubKey: memberId.sign.pubKey,
      boxPubKey: memberId.box.pubKey,
      role: 'member',
      label: 'Worker',
    })
    const workerWs = WorkspaceRuntime.importSnapshot({
      root: workerDir,
      identity: memberId,
      snapshot: workerSnap,
    })
    closers.push(async () => workerWs.close())

    const sink = {
      sendEvent: () => true,
      sendBinary: () => undefined,
      bufferedAmount: () => 0,
    }

    // 1. On Root node, active member peer has full parity
    const rootRuntime = makeDeviceRuntime({
      deviceId: rootWs.deviceId,
      home: homeDir,
      brokerRoot: rootDir,
      workspace: rootWs,
    })
    const memberOnRoot = rootRuntime.createSession({
      peerDeviceId: memberId.deviceId,
      negotiated: BROKER_FEATURES,
      sink,
    })
    closers.push(() => memberOnRoot.close())

    await expect(
      memberOnRoot.dispatch({ t: 'req', id: 'r1', op: 'projects.list', body: {} }),
    ).resolves.toBeDefined()
    await expect(
      memberOnRoot.dispatch({ t: 'req', id: '2', op: 'fs.read', body: { path: join(homeDir, 'hello.txt') } }),
    ).resolves.toBeDefined()

    // 2. Revoked / unknown peer is physically blocked on both Root and Member nodes
    const unknownOnRoot = rootRuntime.createSession({
      peerDeviceId: 'dev-unknown-attacker',
      negotiated: BROKER_FEATURES,
      sink,
    })
    closers.push(() => unknownOnRoot.close())
    const blockedOps: BrokerRequestFrame[] = [
      { t: 'req', id: '1', op: 'exec.start', body: { execId: 'e1', cmd: 'id' } },
      { t: 'req', id: '2', op: 'fs.read', body: { path: join(homeDir, 'hello.txt') } },
      { t: 'req', id: '3', op: 'node.webConfig.set', body: { enabled: false } },
      {
        t: 'req',
        id: '4',
        op: 'config.update',
        body: { rev: 1, params: { maxWsBufferedBytes: 1024 } },
      },
      { t: 'req', id: '5', op: 'projects.add', body: { path: homeDir } },
      { t: 'req', id: '6', op: 'term.open', body: { channel: 1, session: 's1', cols: 80, rows: 24 } },
    ]
    for (const frame of blockedOps) {
      await expect(unknownOnRoot.dispatch(frame)).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }

    // Revoke memberId and verify immediate rejection
    await rootWs.revokeDevice(memberId.deviceId, 'revoked_test')
    for (const frame of blockedOps) {
      await expect(memberOnRoot.dispatch(frame)).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }

    // 3. On Member worker node, unknown peer is also blocked
    const workerRuntime = makeDeviceRuntime({
      deviceId: workerWs.deviceId,
      home: homeDir,
      brokerRoot: workerDir,
      workspace: workerWs,
    })
    const untrustedOnWorker = workerRuntime.createSession({
      peerDeviceId: 'dev-other-unknown',
      negotiated: BROKER_FEATURES,
      sink,
    })
    closers.push(() => untrustedOnWorker.close())
    await expect(
      untrustedOnWorker.dispatch({
        t: 'req',
        id: 'a1',
        op: 'node.webConfig.set',
        body: { enabled: false },
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      untrustedOnWorker.dispatch({
        t: 'req',
        id: 'a2',
        op: 'config.update',
        body: { rev: 2, params: {} },
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      untrustedOnWorker.dispatch({
        t: 'req',
        id: 'f1',
        op: 'fs.read',
        body: { path: join(homeDir, 'hello.txt') },
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('P0-1: blocks fs.* access (including symlink traversal) to broker state and starhive-net directories', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'starhive-fs-iso-home-'))
    const brokerRoot = mkdtempSync(join(tmpdir(), 'starhive-fs-iso-broker-'))
    temps.push(homeDir, brokerRoot)

    const wsStateDir = join(brokerRoot, 'state', 'workspace')
    const netDir = join(homeDir, '.local', 'share', 'starhive-net')
    const hubCfgDir = join(homeDir, '.config', 'starhive-hub')
    mkdirSync(wsStateDir, { recursive: true })
    mkdirSync(netDir, { recursive: true })
    mkdirSync(hubCfgDir, { recursive: true })
    const rootKeyFile = join(wsStateDir, 'root.key')
    const hsKeyFile = join(netDir, 'headscale-api-key')
    const releaseKeyFile = join(hubCfgDir, 'release-signing.key')
    writeFileSync(rootKeyFile, 'SECRET-ROOT-KEY', 'utf8')
    writeFileSync(hsKeyFile, 'SECRET-HS-KEY', 'utf8')
    writeFileSync(releaseKeyFile, 'SECRET-RELEASE-KEY', 'utf8')

    // Symlink in allowed homeDir pointing to sensitive files
    const symToRootKey = join(homeDir, 'innocent.txt')
    const symToStateDir = join(homeDir, 'innocent-dir')
    symlinkSync(rootKeyFile, symToRootKey)
    symlinkSync(wsStateDir, symToStateDir)

    const fsMgr = createFsManager({
      home: homeDir,
      deniedRoots: [join(brokerRoot, 'state')],
      send: () => undefined,
      logger: silentLogger,
    })

    for (const target of [
      rootKeyFile,
      hsKeyFile,
      releaseKeyFile,
      symToRootKey,
      join(symToStateDir, 'root.key'),
    ]) {
      await expect(fsMgr.read({ path: target })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(fsMgr.stat({ path: target })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      await expect(
        fsMgr.writeBegin({ path: target, baseSha256: null, size: 1 }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    }
    await expect(fsMgr.list({ path: wsStateDir })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(fsMgr.list({ path: symToStateDir })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      fsMgr.mkdir({ path: join(symToStateDir, 'new-sub'), recursive: true }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(fsMgr.delete({ path: rootKeyFile })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(
      fsMgr.rename({ from: symToRootKey, to: join(homeDir, 'stolen.txt') }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // Normal user file outside denied roots still succeeds
    const okFile = join(homeDir, 'ok.txt')
    writeFileSync(okFile, 'safe-content', 'utf8')
    const okRes = await fsMgr.read({ path: okFile })
    expect(Buffer.from(okRes.data, 'base64').toString('utf8')).toBe('safe-content')
  })

  it('P1-5: isolates subtask idempotencyKey by parent, authenticates subtask.detail, and blocks parentNodeId spoofing', async () => {
    const brokerRoot = mkdtempSync(join(tmpdir(), 'starhive-subtask-auth-'))
    const repoDir = mkdtempSync(join(tmpdir(), 'starhive-subtask-repo-'))
    temps.push(brokerRoot, repoDir)

    let chatSeq = 0
    const createdWorktrees: string[] = []
    const ctx = {
      root: brokerRoot,
      selfNodeId: 'node-target',
      now: () => new Date('2026-12-07T00:00:00.000Z'),
      notifyChatsChanged: () => undefined,
      listSummaryCache: new Map(),
      runtimes: new Map(),
      systemEnginesAllowed: () => true,
      resolveChatCwd: async (p: string) => p,
      allocateChatId: async () => `subchat${String(++chatSeq).padStart(5, '0')}`,
      ensureHost: async (chatId: string) => ({ chatId }) as never,
      runtimeFor: () => ({ connected: false }) as never,
      requestHost: async () => ({}),
      launcher: { isAlive: async () => false, stop: async () => undefined } as never,
      closeServer: async () => undefined,
      recoverAfterHostDeath: async () => undefined,
      requireMeta: async (chatId: string) => {
        const { readChatMeta } = await import('../chat/log.js')
        const m = await readChatMeta(brokerRoot, chatId)
        if (m === null) throw new Error('NOT_FOUND')
        return m
      },
      git: {
        worktreeCreate: async ({ root }: { root: string }) => {
          const idx = createdWorktrees.length + 1
          const wtPath = join(root, `wt-${idx}`)
          mkdirSync(wtPath, { recursive: true })
          createdWorktrees.push(wtPath)
          return { path: wtPath, branch: `task/sub-${idx}`, baseBranch: 'main' }
        },
        worktreeRemove: async () => undefined,
        branchDelete: async () => undefined,
        status: async () => ({ branch: 'main', changes: [], truncated: false }),
      } as never,
    } as unknown as ChatManagerOpsContext
    const handlers = createSubtaskOpHandlers(ctx)

    // 1. Parent A creates subtask with idempotencyKey='shared-key'
    const subA = await handlers.handleSubtaskCreate({
      linkId: 'link-a',
      parent: { nodeId: 'node-a', chatId: 'parenta00001', projectPath: '/proj-a' },
      ancestors: [],
      depth: 1,
      projectPath: repoDir,
      title: 'Sub A',
      goal: 'Goal A',
      prompt: 'Prompt A',
      engine: 'claude',
      idempotencyKey: 'shared-key',
    })
    expect(subA.reused).toBe(false)

    // 2. Parent B uses the SAME idempotencyKey -> MUST NOT reuse/hijack Parent A's subtask!
    const subB = await handlers.handleSubtaskCreate({
      linkId: 'link-b',
      parent: { nodeId: 'node-b', chatId: 'parentb00001', projectPath: '/proj-b' },
      ancestors: [],
      depth: 1,
      projectPath: repoDir,
      title: 'Sub B',
      goal: 'Goal B',
      prompt: 'Prompt B',
      engine: 'claude',
      idempotencyKey: 'shared-key',
    })
    expect(subB.reused).toBe(false)
    expect(subB.chatId).not.toBe(subA.chatId)

    // 3. Parent A retrying with same key DOES reuse subA
    const subARetry = await handlers.handleSubtaskCreate({
      linkId: 'link-a',
      parent: { nodeId: 'node-a', chatId: 'parenta00001', projectPath: '/proj-a' },
      ancestors: [],
      depth: 1,
      projectPath: repoDir,
      title: 'Sub A',
      goal: 'Goal A',
      prompt: 'Prompt A',
      engine: 'claude',
      idempotencyKey: 'shared-key',
    })
    expect(subARetry.reused).toBe(true)
    expect(subARetry.chatId).toBe(subA.chatId)

    // 4. subtask.detail requires matching owner (parentNodeId, parentChatId)
    await expect(
      handlers.handleSubtaskDetail({
        chatId: subA.chatId,
        parentNodeId: 'node-b',
        parentChatId: 'parentb00001',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    const detailA = await handlers.handleSubtaskDetail({
      chatId: subA.chatId,
      parentNodeId: 'node-a',
      parentChatId: 'parenta00001',
    })
    expect(detailA.summary.chatId).toBe(subA.chatId)

    // 5. Mesh PeerSession rejects spoofed parentNodeId !== peerDeviceId
    const runtime = makeDeviceRuntime({
      deviceId: 'node-target',
      home: brokerRoot,
      brokerRoot,
      workspace: null,
    })
    const session = runtime.createSession({
      peerDeviceId: 'node-b',
      negotiated: BROKER_FEATURES,
      sink: { sendEvent: () => true, sendBinary: () => undefined, bufferedAmount: () => 0 },
    })
    closers.push(() => session.close())
    await expect(
      session.dispatch({
        t: 'req',
        id: 'spoof-1',
        op: 'subtask.detail',
        body: {
          chatId: subA.chatId,
          parentNodeId: 'node-a',
          parentChatId: 'parenta00001',
        },
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('P1-6: ignores unverified 403/4002 self-revocation, returns 503 for unknown member, and honors signed revoke proof', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'starhive-rev-root-'))
    const clientDir = mkdtempSync(join(tmpdir(), 'starhive-rev-client-'))
    const laggingDir = mkdtempSync(join(tmpdir(), 'starhive-rev-lagging-'))
    temps.push(rootDir, clientDir, laggingDir)

    const { runtime: rootWs } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'Root',
      webPassphrase: 'root-passphrase-1234',
      deviceId: 'dev-root',
    })
    closers.push(async () => rootWs.close())
    const rootTls = rootWs.ensureTlsMaterial('127.0.0.1')

    // Lagging node joins BEFORE client joins (so it doesn't know client yet)
    const laggingId = generateDeviceIdentity('dev-lagging')
    const { snapshot: laggingSnap } = await rootWs.approveDevice({
      deviceId: laggingId.deviceId,
      signPubKey: laggingId.sign.pubKey,
      boxPubKey: laggingId.box.pubKey,
      role: 'untrusted',
      label: 'Lagging',
    })
    const laggingWs = WorkspaceRuntime.importSnapshot({
      root: laggingDir,
      identity: laggingId,
      snapshot: laggingSnap,
    })
    closers.push(async () => laggingWs.close())
    const laggingTls = laggingWs.ensureTlsMaterial('127.0.0.1')

    // Client joins on Root
    const clientId = generateDeviceIdentity('dev-client')
    const { snapshot: clientSnap } = await rootWs.approveDevice({
      deviceId: clientId.deviceId,
      signPubKey: clientId.sign.pubKey,
      boxPubKey: clientId.box.pubKey,
      role: 'untrusted',
      deviceKind: 'client',
      label: 'Client',
    })
    const clientWs = WorkspaceRuntime.importSnapshot({
      root: clientDir,
      identity: clientId,
      snapshot: clientSnap,
    })
    closers.push(async () => clientWs.close())
    clientWs.ensureTlsMaterial('127.0.0.1')

    // 1. Lagging node PeerServer returns 503 (NOT 403) for unknown_member cert
    const laggingPeerServer = new PeerServer({
      runtime: makeDeviceRuntime({
        deviceId: laggingWs.deviceId,
        home: laggingDir,
        brokerRoot: laggingDir,
        workspace: laggingWs,
      }),
      tls: laggingTls,
      isRevoked: id => laggingWs.isRevoked(id),
      classifyPeerCert: cert => laggingWs.classifyPeerCert(cert),
      getSummary: () => makeSummary(laggingWs.deviceId),
      logger: silentLogger,
    })
    const lagListen = await laggingPeerServer.listen(['127.0.0.1'], 0)
    closers.push(() => laggingPeerServer.close())

    const selfRevokedSpy = vi.fn()
    clientWs.addListeners({
      onDeviceRevoked: id => {
        if (id === clientWs.deviceId) selfRevokedSpy(id)
      },
    })

    // 2. Rogue server returning fake 403 (without valid proof) and fake WS 4002 MUST NOT trigger self-revocation
    const rogueServer = createHttpsServer(
      { key: laggingTls.keyPem, cert: laggingTls.certPem, requestCert: true, rejectUnauthorized: false },
      (_req, res) => {
        res.statusCode = 403
        res.end('fake revoked')
      },
    )
    const rogueWss = new WebSocketServer({ noServer: true })
    let rogueAttempt = 0
    rogueServer.on('upgrade', (req, socket, head) => {
      rogueAttempt += 1
      if (rogueAttempt === 1) {
        // First attempt: fake 403 with bogus revoke proof header
        socket.write(
          `HTTP/1.1 403 Forbidden\r\n${REVOKE_PROOF_HEADER}: ${Buffer.from('{"ns1":{"revoked":[]}}').toString('base64url')}\r\nConnection: close\r\n\r\n`,
        )
        socket.destroy()
        return
      }
      // Second attempt: accept WS then immediately close with fake 4002
      rogueWss.handleUpgrade(req, socket, head, ws => {
        ws.close(4002, 'fake_revoked')
      })
    })
    await new Promise<void>(resolve => rogueServer.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise<void>(resolve => rogueServer.close(() => resolve())))
    const roguePort = (rogueServer.address() as { port: number }).port

    const pool = createWorkspacePeerPool({
      selfDeviceId: clientWs.deviceId,
      workspace: clientWs,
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
        onSelfRevoked: selfRevokedSpy,
      },
      resolveEndpoint: entry =>
        entry.deviceId === laggingId.deviceId ? { host: '127.0.0.1', port: roguePort } : null,
      logger: silentLogger,
    })
    closers.push(async () => pool.close())
    pool.setActive(true)

    await waitUntil(() => rogueAttempt >= 2, 4_000)
    await new Promise<void>(resolve => setTimeout(resolve, 150))
    expect(selfRevokedSpy).not.toHaveBeenCalled()
    expect(clientWs.isRevoked(clientWs.deviceId)).toBe(false)

    // Also verify lagging PeerServer returns 503 via raw HTTPS upgrade
    const lagStatus = await new Promise<number>((resolve, reject) => {
      const poolTest = new MtlsPeerPool({
        selfDeviceId: clientWs.deviceId,
        getTls: () => clientWs.tlsMaterial,
        isRevoked: () => false,
        verifyServerCert: () => true,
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
        logger: silentLogger,
      })
      poolTest.close()
      import('node:https').then(({ request }) => {
        const req = request({
          hostname: '127.0.0.1',
          port: lagListen.port,
          path: '/peer/info',
          cert: clientWs.tlsMaterial!.certPem,
          key: clientWs.tlsMaterial!.keyPem,
          rejectUnauthorized: false,
        })
        req.on('response', res => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.on('error', reject)
        req.end()
      })
    })
    expect(lagStatus).toBe(503)

    // 3. Real Root revocation via 403 + verified x-starhive-revoke-proof triggers self-revocation
    await rootWs.revokeDevice(clientId.deviceId, 'real root revoke')
    const rootPeerServer = new PeerServer({
      runtime: makeDeviceRuntime({
        deviceId: rootWs.deviceId,
        home: rootDir,
        brokerRoot: rootDir,
        workspace: rootWs,
      }),
      tls: rootTls,
      isRevoked: id => rootWs.isRevoked(id),
      classifyPeerCert: cert => rootWs.classifyPeerCert(cert),
      getSummary: () => makeSummary(rootWs.deviceId),
      logger: silentLogger,
    })
    const rootListen = await rootPeerServer.listen(['127.0.0.1'], 0)
    closers.push(() => rootPeerServer.close())

    const poolToRoot = createWorkspacePeerPool({
      selfDeviceId: clientWs.deviceId,
      workspace: clientWs,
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
        onSelfRevoked: selfRevokedSpy,
      },
      resolveEndpoint: entry =>
        entry.deviceId === rootWs.deviceId ? { host: '127.0.0.1', port: rootListen.port } : null,
      logger: silentLogger,
    })
    closers.push(async () => poolToRoot.close())
    poolToRoot.setActive(true)

    await waitUntil(() => clientWs.isRevoked(clientWs.deviceId), 4_000)
    expect(selfRevokedSpy).toHaveBeenCalled()
  })
})
