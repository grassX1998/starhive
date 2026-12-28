import type { CpuInfo } from 'node:os'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { HostRemoteCluster } from './hostAgent/remoteCluster.js'
import {
  DEFAULT_METRICS_INTERVAL_MS,
  MetricsSampler,
  collectMetrics,
  computeCpuPercent,
  parseLinuxMeminfo,
  parsePosixDfOutput,
} from './metrics.js'
import { extractMetricPercentages, reportDeviceMetricsToFlowEngine } from './metricsReporter.js'
import { buildBrokerLocalSummary } from './rpc/helloAndHeartbeat.js'

function makeCpu(user: number, sys: number, idle: number): CpuInfo {
  return {
    model: 'mock-cpu',
    speed: 2400,
    times: { user, nice: 0, sys, idle, irq: 0 },
  }
}

describe('metrics 跨平台采集与采样器', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('computeCpuPercent 按 os.cpus() 差分计算 0..100 百分比并保留 1 位小数', () => {
    const t0 = [makeCpu(100, 50, 850), makeCpu(200, 50, 750)]
    const t1 = [makeCpu(250, 100, 1150), makeCpu(350, 100, 1050)]
    // 每核 deltaTotal=500, deltaIdle=300 -> active=200/500 = 40.0%
    expect(computeCpuPercent(t0, t1)).toBe(40)
    expect(computeCpuPercent(undefined, t1)).toBeUndefined()
    expect(computeCpuPercent(t1, t1)).toBeUndefined()
  })

  it('parseLinuxMeminfo 优先使用 MemTotal 与 MemAvailable，缺失字段返回 null', () => {
    const raw = [
      'MemTotal:       16384000 kB',
      'MemFree:         1024000 kB',
      'MemAvailable:   10240000 kB',
      'Buffers:          512000 kB',
    ].join('\n')
    expect(parseLinuxMeminfo(raw)).toEqual({
      totalBytes: 16384000 * 1024,
      usedBytes: (16384000 - 10240000) * 1024,
    })
    expect(parseLinuxMeminfo('MemTotal: 1000 kB\nMemFree: 500 kB')).toBeNull()
  })

  it('parsePosixDfOutput 过滤伪文件系统、去重挂载点并按 `/` 优先与容量降序取前 8 个', () => {
    const dfOut = [
      'Filesystem     1024-blocks      Used Available Capacity Mounted on',
      'udev               8000000         0   8000000       0% /dev',
      'tmpfs              1600000      2000   1598000       1% /run',
      'overlay          500000000 100000000 400000000      20% /var/lib/docker/overlay2/abc',
      'squashfs            100000    100000         0     100% /snap/core/1',
      '/dev/nvme0n1p2   500000000 200000000 300000000      40% /',
      '/dev/sda1       1000000000 400000000 600000000      40% /data',
      '/dev/sdb1        200000000  50000000 150000000      25% /mnt/extra',
    ].join('\n')
    const disks = parsePosixDfOutput(dfOut)
    expect(disks.map(d => d.mount)).toEqual(['/', '/data', '/mnt/extra'])
    expect(disks[0]).toEqual({
      mount: '/',
      totalBytes: 500000000 * 1024,
      usedBytes: 200000000 * 1024,
    })
  })

  it('collectMetrics 在 Linux 优先使用 /proc/meminfo，失败时优雅回退 os.totalmem/freemem', async () => {
    const statfsMock = vi.fn(async () => ({ bsize: 4096, blocks: 1000, bavail: 400 }) as never)
    const m1 = await collectMetrics({
      prevCpus: [makeCpu(100, 0, 900)],
      deps: {
        platform: 'linux',
        readMeminfo: async () => 'MemTotal: 8000 kB\nMemAvailable: 2000 kB\n',
        readCpus: () => [makeCpu(200, 0, 1000)],
        readLoadavg: () => [1.5, 1.0, 0.5],
        readUptime: () => 3600,
        statfsFn: statfsMock,
        execDf: async () =>
          'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 400 600 40% /\n',
        now: () => new Date('2026-12-22T08:00:00.000Z'),
      },
    })
    expect(m1.mem).toEqual({ totalBytes: 8000 * 1024, usedBytes: 6000 * 1024 })
    expect(m1.cpuPercent).toBe(50)
    expect(m1.cpuCores).toBe(1)
    expect(m1.sampledAt).toBe('2026-12-22T08:00:00.000Z')
    expect(m1.disks).toEqual([{ mount: '/', totalBytes: 1000 * 1024, usedBytes: 400 * 1024 }])

    const mFallback = await collectMetrics({
      includeDisks: false,
      deps: {
        platform: 'linux',
        readMeminfo: async () => {
          throw new Error('ENOENT')
        },
        readTotalmem: () => 10_000,
        readFreemem: () => 2_500,
        readCpus: () => [makeCpu(100, 0, 900)],
        readLoadavg: () => [0, 0, 0],
        readUptime: () => 100,
        statfsFn: statfsMock,
      },
    })
    expect(mFallback.mem).toEqual({ totalBytes: 10_000, usedBytes: 7_500 })
  })

  it('collectMetrics 在 Windows 通过 statfs 探测盘符并过滤不可访问盘符，超时静默降级', async () => {
    const winStatfs = vi.fn(async (p: unknown) => {
      const path = String(p)
      if (path === 'C:\\') return { bsize: 4096, blocks: 10000, bavail: 4000 } as never
      if (path === 'D:\\') return { bsize: 4096, blocks: 20000, bavail: 10000 } as never
      throw new Error('ENOENT')
    })
    const mWin = await collectMetrics({
      diskPath: 'C:\\',
      prevCpus: [makeCpu(10, 0, 90)],
      deps: {
        platform: 'win32',
        readCpus: () => [makeCpu(40, 0, 160)],
        readLoadavg: () => [0, 0, 0],
        readTotalmem: () => 16_000,
        readFreemem: () => 4_000,
        readUptime: () => 600,
        statfsFn: winStatfs as never,
      },
    })
    expect(mWin.cpuPercent).toBe(30)
    expect(mWin.disks?.map(d => d.mount)).toEqual(['C:', 'D:'])
  })

  it('MetricsSampler 默认按 10s 周期采样、60s 低频缓存 disks，并在 stop() 后彻底清理定时器', async () => {
    expect(DEFAULT_METRICS_INTERVAL_MS).toBe(10_000)
    vi.useFakeTimers()
    let tick = 0
    const execDf = vi.fn(async () =>
      'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 2000 500 1500 25% /\n',
    )
    const onSampled = vi.fn()
    const sampler = new MetricsSampler({
      diskCacheTtlMs: 60_000,
      initialDelayMs: 100,
      deps: {
        platform: 'linux',
        readMeminfo: async () => 'MemTotal: 4000 kB\nMemAvailable: 1000 kB\n',
        readCpus: () => {
          tick += 1
          return [makeCpu(tick * 50, 0, tick * 150)]
        },
        readLoadavg: () => [0.5, 0.4, 0.3],
        readUptime: () => 1000,
        statfsFn: (async () => ({ bsize: 1024, blocks: 2000, bavail: 1500 })) as never,
        execDf,
        now: () => new Date(Date.now()),
      },
      onSampled,
    })

    expect(sampler.latest()).toBeUndefined()
    sampler.start()
    await vi.advanceTimersByTimeAsync(150)
    expect(sampler.latest()?.cpuPercent).toBe(25)
    expect(execDf).toHaveBeenCalledTimes(1)
    expect(onSampled).toHaveBeenCalledTimes(1)

    // 10s 后再次主采样，但未满 60s 不重复执行 df
    await vi.advanceTimersByTimeAsync(10_000)
    expect(onSampled).toHaveBeenCalledTimes(2)
    expect(execDf).toHaveBeenCalledTimes(1)

    // 再过 60s（越过 60s 磁盘缓存 TTL）刷新磁盘缓存
    await vi.advanceTimersByTimeAsync(60_000)
    expect(execDf).toHaveBeenCalledTimes(2)

    // stop() 后不再触发任何采样
    const countBeforeStop = onSampled.mock.calls.length
    sampler.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onSampled).toHaveBeenCalledTimes(countBeforeStop)
  })
})

