import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { switchCurrent } from '@starhive/launcher/txn'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createFsUploadController, createFsWatchController } from './fsWatcherAndUploads.js'
import { silentLogger } from './log.js'
import { dispatchBrokerControlAction } from './mesh/clientMeshHelpers.js'
import { LocalControlServer, sendControlCommand } from './mesh/controlSocket.js'
import {
  isTrustedDirectReleaseTokenUrl,
  redactProxyUrl,
  resolveNextReleaseProxyUrl,
} from './releases/httpClientTypes.js'
import { restrictFileToCurrentUser } from './shared/winAcl.js'
import { BrokerTailnetPolicyService, type BrokerHeadscaleClient } from './tailnet/index.js'
import { createUpdater } from './updater.js'
import { WindowsPtyHostServer, type PtyProcessLike } from './win/ptyHost.js'
import { WorkspaceRuntime } from './workspace/runtime.js'

describe('Batch 6 Broker & Windows hardening fixes', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('P1-7: only attaches GitHub release token on trusted HTTPS origins and redacts proxy credentials', async () => {
    expect(isTrustedDirectReleaseTokenUrl('https://api.github.com/repos/org/repo/releases/assets/1')).toBe(true)
    expect(isTrustedDirectReleaseTokenUrl('https://github.com/org/repo/releases/download/v1/a.tgz')).toBe(true)
    expect(isTrustedDirectReleaseTokenUrl('http://api.github.com/repos/org/repo/releases/assets/1')).toBe(false)
    expect(isTrustedDirectReleaseTokenUrl('https://evil.example/assets/1')).toBe(false)
    expect(
      isTrustedDirectReleaseTokenUrl(
        'https://ghe.corp.internal/api/v3/repos/org/repo/releases/assets/1',
        'https://ghe.corp.internal/api/v3',
      ),
    ).toBe(true)
    expect(
      isTrustedDirectReleaseTokenUrl(
        'https://api.github.com/repos/org/repo/releases/assets/1',
        'https://ghe.corp.internal/api/v3',
      ),
    ).toBe(false)

    expect(redactProxyUrl('http://alice:s3cr3t@127.0.0.1:8888')).toBe('http://alice:***@127.0.0.1:8888')
    expect(redactProxyUrl('socks5://tokenonly@127.0.0.1:1080')).toBe('socks5://***@127.0.0.1:1080')
    expect(redactProxyUrl('http://127.0.0.1:8888')).toBe('http://127.0.0.1:8888')
    expect(
      resolveNextReleaseProxyUrl('http://alice:***@127.0.0.1:8888', 'http://alice:s3cr3t@127.0.0.1:8888'),
    ).toEqual({ nextProxyUrl: 'http://alice:s3cr3t@127.0.0.1:8888', changed: false })

    // Verify updater.startDirect never sends Authorization to plaintext HTTP or untrusted HTTPS origins
    const root = mkdtempSync(join(tmpdir(), 'starhive-upd-tok-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, 'releases', 'broker-0.1.0'), { recursive: true })
    switchCurrent({ root, to: 'releases/broker-0.1.0', txnId: 'init-1' })
    const seenAuthHeaders: Array<{ url: string; auth: string | undefined }> = []
    const failed = new Promise<void>(resolve => {
      const updater = createUpdater({
        root,
        gatewayUrl: '',
        credentials: { deviceId: 'd1', deviceSecret: 's1' },
        getDirectReleaseToken: () => 'ghp_top_secret_token',
        fetchImpl: async (input, init) => {
          const h = new Headers(init?.headers)
          seenAuthHeaders.push({ url: String(input), auth: h.get('authorization') ?? undefined })
          return new Response('nope', { status: 404 })
        },
        send: {
          progress: () => {},
          failed: () => resolve(),
        },
        exec: { activeCount: () => 0, killAll: () => {} },
        terminal: { closeAll: () => {} },
      })
      updater.startDirect({
        updateId: 'u-sec-1',
        version: '0.99.0',
        tgzUrl: 'http://127.0.0.1:9999/a.tgz',
        manifestUrl: 'https://evil.example/a.manifest.json',
        sigUrl: 'https://evil.example/a.manifest.sig',
      })
    })
    await failed
    expect(seenAuthHeaders.length).toBeGreaterThan(0)
    for (const item of seenAuthHeaders) {
      expect(item.auth).toBeUndefined()
    }
  })

  it('P2-15: workspace.exportMember over LocalControlServer mutates live WorkspaceRuntime so later writes do not drop the member', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-export-live-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime } = WorkspaceRuntime.initRoot({
      root,
      label: 'root-node',
      webPassphrase: 'passphrase-strong-1234',
    })
    const outPath = join(root, 'member-bundle.json')
    const control = new LocalControlServer({
      root,
      handler: (action, params) =>
        dispatchBrokerControlAction(action, params, {
          deviceId: runtime.deviceId,
          zeroHub: true,
          peerPort: 8445,
          activePeers: 0,
          directoryEpoch: 1,
          hasCert: true,
          hasTailnetAdmin: false,
          workspace: runtime,
          webController: null,
          localWebService: null,
        }),
    })
    await control.listen()
    cleanups.push(() => control.close())

    const res = await sendControlCommand<{ deviceId: string; outPath: string }>(
      root,
      'workspace.exportMember',
      { deviceId: 'dev-live-member', label: 'Live Member', role: 'untrusted', outPath },
    )
    expect(res.deviceId).toBe('dev-live-member')
    expect(existsSync(outPath)).toBe(true)

    // Subsequent in-memory write by running Broker must retain the newly exported member
    await runtime.putConfig('test.after_export', { ok: true })
    const reloaded = WorkspaceRuntime.load({ root })
    expect(reloaded?.store.getSnapshot().ns1.members['dev-live-member']).toBeDefined()
  })

  it('P2-15: fsWatcherAndUploads aborts in-flight watch/writeBegin on concurrent reset without leaking handles or temp files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-fs-race-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const targetFile = join(dir, 'sample.txt')
    writeFileSync(targetFile, 'hello', 'utf8')

    let releaseWatchGate!: () => void
    const watchGate = new Promise<void>(resolve => {
      releaseWatchGate = resolve
    })
    const watchCtrl = createFsWatchController({
      resolvePath: p => p,
      assertPathAllowed: async () => {
        await watchGate
      },
      send: () => {},
      watchDebounceMs: 20,
      maxWatches: 8,
      logger: silentLogger,
    })

    const watchPromise = watchCtrl.watch({ path: targetFile })
    watchCtrl.reset()
    releaseWatchGate()
    await expect(watchPromise).rejects.toThrow(/会话已关闭/)
    expect(watchCtrl.activeCount()).toBe(0)

    let releaseUploadGate!: () => void
    const uploadGate = new Promise<void>(resolve => {
      releaseUploadGate = resolve
    })
    const uploadCtrl = createFsUploadController({
      resolvePath: p => p,
      assertPathAllowed: async () => {
        await uploadGate
      },
      uploadTtlMs: 5_000,
      maxUploads: 4,
      logger: silentLogger,
    })
    const uploadPromise = uploadCtrl.writeBegin({
      path: join(dir, 'new.txt'),
      size: 5,
      baseSha256: null,
    })
    await uploadCtrl.reset()
    releaseUploadGate()
    await expect(uploadPromise).rejects.toThrow(/会话已关闭/)
    expect(uploadCtrl.activeCount()).toBe(0)
    expect(readdirSync(dir).filter(f => f.startsWith('.starhive-upload-'))).toEqual([])
  })

  it('P2-15: BrokerTailnetPolicyService serializes concurrent publish calls without duplicate revisions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-policy-serial-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime } = WorkspaceRuntime.initRoot({
      root,
      label: 'root-node',
      webPassphrase: 'passphrase-strong-1234',
    })

    let storedPolicy = JSON.stringify({ groups: {}, acls: [] })
    const setPolicy = vi.fn(async (policy: string) => {
      await new Promise(r => setTimeout(r, 25))
      storedPolicy = policy
    })
    const fakeClient = {
      user: 'starhive',
      getPolicy: vi.fn(async () => ({ policy: storedPolicy, updatedAt: new Date().toISOString() })),
      checkPolicy: vi.fn(async () => ({ ok: true })),
      setPolicy,
      listNodes: vi.fn(async () => []),
      setNodeTags: vi.fn(async () => undefined),
      approveNodeRoutes: vi.fn(async () => undefined),
    } as unknown as BrokerHeadscaleClient

    const svc = new BrokerTailnetPolicyService({
      root,
      selfDeviceId: runtime.deviceId,
      hostname: 'root-node',
      client: fakeClient,
      listDevices: () => [],
      workspace: runtime,
      logger: silentLogger,
    })

    const initial = await svc.getState()
    const [r1, r2] = await Promise.all([
      svc.publish({ model: initial.model, message: 'first', forceOverrideDrift: true }, runtime.deviceId),
      svc.publish({ model: initial.model, message: 'second', forceOverrideDrift: true }, runtime.deviceId),
    ])

    expect([r1.revision, r2.revision]).toEqual([1, 2])
    const history = r2.state.history.map(r => r.revision)
    expect(history).toEqual([2, 1])
  })

  it('P2-16: PtyHostServer disposes PTY listeners and clears ring buffer on exit, and restrictFileToCurrentUser invokes icacls on win32', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-pty-dispose-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const cwd = join(root, 'work')
    mkdirSync(cwd, { recursive: true })

    let dataDisposed = 0
    let exitDisposed = 0
    const callbacks: {
      data?: (d: string) => void
      exit?: (e: { exitCode: number }) => void
    } = {}
    const fakePty: PtyProcessLike = {
      pid: 9001,
      write: () => {},
      resize: () => {},
      kill: () => {},
      onData: cb => {
        callbacks.data = cb
        return { dispose: () => { dataDisposed += 1 } }
      },
      onExit: cb => {
        callbacks.exit = cb
        return { dispose: () => { exitDisposed += 1 } }
      },
    }

    const host = new WindowsPtyHostServer({
      endpoint: join(root, 'state', 'pty-host.sock'),
      platform: 'linux',
      spawnPty: () => fakePty,
    })
    await host.listen()
    cleanups.push(() => host.close(true))

    const sessionsMap = (host as unknown as { sessions: Map<string, { ring: Buffer }> }).sessions
    const handleAction = (
      host as unknown as {
        handleAction: (s: unknown, a: string, p: Record<string, unknown>) => unknown
      }
    ).handleAction.bind(host)
    handleAction(null, 'create', { name: 's1', cwd })
    const entry = sessionsMap.get('s1')!
    callbacks.data?.('hello world')
    expect(entry.ring.byteLength).toBeGreaterThan(0)

    callbacks.exit?.({ exitCode: 0 })
    expect(dataDisposed).toBe(1)
    expect(exitDisposed).toBe(1)
    expect(entry.ring.byteLength).toBe(0)
    expect(sessionsMap.has('s1')).toBe(false)

    // Verify Windows NTFS ACL hardening helper
    const execMock = vi.fn()
    expect(restrictFileToCurrentUser('C:\\starhive\\state\\pty-host.endpoint.json', { platform: 'linux', execFile: execMock })).toBe(false)
    expect(execMock).not.toHaveBeenCalled()

    expect(
      restrictFileToCurrentUser('C:\\starhive\\state\\pty-host.endpoint.json', {
        platform: 'win32',
        username: 'alice',
        execFile: execMock,
      }),
    ).toBe(true)
    expect(execMock).toHaveBeenCalledWith(
      'icacls',
      [
        'C:\\starhive\\state\\pty-host.endpoint.json',
        '/inheritance:r',
        '/grant:r',
        'alice:(R,W)',
        '/grant:r',
        '*S-1-5-18:(F)',
        '/grant:r',
        '*S-1-5-32-544:(F)',
      ],
      expect.objectContaining({ stdio: 'ignore', windowsHide: true }),
    )
  })
})
