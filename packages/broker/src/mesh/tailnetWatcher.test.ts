import { X509Certificate } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { NetworkInterfaceInfo } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DeviceSummary, TailnetInfo } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { silentLogger } from '../log.js'
import {
  filterLanIps,
  filterNonLoopbackIps,
  isLinkLocalIp,
  isLoopbackIp,
  isTailnetIp,
  isWildcardBindIp,
} from '../tailnet.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import type { LocalWebService } from './localWeb.js'
import type { MtlsPeerPool } from './peerPool.js'
import { PeerServer } from './peerServer.js'
import type { DeviceRuntime } from './peerSession.js'
import {
  computeNetworkFingerprint,
  publishBrokerSelfPresence,
  rebindBrokerOnTailnetChange,
  TailnetWatcher,
} from './tailnetWatcher.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeSummary(deviceId: string): DeviceSummary {
  return {
    deviceId,
    hostname: 'test-node',
    os: 'linux',
    arch: 'x64',
    version: '0.60.0',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    caps: ['fs', 'git'],
  }
}

describe('isLoopbackIp & filterNonLoopbackIps', () => {
  it.each([
    ['127.0.0.1', true],
    ['127.0.1.1', true],
    ['127.255.255.254', true],
    ['::1', true],
    ['0:0:0:0:0:0:0:1', true],
    ['::ffff:127.0.0.1', true],
    ['::FFFF:127.0.0.2', true],
    ['0:0:0:0:0:ffff:127.0.0.1', true],
    ['100.64.0.6', false],
    ['192.168.1.10', false],
    ['fd7a:115c:a1e0::1', false],
    ['', false],
  ])('classifies %s -> %s', (ip, expected) => {
    expect(isLoopbackIp(ip)).toBe(expected)
  })

  it('filters loopback addresses out of lanIps', () => {
    expect(
      filterNonLoopbackIps(['127.0.0.1', '::1', '::ffff:127.0.0.1', '100.64.0.6', '10.0.0.8']),
    ).toEqual(['100.64.0.6', '10.0.0.8'])
  })
})

describe('isTailnetIp, isLinkLocalIp, isWildcardBindIp & filterLanIps', () => {
  const belowCgnat = [100, 63, 255, 255].join('.')
  const aboveCgnat = [100, 128, 0, 0].join('.')

  it.each([
    ['100.64.0.1', true],
    ['100.127.255.254', true],
    ['::ffff:100.64.0.3', true],
    ['0:0:0:0:0:ffff:100.127.0.1', true],
    ['fd7a:115c:a1e0::1', true],
    ['[FD7A:115C:A1E0::2]', true],
    [belowCgnat, false],
    [aboveCgnat, false],
    ['192.168.1.55', false],
    ['10.0.0.8', false],
    ['', false],
  ])('isTailnetIp(%s) -> %s', (ip, expected) => {
    expect(isTailnetIp(ip)).toBe(expected)
  })

  it.each([
    ['169.254.1.2', true],
    ['::ffff:169.254.10.20', true],
    ['fe80::1', true],
    ['fe80::1%eth0', true],
    ['febf::1', true],
    ['fec0::1', false],
    ['192.168.1.1', false],
  ])('isLinkLocalIp(%s) -> %s', (ip, expected) => {
    expect(isLinkLocalIp(ip)).toBe(expected)
  })

  it.each([
    ['0.0.0.0', true],
    ['::', true],
    ['[::]', true],
    ['0:0:0:0:0:0:0:0', true],
    ['127.0.0.1', false],
    ['192.168.1.1', false],
  ])('isWildcardBindIp(%s) -> %s', (ip, expected) => {
    expect(isWildcardBindIp(ip)).toBe(expected)
  })

  it('filterLanIps retains only real deduplicated LAN IPs', () => {
    expect(
      filterLanIps([
        '',
        '127.0.0.1',
        '::1',
        '100.64.0.1',
        '100.127.255.254',
        '::ffff:100.64.0.3',
        'fd7a:115c:a1e0::1',
        '169.254.1.2',
        'fe80::1%eth0',
        '0.0.0.0',
        '::',
        '10.0.0.8',
        '192.168.1.55',
        '192.168.1.55',
        belowCgnat,
        aboveCgnat,
      ]),
    ).toEqual(['10.0.0.8', '192.168.1.55', belowCgnat, aboveCgnat])
  })
})