describe('reportDeviceMetricsToFlowEngine、buildBrokerLocalSummary 与 listDevices 接线', () => {
  it('优先上报 cpuPercent，旧节点按 load1/cpuCores 回退，Windows load1=0 与 totalBytes=0 跳过', () => {
    const reportMetric = vi.fn(async () => [])
    reportDeviceMetricsToFlowEngine({ reportMetric }, 'dev-1', {
      cpuLoad: { load1: 0, load5: 0, load15: 0 },
      cpuPercent: 85.4,
      cpuCores: 8,
      mem: { totalBytes: 1000, usedBytes: 750 },
      disk: { totalBytes: 2000, usedBytes: 1000 },
      uptimeSec: 10,
    })
    expect(reportMetric).toHaveBeenCalledWith('dev-1', 'cpu', 85.4)
    expect(reportMetric).toHaveBeenCalledWith('dev-1', 'mem', 75)
    expect(reportMetric).toHaveBeenCalledWith('dev-1', 'disk', 50)

    // 旧节点无 cpuPercent：有 cpuCores 且 load1>0 时回退；load1=0 且 totalBytes=0 跳过
    expect(
      extractMetricPercentages({
        cpuLoad: { load1: 2, load5: 1, load15: 1 },
        cpuCores: 4,
        mem: { totalBytes: 0, usedBytes: 0 },
        disk: { totalBytes: 0, usedBytes: 0 },
        uptimeSec: 10,
      }),
    ).toEqual({ cpu: 50 })
    expect(
      extractMetricPercentages({
        cpuLoad: { load1: 0, load5: 0, load15: 0 },
        mem: { totalBytes: 0, usedBytes: 0 },
        disk: { totalBytes: 0, usedBytes: 0 },
        uptimeSec: 10,
      }),
    ).toEqual({})
  })

  it('buildBrokerLocalSummary 附带缓存 metrics，HostRemoteCluster.listDevices 透出 metrics 与 tailnet', async () => {
    const metrics = {
      cpuLoad: { load1: 0.8, load5: 0.6, load15: 0.4 },
      cpuPercent: 22.5,
      cpuCores: 8,
      sampledAt: '2026-12-22T08:05:00.000Z',
      mem: { totalBytes: 16_000, usedBytes: 8_000 },
      disk: { totalBytes: 100_000, usedBytes: 40_000 },
      uptimeSec: 1200,
    }
    const selfSummary = buildBrokerLocalSummary({
      deviceId: 'dev-self',
      hostname: 'self-host',
      os: 'linux',
      arch: 'x64',
      version: '0.160.0',
      home: '/home/user',
      hasChat: true,
      hasTailnetPolicy: false,
      tailnet: { ip: '100.64.0.1', name: 'self-host.ts.net' },
      engines: null,
      metrics,
      peerPort: 8445,
    })
    expect(selfSummary.metrics).toEqual(metrics)
    expect(selfSummary.lastSeenAt).toBe('2026-12-22T08:05:00.000Z')

    const cluster = new HostRemoteCluster({
      selfDeviceId: 'dev-self',
      getSelfHostname: () => 'self-host',
      getSelfSummary: () => selfSummary,
      getPeerPool: () => ({
        listSummaries: () => [
          {
            deviceId: 'dev-win',
            hostname: 'win-box',
            os: 'win32',
            arch: 'x64',
            version: '0.160.0',
            status: 'online',
            lastSeenAt: '2026-12-22T08:05:00.000Z',
            tailnet: { ip: '100.64.0.2', name: 'win-box.ts.net' },
            metrics: { ...metrics, cpuPercent: 61.2 },
          },
        ],
        getSummary: () => undefined,
        isOnline: () => true,
        hasFeature: () => false,
        ensureConnected: async () => true,
        request: async () => {
          throw new Error('not called')
        },
      }),
      listLocalManagedProjects: () => [],
      getLocalDeviceBoard: async () => ({
        generatedAt: '2026-12-22T08:05:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        enabledCronsCount: 0,
      }),
    })

    const devices = await cluster.listDevices(true)
    expect(devices).toHaveLength(2)
    expect(devices[0]?.tailnet?.ip).toBe('100.64.0.1')
    expect(devices[0]?.metrics?.cpuPercent).toBe(22.5)
    expect(devices[1]?.tailnet?.ip).toBe('100.64.0.2')
    expect(devices[1]?.metrics?.cpuPercent).toBe(61.2)
  })
})
