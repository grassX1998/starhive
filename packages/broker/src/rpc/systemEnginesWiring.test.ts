import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { EngineStatusMap } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { silentLogger } from '../log.js'
import { startBrokerBackgroundServices, stopBrokerRuntime } from './clientLifecycle.js'
import { createBrokerServices, type BrokerServices } from './clientServices.js'
import { DEFAULT_TIMEOUTS } from './clientTypes.js'

const temps: string[] = []

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('systemEngines 生命周期与服务接线', () => {
  it('startBrokerBackgroundServices 与 stopBrokerRuntime 成对启停 systemEngines', async () => {
    const start = vi.fn()
    const stop = vi.fn()
    const services = {
      engines: { scan: vi.fn(async () => undefined) },
      systemEngines: { start, stop },
      engineLogin: { stopAll: vi.fn() },
      authProbe: null,
      taskMonitor: null,
      taskBridge: null,
      subtaskIpc: null,
      chat: null,
      hostAgent: null,
      botManager: null,
      missionRunner: null,
      cron: null,
      sudo: null,
      exec: { killAll: vi.fn(), activeCount: () => 0 },
      terminal: { closeAll: vi.fn() },
      usage: null,
      fs: { reset: vi.fn(async () => undefined) },
    } as unknown as BrokerServices

    startBrokerBackgroundServices(services, false, { probe: vi.fn(), clear: vi.fn() } as never, silentLogger)
    expect(start).toHaveBeenCalledTimes(1)

    await stopBrokerRuntime({
      services,
      transport: {
        clearReconnectTimer: vi.fn(),
        rejectPending: vi.fn(),
        closeGracefully: vi.fn(async () => undefined),
      } as never,
      heartbeat: { clear: vi.fn() } as never,
      tmuxProbe: { clear: vi.fn() } as never,
      workspace: null,
      localWebService: null,
      subtaskPeerPool: null,
      peerServer: null,
      controlServer: null,
      runtime: { closeAllSessions: vi.fn(async () => undefined) } as never,
      localUsage: null,
      execKillGraceMs: 50,
      logger: silentLogger,
    })
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('createBrokerServices 将 systemEngines.onStatus 接入 engines.setSystemStatus 并广播变更', async () => {
    const root = await tempDir('starhive-rpc-root-')
    const binDir = await tempDir('starhive-rpc-bin-')
    const fakeDsh = join(binDir, 'dsh')
    await writeFile(fakeDsh, '#!/bin/sh\necho "dsh 0.3.0-rc.3"\n', { mode: 0o755 })

    const fanouts: EngineStatusMap[] = []
    const sentEvents: Array<{ op: string; body: unknown }> = []
    const credentials = { gatewayUrl: 'http://127.0.0.1:0', deviceId: 'dev-1', deviceSecret: 'sec-1' }
    const services = createBrokerServices({
      options: {
        credentials,
        gatewayUrl: 'http://127.0.0.1:0',
        tmuxSocket: 'test-sock',
        version: '0.138.0',
      },
      credentials,
      gatewayUrl: 'http://127.0.0.1:0',
      timeouts: DEFAULT_TIMEOUTS,
      version: '0.138.0',
      os: process.platform,
      arch: process.arch,
      home: root,
      root,
      tmuxManaged: false,
      ca: null,
      toolsEnv: { HOME: root, PATH: `${binDir}:/usr/bin:/bin`, SHELL: '/bin/sh' },
      maxWsBufferedBytes: 1024 * 1024,
      logger: silentLogger,
      random: () => 0.5,
      scheduleTmuxProbe: () => undefined,
      hasFeature: feature => feature === 'engines.v1',
      getNegotiated: () => ['engines.v1'],
      getWsBufferedAmount: () => 0,
      sendBinary: () => undefined,
      sendEvent: (op, body) => {
        sentEvents.push({ op, body })
        return true
      },
      request: () => Promise.reject(new Error('unused')),
      onFanoutEnginesStatus: map => fanouts.push(map),
    })

    expect(services.systemEngines).not.toBeNull()
    expect(services.engines).not.toBeNull()

    const probed = await services.systemEngines!.probe('dsh')
    expect(probed).toEqual({
      status: { status: 'ready', activeVersion: '0.3.0-rc.3' },
      binPath: fakeDsh,
    })
    expect(services.engines!.statusOf('dsh')).toEqual({ status: 'ready', activeVersion: '0.3.0-rc.3' })
    expect(services.engines!.installed('dsh')).toEqual({ version: '0.3.0-rc.3', binPath: fakeDsh })
    expect(fanouts.some(map => map.dsh?.status === 'ready' && map.dsh?.activeVersion === '0.3.0-rc.3')).toBe(true)
    expect(sentEvents.some(evt => evt.op === 'engines.status')).toBe(true)

    services.systemEngines?.stop()
    services.authProbe?.stop()
  })
})