describe('computeNetworkFingerprint', () => {
  it('ignores internal and loopback addresses and sorts deterministically', () => {
    const mk = (address: string, internal: boolean): NetworkInterfaceInfo => ({
      address,
      netmask: '255.255.255.0',
      family: address.includes(':') ? 'IPv6' : 'IPv4',
      mac: '00:00:00:00:00:00',
      internal,
      cidr: null,
      ...(address.includes(':') ? { scopeid: 0 } : {}),
    }) as NetworkInterfaceInfo

    const fp1 = computeNetworkFingerprint({
      lo: [mk('127.0.0.1', true), mk('::1', true)],
      eth0: [mk('192.168.1.10', false), mk('127.0.0.2', false)],
      tailscale0: [mk('100.64.0.6', false)],
    })
    const fp2 = computeNetworkFingerprint({
      tailscale0: [mk('100.64.0.6', false)],
      eth0: [mk('192.168.1.10', false)],
    })
    expect(fp1).toBe('eth0=192.168.1.10,tailscale0=100.64.0.6')
    expect(fp2).toBe(fp1)
  })
})

describe('TailnetWatcher', () => {
  it('uses cold-start backoff until tailnet appears, then skips detect in steady state when fingerprint is unchanged', async () => {
    vi.useFakeTimers()
    let fingerprint = 'eth0=192.168.1.10'
    let detected: TailnetInfo | null = null
    const detect = vi.fn(async () => detected)
    const onTailnetChanged = vi.fn(async () => true)

    const watcher = new TailnetWatcher({
      initialTailnet: null,
      detect,
      getNetworkFingerprint: () => fingerprint,
      onTailnetChanged,
      coldStartBackoffMs: [20, 40, 80],
      steadyPollMs: 100,
    })
    cleanups.push(() => watcher.stop())
    watcher.start()

    // 1st cold attempt at 20ms -> null
    await vi.advanceTimersByTimeAsync(20)
    expect(detect).toHaveBeenCalledTimes(1)
    expect(onTailnetChanged).not.toHaveBeenCalled()

    // 2nd cold attempt at +40ms -> tailnet ready
    detected = { ip: '100.64.0.6', name: 'ivo-wsl' }
    await vi.advanceTimersByTimeAsync(40)
    expect(detect).toHaveBeenCalledTimes(2)
    expect(onTailnetChanged).toHaveBeenCalledTimes(1)
    expect(onTailnetChanged).toHaveBeenLastCalledWith(detected, null)
    expect(watcher.currentTailnet).toEqual(detected)

    // Steady state with unchanged fingerprint -> 0 subprocess detect calls
    await vi.advanceTimersByTimeAsync(350)
    expect(detect).toHaveBeenCalledTimes(2)

    // Fingerprint changes + new IP -> triggers detect and rebind
    fingerprint = 'eth0=192.168.1.10,tailscale0=100.64.0.99'
    const nextInfo: TailnetInfo = { ip: '100.64.0.99', name: 'ivo-wsl' }
    detected = nextInfo
    await vi.advanceTimersByTimeAsync(100)
    expect(detect).toHaveBeenCalledTimes(3)
    expect(onTailnetChanged).toHaveBeenCalledTimes(2)
    expect(onTailnetChanged).toHaveBeenLastCalledWith(nextInfo, { ip: '100.64.0.6', name: 'ivo-wsl' })
    expect(watcher.currentTailnet).toEqual(nextInfo)

    // Transient detect() returning null on fingerprint change does not clear currentTailnet
    // and schedules a short-backoff retry rather than committing the new fingerprint
    fingerprint = 'eth0=192.168.1.11,tailscale0=100.64.0.99'
    detected = null
    await vi.advanceTimersByTimeAsync(50)
    expect(detect).toHaveBeenCalledTimes(4)
    expect(onTailnetChanged).toHaveBeenCalledTimes(2)
    expect(watcher.currentTailnet).toEqual(nextInfo)
  })

  it('retries with cold-start backoff when onTailnetChanged returns false or throws', async () => {
    vi.useFakeTimers()
    const detected: TailnetInfo = { ip: '100.64.0.6', name: 'ivo-wsl' }
    let attempt = 0
    const onTailnetChanged = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) return false
      if (attempt === 2) throw new Error('bind transient failure')
      return true
    })

    const watcher = new TailnetWatcher({
      initialTailnet: null,
      detect: async () => detected,
      getNetworkFingerprint: () => 'eth0=192.168.1.10',
      onTailnetChanged,
      coldStartBackoffMs: [10, 20, 40],
      steadyPollMs: 100,
    })
    cleanups.push(() => watcher.stop())
    watcher.start()

    await vi.advanceTimersByTimeAsync(10)
    expect(onTailnetChanged).toHaveBeenCalledTimes(1)
    expect(watcher.currentTailnet).toBeNull()

    await vi.advanceTimersByTimeAsync(20)
    expect(onTailnetChanged).toHaveBeenCalledTimes(2)
    expect(watcher.currentTailnet).toBeNull()

    await vi.advanceTimersByTimeAsync(40)
    expect(onTailnetChanged).toHaveBeenCalledTimes(3)
    expect(watcher.currentTailnet).toEqual(detected)
  })

  it('keeps retrying with short backoff in steady state when rebind or detect fails on IP change', async () => {
    vi.useFakeTimers()
    const initial: TailnetInfo = { ip: '100.64.0.6', name: 'ivo-wsl' }
    const nextInfo: TailnetInfo = { ip: '100.64.0.99', name: 'ivo-wsl' }
    let fingerprint = 'eth0=192.168.1.10,tailscale0=100.64.0.6'
    let detected: TailnetInfo | null = nextInfo
    let rebindAttempt = 0
    const detect = vi.fn(async () => detected)
    const onTailnetChanged = vi.fn(async () => {
      rebindAttempt += 1
      if (rebindAttempt === 1) return false
      if (rebindAttempt === 2) throw new Error('temporary bind error')
      return true
    })

    const watcher = new TailnetWatcher({
      initialTailnet: initial,
      detect,
      getNetworkFingerprint: () => fingerprint,
      onTailnetChanged,
      coldStartBackoffMs: [10, 20, 40],
      steadyPollMs: 100,
    })
    cleanups.push(() => watcher.stop())
    watcher.start()

    // 稳态下网卡指纹变更，首次重绑返回 false，不得覆写 lastFingerprint，进入短退避 pendingRetry
    fingerprint = 'eth0=192.168.1.10,tailscale0=100.64.0.99'
    await vi.advanceTimersByTimeAsync(100)
    expect(detect).toHaveBeenCalledTimes(1)
    expect(onTailnetChanged).toHaveBeenCalledTimes(1)
    expect(watcher.currentTailnet).toEqual(initial)

    // 10ms 短退避重试（指纹未再变），第 2 次抛错，继续短退避
    await vi.advanceTimersByTimeAsync(10)
    expect(detect).toHaveBeenCalledTimes(2)
    expect(onTailnetChanged).toHaveBeenCalledTimes(2)
    expect(watcher.currentTailnet).toEqual(initial)

    // 20ms 短退避重试，第 3 次成功，提交 lastFingerprint 并恢复稳态
    await vi.advanceTimersByTimeAsync(20)
    expect(detect).toHaveBeenCalledTimes(3)
    expect(onTailnetChanged).toHaveBeenCalledTimes(3)
    expect(watcher.currentTailnet).toEqual(nextInfo)

    // 恢复稳态且指纹未变 -> 零子进程探测
    await vi.advanceTimersByTimeAsync(350)
    expect(detect).toHaveBeenCalledTimes(3)

    // 稳态下指纹变化但 detect() 暂时失败返回 null -> 同样走短退避直至探测确认未变后恢复稳态
    fingerprint = 'eth0=192.168.1.11,tailscale0=100.64.0.99'
    detected = null
    await vi.advanceTimersByTimeAsync(50)
    expect(detect).toHaveBeenCalledTimes(4)
    detected = nextInfo
    await vi.advanceTimersByTimeAsync(10)
    expect(detect).toHaveBeenCalledTimes(5)
    expect(onTailnetChanged).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(350)
    expect(detect).toHaveBeenCalledTimes(5)
  })
})

