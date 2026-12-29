import type { DiskMetric, Metrics } from '@starhive/protocol'

export type MetricSeverity = 'normal' | 'warn' | 'danger'

export interface SystemDiskSelection {
  systemDisk: DiskMetric | undefined
  extraDisks: readonly DiskMetric[]
}

export interface MetricSummaryItem {
  percent: number | undefined
  displayValue: string
  compactSub: string | undefined
  severity: MetricSeverity
}

export interface ExtraDiskSummaryItem {
  mount: string
  percent: number | undefined
  displayPercent: string
  pairText: string
  severity: MetricSeverity
}

export interface DeviceMetricsSummary {
  cpu: MetricSummaryItem
  mem: MetricSummaryItem
  disk: MetricSummaryItem & { mount: string }
  extraDisks: readonly ExtraDiskSummaryItem[]
  tooltip: string
}

const KB = 1024
const MB = KB * 1024
const GB = MB * 1024
const TB = GB * 1024

export const METRIC_WARN_THRESHOLD = 75
export const METRIC_DANGER_THRESHOLD = 90

/** 统一资源高水位语义阈值：<75% normal、75%~89.9% warn、≥90% danger。 */
export function metricSeverity(percent: number | undefined): MetricSeverity {
  if (percent === undefined || !Number.isFinite(percent)) return 'normal'
  if (percent >= METRIC_DANGER_THRESHOLD) return 'danger'
  if (percent >= METRIC_WARN_THRESHOLD) return 'warn'
  return 'normal'
}

/** 计算 0..100 占用百分比，非法或总量为 0 时返回 undefined。 */
export function computeRatioPercent(used: number, total: number): number | undefined {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return undefined
  return Math.max(0, Math.min(100, (used / total) * 100))
}

function formatScaledUnit(value: number, unit: string, alwaysDecimal: boolean): string {
  if (alwaysDecimal || value < 10) {
    const fixed = value.toFixed(1)
    return `${fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed}${unit}`
  }
  return `${Math.round(value)}${unit}`
}

/** 紧凑字节对格式化（如 `6.4/16G`、`120/250G`、`1.2/2T`、`512/1024M`）。 */
export function formatCompactBytesPair(usedBytes: number, totalBytes: number): string {
  const safeUsed = Math.max(0, usedBytes)
  const safeTotal = Math.max(0, totalBytes)
  if (safeTotal >= TB) {
    const u = formatScaledUnit(safeUsed / TB, '', true)
    const t = formatScaledUnit(safeTotal / TB, 'T', true)
    return `${u}/${t}`
  }
  if (safeTotal >= GB) {
    const u = formatScaledUnit(safeUsed / GB, '', false)
    const t = formatScaledUnit(safeTotal / GB, 'G', false)
    return `${u}/${t}`
  }
  const u = Math.round(safeUsed / MB)
  const t = Math.max(1, Math.round(safeTotal / MB))
  return `${u}/${t}M`
}

/** 详细字节对格式化（如 `10.0/16.0 GB`、`1.2/2.0 TB`），用于悬浮提示。 */
export function formatDetailedBytesPair(usedBytes: number, totalBytes: number): string {
  const safeUsed = Math.max(0, usedBytes)
  const safeTotal = Math.max(0, totalBytes)
  if (safeTotal >= TB) {
    return `${(safeUsed / TB).toFixed(1)}/${(safeTotal / TB).toFixed(1)} TB`
  }
  if (safeTotal >= GB) {
    return `${(safeUsed / GB).toFixed(1)}/${(safeTotal / GB).toFixed(1)} GB`
  }
  return `${Math.round(safeUsed / MB)}/${Math.max(1, Math.round(safeTotal / MB))} MB`
}

/**
 * 提取系统盘与附加挂载盘：
 * - 优先从 `metrics.disks` 中匹配 `/`（Linux/macOS）或 `C:`（Windows），缺失时回退 `disks[0]`；
 * - 这样 Linux 与 `df -h` 口径一致（不含 ext4 root 保留块且不受 `/home` 独立挂载影响）；
 * - 若旧版节点无 `disks` 字段，再回退 `metrics.disk`。
 */
export function selectSystemDisk(metrics: Metrics | undefined): SystemDiskSelection {
  if (metrics === undefined) return { systemDisk: undefined, extraDisks: [] }
  const validDisks = (metrics.disks ?? []).filter(
    disk => Number.isFinite(disk.totalBytes) && disk.totalBytes > 0,
  )
  if (validDisks.length > 0) {
    const rootDisk =
      validDisks.find(disk => disk.mount.trim() === '/') ??
      validDisks.find(disk => /^c:$/i.test(disk.mount.trim())) ??
      validDisks[0]
    const extraDisks = validDisks.filter(disk => disk !== rootDisk)
    return { systemDisk: rootDisk, extraDisks }
  }
  if (Number.isFinite(metrics.disk.totalBytes) && metrics.disk.totalBytes > 0) {
    return {
      systemDisk: {
        mount: '',
        totalBytes: metrics.disk.totalBytes,
        usedBytes: metrics.disk.usedBytes,
      },
      extraDisks: [],
    }
  }
  return { systemDisk: undefined, extraDisks: [] }
}

