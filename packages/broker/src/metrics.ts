import { statfs } from 'node:fs/promises'
import { freemem, homedir, loadavg, totalmem, uptime } from 'node:os'

import type { Metrics } from '@starhive/protocol'

export interface MetricsOptions {
  /** 磁盘统计路径，默认用户 home（与 gateway 的磁盘口径一致）。 */
  diskPath?: string
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value)
}

/**
 * 采集心跳 metrics：os.loadavg / 内存 / statfs(homedir) / uptime。
 * statfs 失败时磁盘字段退化为 0（schema 允许 0），不影响心跳发送。
 */
export async function collectMetrics(options: MetricsOptions = {}): Promise<Metrics> {
  let disk = { totalBytes: 0, usedBytes: 0 }
  try {
    const fsStats = await statfs(options.diskPath ?? homedir())
    const blockSize = Number(fsStats.bsize)
    const totalBytes = blockSize * Number(fsStats.blocks)
    const availableBytes = blockSize * Number(fsStats.bavail)
    disk = {
      totalBytes: nonNegativeInt(totalBytes),
      usedBytes: nonNegativeInt(totalBytes - availableBytes),
    }
  } catch {
    // 磁盘不可读不应阻断心跳。
  }

  const [load1, load5, load15] = loadavg()
  const memTotal = nonNegativeInt(totalmem())
  const memFree = nonNegativeInt(freemem())

  return {
    cpuLoad: {
      load1: load1 ?? 0,
      load5: load5 ?? 0,
      load15: load15 ?? 0,
    },
    mem: {
      totalBytes: memTotal,
      usedBytes: Math.max(0, memTotal - memFree),
    },
    disk,
    uptimeSec: Math.max(0, uptime()),
  }
}