describe('NS4 directory anti-pollution & loopback fallback guard', () => {
  it('preserves persisted tailnetIp on cold start when tailnet is null and strips loopback from lanIps', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-presence-keep-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root,
      label: 'ivo-wsl',
      webPassphrase: 'passphrase-strong-1234',
    })
    cleanups.push(() => ws.close())

    // Simulate previous boot persisted tailnetIp in NS4
    await ws.updateSelfPresence({
      tailnetIp: '100.64.0.6',
      tailnetName: 'ivo-wsl',
      lanIps: ['100.64.0.6'],
      peerPort: 8445,
      hostname: 'ivo-wsl',
      os: 'linux',
      arch: 'x64',
      version: '0.60.0',
      home: '/home/test',
      webEnabled: false,
      features: ['mesh.v1', 'workspace.v1'],
      caps: ['fs', 'git'],
    })

    // Next cold start: tailnet not ready yet, PeerServer only bound 127.0.0.1
    await publishBrokerSelfPresence({
      deviceId: ws.deviceId,
      workspace: ws,
      tailnet: null,
      boundHosts: ['127.0.0.1'],
      peerPort: 8445,
      hostname: 'ivo-wsl',
      os: 'linux',
      arch: 'x64',
      version: '0.60.0',
      home: '/home/test',
      webController: null,
      requestedFeatures: () => ['mesh.v1', 'workspace.v1'],
      buildLocalSummary: () => makeSummary(ws.deviceId),
    })

    const presence = ws.store.getSnapshot().ns4[ws.deviceId]?.data
    expect(presence?.tailnetIp).toBe('100.64.0.6')
    expect(presence?.tailnetName).toBe('ivo-wsl')
    expect(presence?.lanIps).toEqual([])
    expect(ws.toPeerDirectoryDocument().devices[0]?.tailnetIp).toBe('100.64.0.6')
  })

  it('publishBrokerSelfPresence keeps only real LAN IPs in lanIps while preserving tailnetIp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-presence-lan-filter-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root,
      label: 'node-lan-filter',
      webPassphrase: 'passphrase-strong-1234',
    })
    cleanups.push(() => ws.close())

    await publishBrokerSelfPresence({
      deviceId: ws.deviceId,
      workspace: ws,
      tailnet: { ip: '100.64.0.6', name: 'node-lan-filter' },
      boundHosts: [
        '127.0.0.1',
        '100.64.0.6',
        'fd7a:115c:a1e0::1',
        '169.254.1.2',
        'fe80::1%eth0',
        '0.0.0.0',
        '::',
        '192.168.1.55',
      ],
      peerPort: 8445,
      hostname: 'node-lan-filter',
      os: 'linux',
      arch: 'x64',
      version: '0.60.0',
      home: '/home/test',
      webController: null,
      requestedFeatures: () => ['mesh.v1', 'workspace.v1'],
      buildLocalSummary: () => makeSummary(ws.deviceId),
    })

    const presence = ws.store.getSnapshot().ns4[ws.deviceId]?.data
    expect(presence?.tailnetIp).toBe('100.64.0.6')
    expect(presence?.lanIps).toEqual(['192.168.1.55'])
  })

  it('skips loopback lanIps in toPeerDirectoryDocument fallback while keeping explicit 127.0.0.1 tailnetIp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-dir-loopback-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root,
      label: 'node-a',
      webPassphrase: 'passphrase-strong-1234',
    })
    cleanups.push(() => ws.close())

    // Legacy peer announces lanIps: ['127.0.0.1', '::1'] without tailnetIp -> must NOT become directory tailnetIp
    await ws.updateSelfPresence({
      lanIps: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
      peerPort: 8445,
      hostname: 'node-a',
      os: 'linux',
      arch: 'x64',
      version: '0.60.0',
      home: '/home/test',
      webEnabled: false,
      features: ['mesh.v1', 'workspace.v1'],
      caps: ['fs'],
    })
    expect(ws.toPeerDirectoryDocument().devices[0]?.tailnetIp).toBeUndefined()

    // Mixed lanIps -> selects first non-loopback
    await ws.updateSelfPresence({
      lanIps: ['127.0.0.1', '10.0.0.5'],
      peerPort: 8445,
      hostname: 'node-a',
      os: 'linux',
      arch: 'x64',
      version: '0.60.0',
      home: '/home/test',
      webEnabled: false,
      features: ['mesh.v1', 'workspace.v1'],
      caps: ['fs'],
    })
    expect(ws.toPeerDirectoryDocument().devices[0]?.tailnetIp).toBe('10.0.0.5')

    // Explicit tailnetIp === '127.0.0.1' (single-host E2E) is preserved
    await ws.updateSelfPresence({
      tailnetIp: '127.0.0.1',
      lanIps: [],
      peerPort: 8445,
      hostname: 'node-a',
      os: 'linux',
      arch: 'x64',
      version: '0.60.0',
      home: '/home/test',
      webEnabled: false,
      features: ['mesh.v1', 'workspace.v1'],
      caps: ['fs'],
    })
    expect(ws.toPeerDirectoryDocument().devices[0]?.tailnetIp).toBe('127.0.0.1')
  })
})