/** 将 `DeviceSummary.metrics` 汇总为双端通用的展示数据与悬浮明细文案。 */
export function summarizeDeviceMetrics(metrics: Metrics | undefined): DeviceMetricsSummary | null {
  if (metrics === undefined) return null

  let cpuPercent: number | undefined
  let cpuDisplay = '—'
  if (metrics.cpuPercent !== undefined && Number.isFinite(metrics.cpuPercent)) {
    cpuPercent = Math.max(0, Math.min(100, metrics.cpuPercent))
    cpuDisplay = `${Math.round(cpuPercent)}%`
  } else if (
    metrics.cpuCores !== undefined &&
    metrics.cpuCores > 0 &&
    Number.isFinite(metrics.cpuLoad.load1) &&
    metrics.cpuLoad.load1 > 0
  ) {
    cpuPercent = Math.max(0, Math.min(100, (metrics.cpuLoad.load1 / metrics.cpuCores) * 100))
    cpuDisplay = `${Math.round(cpuPercent)}%`
  } else if (Number.isFinite(metrics.cpuLoad.load1) && metrics.cpuLoad.load1 > 0) {
    cpuDisplay = metrics.cpuLoad.load1.toFixed(2)
  }

  const cpuSub =
    metrics.cpuCores !== undefined && metrics.cpuCores > 0
      ? `${metrics.cpuCores}核`
      : metrics.cpuLoad.load1 > 0
        ? `负载 ${metrics.cpuLoad.load1.toFixed(1)}`
        : undefined

  const memPercent = computeRatioPercent(metrics.mem.usedBytes, metrics.mem.totalBytes)
  const memDisplay = memPercent !== undefined ? `${Math.round(memPercent)}%` : '—'
  const memSub =
    memPercent !== undefined
      ? formatCompactBytesPair(metrics.mem.usedBytes, metrics.mem.totalBytes)
      : undefined

  const { systemDisk, extraDisks } = selectSystemDisk(metrics)
  const diskPercent =
    systemDisk !== undefined
      ? computeRatioPercent(systemDisk.usedBytes, systemDisk.totalBytes)
      : undefined
  const diskDisplay = diskPercent !== undefined ? `${Math.round(diskPercent)}%` : '—'
  const diskSub =
    systemDisk !== undefined && diskPercent !== undefined
      ? formatCompactBytesPair(systemDisk.usedBytes, systemDisk.totalBytes)
      : undefined
  const diskMount = systemDisk?.mount ?? ''

  const extraItems: ExtraDiskSummaryItem[] = extraDisks.map(disk => {
    const pct = computeRatioPercent(disk.usedBytes, disk.totalBytes)
    return {
      mount: disk.mount,
      percent: pct,
      displayPercent: pct !== undefined ? `${Math.round(pct)}%` : '—',
      pairText: formatCompactBytesPair(disk.usedBytes, disk.totalBytes),
      severity: metricSeverity(pct),
    }
  })

  const tooltipParts: string[] = []
  if (metrics.cpuPercent !== undefined && Number.isFinite(metrics.cpuPercent)) {
    const details: string[] = []
    if (metrics.cpuCores !== undefined && metrics.cpuCores > 0) details.push(`${metrics.cpuCores}核`)
    if (metrics.cpuLoad.load1 > 0) details.push(`Load ${metrics.cpuLoad.load1.toFixed(2)}`)
    tooltipParts.push(
      `CPU ${metrics.cpuPercent.toFixed(1)}%${details.length > 0 ? `（${details.join(' · ')}）` : ''}`,
    )
  } else if (metrics.cpuLoad.load1 > 0) {
    tooltipParts.push(`CPU Load ${metrics.cpuLoad.load1.toFixed(2)}`)
  } else {
    tooltipParts.push('CPU —')
  }

  if (memPercent !== undefined) {
    tooltipParts.push(
      `内存 ${formatDetailedBytesPair(metrics.mem.usedBytes, metrics.mem.totalBytes)} (${Math.round(memPercent)}%)`,
    )
  } else {
    tooltipParts.push('内存 —')
  }

  if (systemDisk !== undefined && diskPercent !== undefined) {
    const mountTag = diskMount !== '' ? `(${diskMount})` : ''
    tooltipParts.push(
      `系统盘${mountTag} ${formatDetailedBytesPair(systemDisk.usedBytes, systemDisk.totalBytes)} (${Math.round(diskPercent)}%)`,
    )
  } else {
    tooltipParts.push('系统盘 —')
  }

  if (extraDisks.length > 0) {
    const extraText = extraDisks
      .map(disk => {
        const pct = computeRatioPercent(disk.usedBytes, disk.totalBytes)
        const pctText = pct !== undefined ? ` (${Math.round(pct)}%)` : ''
        return `${disk.mount} ${formatDetailedBytesPair(disk.usedBytes, disk.totalBytes)}${pctText}`
      })
      .join('，')
    tooltipParts.push(`其他盘：${extraText}`)
  }

  return {
    cpu: {
      percent: cpuPercent,
      displayValue: cpuDisplay,
      compactSub: cpuSub,
      severity: metricSeverity(cpuPercent),
    },
    mem: {
      percent: memPercent,
      displayValue: memDisplay,
      compactSub: memSub,
      severity: metricSeverity(memPercent),
    },
    disk: {
      mount: diskMount,
      percent: diskPercent,
      displayValue: diskDisplay,
      compactSub: diskSub,
      severity: metricSeverity(diskPercent),
    },
    extraDisks: extraItems,
    tooltip: tooltipParts.join(' · '),
  }
}
