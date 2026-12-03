import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { LocalWebService } from './localWeb.js'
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
})