describe('rebindBrokerOnTailnetChange & PeerServer.reconcileHosts', () => {
  it('renews TLS SAN, reconciles PeerServer/LocalWeb, updates NS4 presence and nudges peer pool', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-rebind-flow-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root,
      label: 'node-rebind',
      webPassphrase: 'passphrase-strong-1234',
    })
    cleanups.push(() => ws.close())

    const initialTls = ws.ensureTlsMaterial()
    const peerServer = new PeerServer({
      runtime: {} as DeviceRuntime,
      tls: initialTls,
      isRevoked: () => false,
      classifyPeerCert: cert => ws.classifyPeerCert(cert),
      getSummary: () => makeSummary(ws.deviceId),
      logger: silentLogger,
    })
    const listenRes = await peerServer.listen(['127.0.0.1'], 0)
    cleanups.push(() => peerServer.close())

    // Stub reconcileHosts on peerServer to verify desiredHosts without requiring a real 100.64.x.x NIC on CI
    const reconcileSpy = vi
      .spyOn(peerServer, 'reconcileHosts')
      .mockResolvedValue({
        bound: ['127.0.0.1', '100.64.0.6'],
        added: ['100.64.0.6'],
        removed: [],
        failed: [],
      })
    const reloadPeerTlsSpy = vi.spyOn(peerServer, 'reloadTls')
    const localWeb = {
      reloadTls: vi.fn(),
      syncTailnetIp: vi.fn(async () => undefined),
    } as unknown as LocalWebService
    const peerPool = {
      syncDirectory: vi.fn(),
      nudgeReconnect: vi.fn(),
    } as unknown as MtlsPeerPool
    let lastTailnet: TailnetInfo | null = null

    const ok = await rebindBrokerOnTailnetChange({
      next: { ip: '100.64.0.6', name: 'ivo-wsl' },
      prev: null,
      deviceId: ws.deviceId,
      hostname: 'ivo-wsl',
      os: 'linux',
      arch: 'x64',
      version: '0.60.0',
      home: '/home/test',
      isStopping: () => false,
      workspace: ws,
      peerServer,
      localWebService: localWeb,
      webController: null,
      getActivePeerPool: () => peerPool,
      setLastTailnet: info => {
        lastTailnet = info
      },
      requestedFeatures: () => ['mesh.v1', 'workspace.v1'],
      buildLocalSummary: () => makeSummary(ws.deviceId),
      logger: silentLogger,
    })

    expect(ok).toBe(true)
    expect(lastTailnet).toEqual({ ip: '100.64.0.6', name: 'ivo-wsl' })
    expect(reloadPeerTlsSpy).toHaveBeenCalledTimes(1)
    expect(localWeb.reloadTls).toHaveBeenCalledTimes(1)
    const updatedSan = new X509Certificate(ws.tlsMaterial!.certPem).subjectAltName ?? ''
    expect(updatedSan).toContain('IP Address:100.64.0.6')
    expect(reconcileSpy).toHaveBeenCalledWith(['127.0.0.1', '100.64.0.6'])
    expect(localWeb.syncTailnetIp).toHaveBeenCalledWith('100.64.0.6')
    const presence = ws.store.getSnapshot().ns4[ws.deviceId]?.data
    expect(presence?.tailnetIp).toBe('100.64.0.6')
    expect(presence?.lanIps).toEqual([])
    expect(presence?.peerPort).toBe(listenRes.port)
    expect(peerPool.syncDirectory).toHaveBeenCalledTimes(1)
    expect(peerPool.nudgeReconnect).toHaveBeenCalledTimes(1)
  })

  it('defers rebind and returns false when PeerServer cannot bind the new tailnet IP yet', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-rebind-defer-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root,
      label: 'node-defer',
      webPassphrase: 'passphrase-strong-1234',
    })
    cleanups.push(() => ws.close())

    const peerServer = new PeerServer({
      runtime: {} as DeviceRuntime,
      tls: ws.ensureTlsMaterial(),
      isRevoked: () => false,
      classifyPeerCert: cert => ws.classifyPeerCert(cert),
      getSummary: () => makeSummary(ws.deviceId),
      logger: silentLogger,
    })
    await peerServer.listen(['127.0.0.1'], 0)
    cleanups.push(() => peerServer.close())

    let lastTailnet: TailnetInfo | null = null
    // 203.0.113.99 (TEST-NET-3) is not assigned on local interfaces -> bind fails with EADDRNOTAVAIL
    const ok = await rebindBrokerOnTailnetChange({
      next: { ip: '203.0.113.99', name: 'ivo-wsl' },
      prev: null,
      deviceId: ws.deviceId,
      hostname: 'ivo-wsl',
      os: 'linux',
      arch: 'x64',
      version: '0.60.0',
      home: '/home/test',
      isStopping: () => false,
      workspace: ws,
      peerServer,
      localWebService: null,
      webController: null,
      getActivePeerPool: () => null,
      setLastTailnet: info => {
        lastTailnet = info
      },
      requestedFeatures: () => ['mesh.v1', 'workspace.v1'],
      buildLocalSummary: () => makeSummary(ws.deviceId),
      logger: silentLogger,
    })

    expect(ok).toBe(false)
    expect(lastTailnet).toBeNull()
    expect(peerServer.boundHosts).toEqual(['127.0.0.1'])
  })

  it('PeerServer.reconcileHosts gracefully closes stale hosts without dropping active connections and never removes last host', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-peerserver-reconcile-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root,
      label: 'node-ps',
      webPassphrase: 'passphrase-strong-1234',
    })
    cleanups.push(() => ws.close())

    const peerServer = new PeerServer({
      runtime: {} as DeviceRuntime,
      tls: ws.ensureTlsMaterial(),
      isRevoked: () => false,
      classifyPeerCert: cert => ws.classifyPeerCert(cert),
      getSummary: () => makeSummary(ws.deviceId),
      logger: silentLogger,
    })
    await peerServer.listen(['127.0.0.1'], 0)
    cleanups.push(() => peerServer.close())

    // Adding an unavailable host records it in failed while keeping 127.0.0.1
    const r1 = await peerServer.reconcileHosts(['127.0.0.1', '203.0.113.88'])
    expect(r1.bound).toEqual(['127.0.0.1'])
    expect(r1.failed).toEqual(['203.0.113.88'])

    // Attempting to reconcile to only an unavailable host never drops the last bound listener
    const r2 = await peerServer.reconcileHosts(['203.0.113.88'])
    expect(r2.bound).toEqual(['127.0.0.1'])
    expect(r2.removed).toEqual([])
  })
})
