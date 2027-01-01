import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import { silentLogger } from '../log.js'
import type { BrokerDirectReleaseService } from '../releases/index.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { ensureWorkspaceSelfSignedTls } from '../workspace/tls.js'
import { LocalWebService } from './localWeb.js'
import { buildPairingEndpoints } from './localWebHelpers.js'
import { DeviceRuntime } from './peerSession.js'

describe('LocalWebService ephemeral fallback, loopback binding check & concurrency mutex', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  function makeService(opts: {
    root: string
    initialConfig?: { enabled?: boolean; bind?: 'loopback' | 'tailnet'; port?: number }
    persistedConfig?: { enabled: boolean; bind: 'loopback' | 'tailnet'; port: number }
    directReleases?: BrokerDirectReleaseService
    getTailnetIp?: () => string | undefined
    getLanIps?: () => readonly string[]
    getPeerPort?: () => number
    resolvePeerEndpoint?: (entry: import('@starhive/protocol').PeerDirectoryEntry) => { host: string; port: number } | null
  }) {
    const webDir = join(opts.root, 'web')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    if (opts.persistedConfig !== undefined) {
      mkdirSync(join(opts.root, 'state'), { recursive: true })
      writeFileSync(
        join(opts.root, 'state', 'node-config.json'),
        JSON.stringify({ version: 1, web: opts.persistedConfig }, null, 2),
      )
    }

    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root: opts.root,
      label: 'localweb-test',
      webPassphrase: 'test-passphrase-12345',
      logger: silentLogger,
    })
    ws.ensureTlsMaterial('127.0.0.1')

    const runtime = new DeviceRuntime({
      deviceId: ws.deviceId,
      home: opts.root,
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: true,
      tmux: {} as never,
      git: {} as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      systemEngines: null,
      agentConfig: null,
      updater: null,
      projects: null,
      localUsage: null,
    })

    const svc = new LocalWebService({
      root: opts.root,
      selfDeviceId: ws.deviceId,
      version: '0.28.0',
      webDir,
      runtime,
      workspace: ws,
      getSelfSummary: () => ({
        deviceId: ws.deviceId,
        hostname: 'localweb-test',
        os: 'linux',
        arch: 'x64',
        version: '0.28.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
      }),
      ...(opts.initialConfig !== undefined ? { initialConfig: opts.initialConfig } : {}),
      ...(opts.directReleases !== undefined ? { directReleases: opts.directReleases } : {}),
      ...(opts.getTailnetIp !== undefined ? { getTailnetIp: opts.getTailnetIp } : {}),
      ...(opts.getLanIps !== undefined ? { getLanIps: opts.getLanIps } : {}),
      ...(opts.getPeerPort !== undefined ? { getPeerPort: opts.getPeerPort } : {}),
      ...(opts.resolvePeerEndpoint !== undefined ? { resolvePeerEndpoint: opts.resolvePeerEndpoint } : {}),
      logger: silentLogger,
    })
    cleanups.push(() => svc.close())
    return { svc, ws }
  }

  async function occupyLoopbackPort(): Promise<number> {
    const blocker = createNetServer()
    await new Promise<void>(r => blocker.listen(0, '127.0.0.1', r))
    cleanups.push(() => new Promise<void>(r => blocker.close(() => r())))
    return (blocker.address() as { port: number }).port
  }

  it('falls back to runtime ephemeral loopback port on EADDRINUSE during attachDesktopLocal without overwriting node-config.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-eaddrinuse-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const occupiedPort = await occupyLoopbackPort()

    const persisted = { enabled: false, bind: 'tailnet' as const, port: occupiedPort }
    const { svc } = makeService({ root, persistedConfig: persisted })

    const attach = await svc.attachDesktopLocal()
    const parsedUrl = new URL(attach.url)
    expect(parsedUrl.hostname).toBe('127.0.0.1')
    expect(Number(parsedUrl.port)).toBeGreaterThan(0)
    expect(Number(parsedUrl.port)).not.toBe(occupiedPort)

    // Persisted node-config.json must preserve original bind='tailnet' and configured port!
    const onDisk = JSON.parse(readFileSync(join(root, 'state', 'node-config.json'), 'utf8')) as {
      web: { enabled: boolean; bind: string; port: number }
    }
    expect(onDisk.web).toEqual(persisted)
  })

  it('startIfEnabled safely falls back to ephemeral loopback port on EADDRINUSE without overwriting node-config.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-start-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const occupiedPort = await occupyLoopbackPort()

    const persisted = { enabled: true, bind: 'tailnet' as const, port: occupiedPort }
    const { svc } = makeService({ root, persistedConfig: persisted })

    await svc.startIfEnabled()
    expect(svc.isRunning).toBe(true)
    expect(svc.activePort).toBeGreaterThan(0)
    expect(svc.activePort).not.toBe(occupiedPort)

    const onDisk = JSON.parse(readFileSync(join(root, 'state', 'node-config.json'), 'utf8')) as {
      web: { enabled: boolean; bind: string; port: number }
    }
    expect(onDisk.web).toEqual(persisted)
  })

  it('detects missing 127.0.0.1 in boundHosts during attachDesktopLocal and recovers with loopback binding', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-partial-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    // Pick a free ephemeral port and release it so persistedConfig passes nodeWebConfigSchema (port >= 1)
    const probe = createNetServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const freePort = (probe.address() as { port: number }).port
    await new Promise<void>(r => probe.close(() => r()))

    const persisted = { enabled: true, bind: 'tailnet' as const, port: freePort }
    const { svc } = makeService({ root, persistedConfig: persisted })
    await svc.startIfEnabled()
    expect(svc.isRunning).toBe(true)

    // Simulate a partial bind where only a non-loopback host succeeded (127.0.0.1 missing from boundHosts)
    ;(svc as unknown as { boundHosts: string[] }).boundHosts = ['100.64.0.99']
    const attach = await svc.attachDesktopLocal()
    expect(attach.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
    expect((svc as unknown as { boundHosts: string[] }).boundHosts).toContain('127.0.0.1')
    const onDisk = JSON.parse(readFileSync(join(root, 'state', 'node-config.json'), 'utf8')) as {
      web: { enabled: boolean; bind: string; port: number }
    }
    expect(onDisk.web.bind).toBe('tailnet')
  })

  it('serializes concurrent setConfig and attachDesktopLocal calls via mutex without leaving inconsistent state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-mutex-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { svc } = makeService({ root, initialConfig: { enabled: false, bind: 'loopback', port: 0 } })

    const [r1, r2, r3] = await Promise.all([
      svc.setConfig({ enabled: true, bind: 'loopback', port: 0 }),
      svc.attachDesktopLocal(),
      svc.setConfig({ enabled: true, bind: 'loopback', port: 0 }),
    ])
    expect(r1.urls.length).toBeGreaterThan(0)
    expect(r2.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
    expect(r3.urls.length).toBeGreaterThan(0)
    expect(svc.isRunning).toBe(true)
  })

  it('persists device rename via PATCH /api/devices/:id in Zero-Hub NS2 and restores system hostname on reset', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-rename-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { svc, ws } = makeService({ root, initialConfig: { enabled: false, bind: 'loopback', port: 0 } })
    const attach = await svc.attachDesktopLocal()
    const baseUrl = new URL(attach.url)

    const sendHttpsJson = (opts: {
      method: string
      path: string
      headers?: Record<string, string>
      body?: unknown
    }): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: unknown }> =>
      new Promise((resolveReq, rejectReq) => {
        const raw = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body), 'utf8')
        const req = httpsRequest(
          {
            hostname: baseUrl.hostname,
            port: Number(baseUrl.port),
            method: opts.method,
            path: opts.path,
            rejectUnauthorized: false,
            headers: {
              origin: attach.url,
              ...(raw !== undefined
                ? { 'content-type': 'application/json', 'content-length': String(raw.byteLength) }
                : {}),
              ...(opts.headers ?? {}),
            },
          },
          res => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8')
              resolveReq({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: text.length > 0 ? (JSON.parse(text) as unknown) : undefined,
              })
            })
          },
        )
        req.on('error', rejectReq)
        if (raw !== undefined) req.write(raw)
        req.end()
      })

    const loginRes = await sendHttpsJson({
      method: 'POST',
      path: '/api/login/ticket',
      body: { ticket: attach.ticket },
    })
    expect(loginRes.status).toBe(200)
    const setCookies = loginRes.headers['set-cookie']
    const firstCookie = Array.isArray(setCookies) ? (setCookies[0] ?? '') : (setCookies ?? '')
    const cookie = firstCookie.split(';')[0] ?? ''

    // 1. Rename self device via PATCH /api/devices/:id
    const renameRes = await sendHttpsJson({
      method: 'PATCH',
      path: `/api/devices/${encodeURIComponent(ws.deviceId)}`,
      headers: { cookie, 'x-starhive-features': 'engines.v1,engines.v2,mesh.v1' },
      body: { name: '开发主机 A' },
    })
    expect(renameRes.status).toBe(200)
    expect(renameRes.body).toMatchObject({
      device: { deviceId: ws.deviceId, hostname: '开发主机 A' },
      systemHostname: 'localweb-test',
      customName: '开发主机 A',
    })
    expect(ws.getDeviceCustomName(ws.deviceId)).toBe('开发主机 A')
    expect(ws.toPeerDirectoryDocument().devices[0]?.hostname).toBe('开发主机 A')

    // 2. GET /api/devices reflects renamed hostname
    const listRes = await sendHttpsJson({
      method: 'GET',
      path: '/api/devices',
      headers: { cookie, 'x-starhive-features': 'engines.v1,engines.v2,mesh.v1' },
    })
    expect(listRes.status).toBe(200)
    expect(listRes.body).toMatchObject({
      devices: [{ deviceId: ws.deviceId, hostname: '开发主机 A' }],
    })

    // 3. Reset to default system hostname with null
    const resetRes = await sendHttpsJson({
      method: 'PATCH',
      path: `/api/devices/${encodeURIComponent(ws.deviceId)}`,
      headers: { cookie, 'x-starhive-features': 'engines.v1,engines.v2,mesh.v1' },
      body: { name: null },
    })
    expect(resetRes.status).toBe(200)
    expect(resetRes.body).toMatchObject({
      device: { deviceId: ws.deviceId, hostname: 'localweb-test' },
      systemHostname: 'localweb-test',
      customName: null,
    })
    expect(ws.getDeviceCustomName(ws.deviceId)).toBeUndefined()
    expect(ws.toPeerDirectoryDocument().devices[0]?.hostname).toBe('localweb-test')
  })

  it('rolls back and restarts previous local web listener when switching to an occupied port fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-rollback-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const occupiedPort = await occupyLoopbackPort()
    const probe = createNetServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const initialPort = (probe.address() as { port: number }).port
    await new Promise<void>(r => probe.close(() => r()))

    const { svc } = makeService({
      root,
      persistedConfig: { enabled: true, bind: 'loopback', port: initialPort },
    })
    await svc.startIfEnabled()
    expect(svc.isRunning).toBe(true)
    expect(svc.activePort).toBe(initialPort)

    await expect(svc.setConfig({ enabled: true, bind: 'loopback', port: occupiedPort })).rejects.toThrow()
    expect(svc.isRunning).toBe(true)
    expect(svc.activePort).toBe(initialPort)
    expect(svc.getConfig().config.port).toBe(initialPort)
  })

  it('only reconciles remote peer versions on onPeerInfoRefreshed, not on stale ws.open onDeviceChanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-reconcile-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const reconcileDeviceVersion = vi.fn().mockReturnValue([])
    const directReleases = {
      reconcileDeviceVersion,
      addSyncListener: () => () => undefined,
      listUpdates: () => [],
      getUpdateAvailable: () => undefined,
    } as unknown as BrokerDirectReleaseService

    const { svc, ws } = makeService({ root, directReleases })
    const poolCallbacks = (
      svc.peerPool as unknown as {
        callbacks: {
          onDeviceChanged: (summary: {
            deviceId: string
            hostname: string
            os: 'linux'
            arch: 'x64'
            version: string
            status: 'online'
            lastSeenAt: string
          }) => void
          onPeerInfoRefreshed?: (summary: {
            deviceId: string
            hostname: string
            os: 'linux'
            arch: 'x64'
            version: string
            status: 'online'
            lastSeenAt: string
          }) => void
        }
      }
    ).callbacks

    const remoteStale = {
      deviceId: 'remote-peer-1',
      hostname: 'peer-1',
      os: 'linux' as const,
      arch: 'x64' as const,
      version: '0.54.3',
      status: 'online' as const,
      lastSeenAt: new Date().toISOString(),
    }
    poolCallbacks.onDeviceChanged(remoteStale)
    expect(reconcileDeviceVersion).not.toHaveBeenCalled()

    const remoteRefreshed = { ...remoteStale, version: '0.55.0' }
    poolCallbacks.onPeerInfoRefreshed?.(remoteRefreshed)
    expect(reconcileDeviceVersion).toHaveBeenCalledTimes(1)
    expect(reconcileDeviceVersion).toHaveBeenCalledWith('remote-peer-1', '0.55.0')

    poolCallbacks.onDeviceChanged({
      ...remoteStale,
      deviceId: ws.deviceId,
      version: '0.55.0',
    })
    expect(reconcileDeviceVersion).toHaveBeenCalledTimes(2)
    expect(reconcileDeviceVersion).toHaveBeenLastCalledWith(ws.deviceId, '0.55.0')
  })

  it('syncTailnetIp only reconciles hosts when bind === tailnet and not in ephemeralFallback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-synctailnet-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { svc } = makeService({ root })
    await svc.setConfig({ enabled: true, bind: 'loopback', port: 0 })
    const innerServer = (svc as unknown as { server: { reconcileHosts: (h: readonly string[]) => Promise<unknown> } }).server
    const loopbackSpy = vi.spyOn(innerServer, 'reconcileHosts')
    await svc.syncTailnetIp('100.64.0.6')
    expect(loopbackSpy).not.toHaveBeenCalled()

    await svc.setConfig({ enabled: true, bind: 'tailnet', port: 0 })
    const tailnetServer = (svc as unknown as { server: { reconcileHosts: (h: readonly string[]) => Promise<{ port: number; bound: string[]; pending: string[]; added: string[]; removed: string[] }> } }).server
    const reconcileSpy = vi.spyOn(tailnetServer, 'reconcileHosts').mockResolvedValue({
      port: svc.activePort,
      bound: ['127.0.0.1', '100.64.0.6'],
      pending: [],
      added: ['100.64.0.6'],
      removed: [],
    })
    await svc.syncTailnetIp('100.64.0.6')
    expect(reconcileSpy).toHaveBeenCalledWith(expect.arrayContaining(['127.0.0.1', '100.64.0.6']))
    expect(svc.getConfig().urls).toContain(`https://100.64.0.6:${svc.activePort}`)
  })

  it('resolvePairingAdvertiseInfo omits 127.0.0.1 when Tailnet or LAN IP is present and populates lanEndpoints', () => {
    const rootWithTailnet = mkdtempSync(join(tmpdir(), 'starhive-localweb-pair-tailnet-'))
    cleanups.push(() => rmSync(rootWithTailnet, { recursive: true, force: true }))
    const { svc: svcWithTailnet } = makeService({
      root: rootWithTailnet,
      getTailnetIp: () => '100.64.0.42',
      getLanIps: () => ['192.168.1.55', '127.0.0.1'],
      getPeerPort: () => 8445,
    })
    const infoWithTailnet = (
      svcWithTailnet as unknown as {
        resolvePairingAdvertiseInfo: () => {
          endpoints: Array<{ host: string; port: number }>
          lanEndpoints?: Array<{ host: string; port: number }>
        } | undefined
      }
    ).resolvePairingAdvertiseInfo()
    expect(infoWithTailnet?.endpoints).toEqual([{ host: '100.64.0.42', port: 8445 }])
    expect(infoWithTailnet?.lanEndpoints).toEqual([{ host: '192.168.1.55', port: 8445 }])

    const rootLanOnly = mkdtempSync(join(tmpdir(), 'starhive-localweb-pair-lan-'))
    cleanups.push(() => rmSync(rootLanOnly, { recursive: true, force: true }))
    const { svc: svcLanOnly } = makeService({
      root: rootLanOnly,
      getTailnetIp: () => undefined,
      getLanIps: () => ['192.168.1.66'],
      getPeerPort: () => 8445,
    })
    const infoLanOnly = (
      svcLanOnly as unknown as {
        resolvePairingAdvertiseInfo: () => {
          endpoints: Array<{ host: string; port: number }>
          lanEndpoints?: Array<{ host: string; port: number }>
        } | undefined
      }
    ).resolvePairingAdvertiseInfo()
    expect(infoLanOnly?.endpoints).toEqual([])
    expect(infoLanOnly?.lanEndpoints).toEqual([{ host: '192.168.1.66', port: 8445 }])

    const rootLoopbackOnly = mkdtempSync(join(tmpdir(), 'starhive-localweb-pair-loopback-'))
    cleanups.push(() => rmSync(rootLoopbackOnly, { recursive: true, force: true }))
    const { svc: svcLoopbackOnly } = makeService({
      root: rootLoopbackOnly,
      getTailnetIp: () => undefined,
      getLanIps: () => [],
      getPeerPort: () => 8445,
    })
    const infoLoopbackOnly = (
      svcLoopbackOnly as unknown as {
        resolvePairingAdvertiseInfo: () => {
          endpoints: Array<{ host: string; port: number }>
          lanEndpoints?: Array<{ host: string; port: number }>
        } | undefined
      }
    ).resolvePairingAdvertiseInfo()
    expect(infoLoopbackOnly?.endpoints).toEqual([{ host: '127.0.0.1', port: 8445 }])
    expect(infoLoopbackOnly?.lanEndpoints).toBeUndefined()
  })

  it('filters lanEndpoints by active peerBoundHosts and preserves all LAN IPs for wildcard binds', () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-pair-bound-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { svc } = makeService({
      root,
      getTailnetIp: () => '100.64.0.42',
      getLanIps: () => ['192.168.1.55', '10.0.0.8'],
      getPeerPort: () => 8445,
    })
    const getInfo = () =>
      (
        svc as unknown as {
          resolvePairingAdvertiseInfo: () => {
            endpoints: Array<{ host: string; port: number }>
            lanEndpoints?: Array<{ host: string; port: number }>
          } | undefined
        }
      ).resolvePairingAdvertiseInfo()

    // PeerServer only bound to loopback + Tailnet IP -> unbound LAN IPs are filtered out
    svc.setPeerPort(8445, ['127.0.0.1', '100.64.0.42'])
    expect(getInfo()?.endpoints).toEqual([{ host: '100.64.0.42', port: 8445 }])
    expect(getInfo()?.lanEndpoints).toBeUndefined()

    // PeerServer explicitly bound to one LAN IP -> only that LAN IP is advertised
    svc.setPeerPort(8445, ['127.0.0.1', '100.64.0.42', '192.168.1.55'])
    expect(getInfo()?.lanEndpoints).toEqual([{ host: '192.168.1.55', port: 8445 }])

    // Wildcard IPv4 / IPv6 bindings preserve all LAN IPs
    svc.setPeerPort(8445, ['0.0.0.0'])
    expect(getInfo()?.lanEndpoints).toEqual([
      { host: '192.168.1.55', port: 8445 },
      { host: '10.0.0.8', port: 8445 },
    ])

    svc.setPeerPort(8445, ['::'])
    expect(getInfo()?.lanEndpoints).toEqual([
      { host: '192.168.1.55', port: 8445 },
      { host: '10.0.0.8', port: 8445 },
    ])
  })

  it('buildPairingEndpoints filters Tailnet, link-local, loopback and wildcard IPs out of lanEndpoints', () => {
    const res = buildPairingEndpoints({
      lanIps: [
        '127.0.0.1',
        '100.64.0.9',
        'fd7a:115c:a1e0::2',
        '169.254.1.1',
        'fe80::1',
        '0.0.0.0',
        '::',
        '192.168.1.55',
      ],
      peerPort: 8445,
      webPort: 8443,
      boundHosts: ['192.168.1.55', '100.64.0.9'],
    })
    expect(res.endpoints).toEqual([])
    expect(res.lanEndpoints).toEqual([{ host: '192.168.1.55', port: 8445, webPort: 8443 }])
  })

  it('createAutoUpdateTransport().listRemoteOnlineSummaries excludes peers until /peer/info completes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-autoupdate-gate-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const peerIdentity = generateDeviceIdentity('dev_remote_gate')
    const peerTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(root, 'peer-tls'),
      identity: peerIdentity,
      persistKey: false,
    })

    let releasePeerInfo: (() => void) | null = null
    const infoGate = new Promise<void>(resolve => { releasePeerInfo = resolve })
    const server = createHttpsServer(
      { key: peerTls.keyPem, cert: peerTls.certPem, requestCert: true, rejectUnauthorized: false },
      async (req, res) => {
        if (req.url === '/peer/info') {
          await infoGate
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            device: {
              deviceId: peerIdentity.deviceId,
              hostname: 'remote-peer',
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
      },
    )
    const wss = new WebSocketServer({ server, path: '/ws/peer' })
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate()
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const peerPort = (server.address() as { port: number }).port

    const { svc, ws } = makeService({
      root,
      resolvePeerEndpoint: () => ({ host: '127.0.0.1', port: peerPort }),
    })
    await ws.approveDevice({
      deviceId: peerIdentity.deviceId,
      signPubKey: peerIdentity.sign.pubKey,
      boxPubKey: peerIdentity.box.pubKey,
      role: 'member',
      label: 'remote-peer',
    })
    svc.onDirectoryUpdated({
      ...ws.toPeerDirectoryDocument(),
      devices: [
        {
          deviceId: peerIdentity.deviceId,
          hostname: 'remote-peer',
          os: 'linux',
          arch: 'x64',
          version: '0.166.1',
          peerPort,
          webEnabled: false,
          features: ['mesh.v1', 'workspace.v1'],
          caps: ['fs'],
          lastSeenAt: new Date().toISOString(),
        },
      ],
    })
    svc.peerPool.setActive(true)
    expect(await svc.peerPool.ensureConnected(peerIdentity.deviceId, 3_000)).toBe(true)

    const transport = svc.createAutoUpdateTransport()
    // ws.open 后、/peer/info 返回前：peerPool 已在线，但严禁把陈旧 NS4 版本 0.166.1 暴露给自动更新评估
    expect(svc.peerPool.isOnline(peerIdentity.deviceId)).toBe(true)
    expect(svc.peerPool.isInfoRefreshed(peerIdentity.deviceId)).toBe(false)
    expect(transport.listRemoteOnlineSummaries()).toEqual([])

    // 放行 /peer/info 返回真实版本 0.198.5 后立即可见
    releasePeerInfo!()
    await vi.waitFor(() => expect(svc.peerPool.isInfoRefreshed(peerIdentity.deviceId)).toBe(true), { timeout: 2_000 })
    expect(transport.listRemoteOnlineSummaries()).toEqual([
      expect.objectContaining({
        deviceId: peerIdentity.deviceId,
        version: '0.198.5',
        status: 'online',
      }),
    ])
  })

  it('forwards remote peer bot.event (turn_end & state_board) through MtlsPeerPool to FcmWakeupSender', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-localweb-remote-fcm-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const peerIdentity = generateDeviceIdentity('dev_remote_fcm')
    const peerTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(root, 'peer-tls'),
      identity: peerIdentity,
      persistKey: false,
    })

    let remoteWs: import('ws').WebSocket | null = null
    const peerServer = createHttpsServer({
      cert: peerTls.certPem,
      key: peerTls.keyPem,
      requestCert: true,
      rejectUnauthorized: false,
    })
    peerServer.on('request', (req, res) => {
      if (req.url === '/peer/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            device: {
              deviceId: peerIdentity.deviceId,
              hostname: 'remote-bot-host',
              os: 'linux',
              arch: 'x64',
              version: '0.198.10',
              status: 'online',
              lastSeenAt: new Date().toISOString(),
              caps: ['fs', 'chat'],
              features: ['mesh.v1', 'workspace.v1', 'chat.v3', 'tasks.v1', 'hostAgent.v1', 'bot.v1'],
            },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    const wss = new WebSocketServer({ noServer: true })
    peerServer.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, ws => {
        remoteWs = ws
      })
    })
    await new Promise<void>(r => peerServer.listen(0, '127.0.0.1', r))
    const peerPort = (peerServer.address() as { port: number }).port
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>(r => wss.close(() => r()))
      await new Promise<void>(r => peerServer.close(() => r()))
    })

    const { svc, ws } = makeService({
      root,
      resolvePeerEndpoint: entry =>
        entry.deviceId === peerIdentity.deviceId ? { host: '127.0.0.1', port: peerPort } : null,
    })
    await ws.approveDevice({
      deviceId: peerIdentity.deviceId,
      signPubKey: peerIdentity.sign.pubKey,
      boxPubKey: peerIdentity.box.pubKey,
      role: 'member',
      label: 'remote-bot-host',
    })
    svc.onDirectoryUpdated({
      ...ws.toPeerDirectoryDocument(),
      devices: [
        {
          deviceId: peerIdentity.deviceId,
          hostname: 'remote-bot-host',
          os: 'linux',
          arch: 'x64',
          version: '0.198.10',
          peerPort,
          webEnabled: false,
          features: ['mesh.v1', 'workspace.v1'],
          caps: ['fs', 'chat'],
          lastSeenAt: new Date().toISOString(),
        },
      ],
    })
    svc.peerPool.setActive(true)
    expect(await svc.peerPool.ensureConnected(peerIdentity.deviceId, 3_000)).toBe(true)
    expect(remoteWs).not.toBeNull()

    const sender = (
      svc as unknown as { fcmWakeupSender: { notifyHighPriorityAttention: () => Promise<unknown> } | null }
    ).fcmWakeupSender
    expect(sender).not.toBeNull()
    const notifySpy = vi.spyOn(sender!, 'notifyHighPriorityAttention')

    // 1. 远端节点发来无 replyPreview 的静默 turn_end 与普通 text_delta -> 不触发 FCM 唤醒
    remoteWs!.send(JSON.stringify({ t: 'evt', op: 'bot.event', body: { botId: 'bot:remote', event: { type: 'text_delta', delta: 'hi' } } }))
    remoteWs!.send(JSON.stringify({ t: 'evt', op: 'bot.event', body: { botId: 'bot:remote', event: { type: 'turn_end' } } }))
    await new Promise(r => setTimeout(r, 40))
    expect(notifySpy).not.toHaveBeenCalled()

    // 2. 远端节点发来带有效 replyPreview 的 turn_end -> 立即触发入口节点 FcmWakeupSender
    remoteWs!.send(
      JSON.stringify({
        t: 'evt',
        op: 'bot.event',
        body: {
          botId: 'bot:remote',
          event: { type: 'turn_end', replyPreview: { seq: 9, origin: 'user', text: '远端 Bot 已回复' } },
        },
      }),
    )
    await vi.waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1), { timeout: 2_000 })

    // 3. 远端节点发来带 pendingDecisions 的 state_board -> 同样触发 FcmWakeupSender
    remoteWs!.send(
      JSON.stringify({
        t: 'evt',
        op: 'bot.event',
        body: {
          botId: 'bot:remote',
          event: {
            type: 'state_board',
            board: {
              generatedAt: new Date().toISOString(),
              scope: { kind: 'device' },
              activeTasks: [],
              pendingDecisions: [
                {
                  kind: 'question',
                  chatId: 'c-remote-1',
                  requestId: 'q-1',
                  projectPath: '/repo',
                  taskTitle: 'Remote Task',
                  summary: '需要确认',
                  createdAt: new Date().toISOString(),
                },
              ],
              enabledCronsCount: 0,
            },
          },
        },
      }),
    )
    await vi.waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(2), { timeout: 2_000 })

    // 4. 远端节点发来 agentConfig.applied（成功与失败）-> 桥接至 uiHub.agentConfigDeviceStatus
    const uiHub = (svc as unknown as { uiHub: { agentConfigDeviceStatus: (body: unknown) => void } }).uiHub
    const deviceStatusSpy = vi.spyOn(uiHub, 'agentConfigDeviceStatus')

    remoteWs!.send(
      JSON.stringify({
        t: 'evt',
        op: 'agentConfig.applied',
        body: { deliveryId: 'd-ok-1', rev: 7, ok: true },
      }),
    )
    await vi.waitFor(
      () =>
        expect(deviceStatusSpy).toHaveBeenCalledWith({
          deviceId: peerIdentity.deviceId,
          appliedRev: 7,
        }),
      { timeout: 2_000 },
    )

    remoteWs!.send(
      JSON.stringify({
        t: 'evt',
        op: 'agentConfig.applied',
        body: {
          deliveryId: 'd-fail-1',
          rev: 8,
          ok: false,
          error: { kind: 'engine', message: 'disk full' },
        },
      }),
    )
    await vi.waitFor(
      () =>
        expect(deviceStatusSpy).toHaveBeenCalledWith({
          deviceId: peerIdentity.deviceId,
          pendingRev: 8,
          error: { kind: 'engine', message: 'disk full' },
        }),
      { timeout: 2_000 },
    )

    // 5. 本机 LocalPeerSession 触发 agentConfig.applied -> 同样桥接至 uiHub.agentConfigDeviceStatus
    const localSession = (
      svc.peerRouter as unknown as {
        localSession: { sendEvent?: (op: string, body: unknown) => void }
        handleLocalEvent: (op: string, body: unknown) => void
      }
    )
    localSession.handleLocalEvent('agentConfig.applied', { deliveryId: 'd-local', rev: 9, ok: true })
    expect(deviceStatusSpy).toHaveBeenCalledWith({
      deviceId: ws.deviceId,
      appliedRev: 9,
    })
  })
})
