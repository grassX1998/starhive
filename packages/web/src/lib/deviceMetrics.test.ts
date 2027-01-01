import type { Metrics } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  formatCompactBytesPair,
  metricSeverity,
  selectSystemDisk,
  summarizeDeviceMetrics,
} from './deviceMetrics'

const GB = 1024 ** 3
const TB = 1024 ** 4

describe('deviceMetrics 口径提取、格式化与高水位阈值', () => {
  it.each([
    [undefined, 'normal'],
    [0, 'normal'],
    [74.9, 'normal'],
    [75, 'warn'],
    [89.9, 'warn'],
    [90, 'danger'],
    [100, 'danger'],
  ] as const)('metricSeverity(%s) => %s', (pct, expected) => {
    expect(metricSeverity(pct)).toBe(expected)
  })

  it('formatCompactBytesPair 按 MB/GB/TB 紧凑格式化', () => {
    expect(formatCompactBytesPair(512 * 1024 ** 2, 1024 ** 3 - 1024)).toBe('512/1024M')
    expect(formatCompactBytesPair(6.4 * GB, 16 * GB)).toBe('6.4/16G')
    expect(formatCompactBytesPair(120 * GB, 250 * GB)).toBe('120/250G')
    expect(formatCompactBytesPair(1.2 * TB, 2 * TB)).toBe('1.2/2T')
  })

  it('selectSystemDisk 在 Linux 优先取 disks 中的 `/` 避免 ext4 root 保留块偏差，并分离附加盘', () => {
    const metrics: Metrics = {
      cpuLoad: { load1: 1.2, load5: 1.0, load15: 0.8 },
      cpuPercent: 24.3,
      cpuCores: 8,
      mem: { totalBytes: 16 * GB, usedBytes: 10 * GB },
      // statfs 含 ext4 5% root 保留块（偏高）
      disk: { totalBytes: 250 * GB, usedBytes: 132 * GB },
      disks: [
        { mount: '/mnt/data', totalBytes: 1000 * GB, usedBytes: 400 * GB },
        { mount: '/', totalBytes: 250 * GB, usedBytes: 120 * GB },
      ],
      uptimeSec: 3600,
    }
    const sel = selectSystemDisk(metrics)
    expect(sel.systemDisk).toEqual({ mount: '/', totalBytes: 250 * GB, usedBytes: 120 * GB })
    expect(sel.extraDisks).toEqual([
      { mount: '/mnt/data', totalBytes: 1000 * GB, usedBytes: 400 * GB },
    ])
  })

  it('selectSystemDisk 在 Windows 优先取 C:，旧节点无 disks 时回退 metrics.disk', () => {
    const winMetrics: Metrics = {
      cpuLoad: { load1: 0, load5: 0, load15: 0 },
      cpuPercent: 42,
      cpuCores: 12,
      mem: { totalBytes: 32 * GB, usedBytes: 16 * GB },
      disk: { totalBytes: 500 * GB, usedBytes: 250 * GB },
      disks: [
        { mount: 'D:', totalBytes: 2 * TB, usedBytes: 1.5 * TB },
        { mount: 'C:', totalBytes: 500 * GB, usedBytes: 200 * GB },
      ],
      uptimeSec: 1200,
    }
    expect(selectSystemDisk(winMetrics).systemDisk?.mount).toBe('C:')
    expect(selectSystemDisk(winMetrics).extraDisks.map(d => d.mount)).toEqual(['D:'])

    const legacyMetrics: Metrics = {
      cpuLoad: { load1: 2, load5: 1, load15: 1 },
      cpuCores: 4,
      mem: { totalBytes: 8 * GB, usedBytes: 6.4 * GB },
      disk: { totalBytes: 100 * GB, usedBytes: 92 * GB },
      uptimeSec: 600,
    }
    expect(selectSystemDisk(legacyMetrics)).toEqual({
      systemDisk: { mount: '', totalBytes: 100 * GB, usedBytes: 92 * GB },
      extraDisks: [],
    })
  })

  it('summarizeDeviceMetrics 生成高水位语义、旧节点 CPU 回退与悬浮明细文案', () => {
    expect(summarizeDeviceMetrics(undefined)).toBeNull()

    const summary = summarizeDeviceMetrics({
      cpuLoad: { load1: 3.2, load5: 2.0, load15: 1.5 },
      cpuCores: 4,
      mem: { totalBytes: 16 * GB, usedBytes: 12.8 * GB },
      disk: { totalBytes: 200 * GB, usedBytes: 190 * GB },
      disks: [
        { mount: '/', totalBytes: 200 * GB, usedBytes: 184 * GB },
        { mount: '/mnt/data', totalBytes: 1000 * GB, usedBytes: 400 * GB },
      ],
      uptimeSec: 7200,
    })
    expect(summary).not.toBeNull()
    expect(summary!.cpu).toMatchObject({ displayValue: '80%', severity: 'warn', compactSub: '4核' })
    expect(summary!.mem).toMatchObject({ displayValue: '80%', severity: 'warn' })
    expect(summary!.disk).toMatchObject({ mount: '/', displayValue: '92%', severity: 'danger' })
    expect(summary!.extraDisks).toHaveLength(1)
    expect(summary!.tooltip).toContain('系统盘(/)')
    expect(summary!.tooltip).toContain('/mnt/data')
  })
})
