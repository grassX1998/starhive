import type { Metrics } from '@starhive/protocol'

export interface MetricThresholdReporter {
  reportMetric(
    deviceId: string,
    metric: 'cpu' | 'mem' | 'disk',
    value: number,
  ): Promise<unknown>
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10))
}

/**
 * 从 Metrics 中提取可供 ScenarioFlowEngine `metric_threshold` 评估的有效百分比：
 * - CPU：优先使用跨平台 `cpuPercent`；旧节点缺 `cpuPercent` 时仅在 `cpuCores > 0` 且 `load1 > 0`
 *   时按 `load1 / cpuCores * 100` 估算，避免 Windows 等 `load1 = 0` 节点误报或误触发。
 * - 内存 / 磁盘：仅当 `totalBytes > 0` 时计算百分比。
 */
export function extractMetricPercentages(metrics: Metrics): {
  cpu?: number
  mem?: number
  disk?: number
} {
  let cpu: number | undefined
  if (metrics.cpuPercent !== undefined && Number.isFinite(metrics.cpuPercent)) {
    cpu = clampPercent(metrics.cpuPercent)
  } else if (
    metrics.cpuCores !== undefined &&
    metrics.cpuCores > 0 &&
    Number.isFinite(metrics.cpuLoad.load1) &&
    metrics.cpuLoad.load1 > 0
  ) {
    cpu = clampPercent((metrics.cpuLoad.load1 / metrics.cpuCores) * 100)
  }

  const mem =
    metrics.mem.totalBytes > 0
      ? clampPercent((metrics.mem.usedBytes / metrics.mem.totalBytes) * 100)
      : undefined
  const disk =
    metrics.disk.totalBytes > 0
      ? clampPercent((metrics.disk.usedBytes / metrics.disk.totalBytes) * 100)
      : undefined

  return {
    ...(cpu !== undefined ? { cpu } : {}),
    ...(mem !== undefined ? { mem } : {}),
    ...(disk !== undefined ? { disk } : {}),
  }
}

/** 将本机或远端节点的有效资源指标上报至 ScenarioFlowEngine，驱动 metric_threshold 评估。 */
export function reportDeviceMetricsToFlowEngine(
  reporter: MetricThresholdReporter | null | undefined,
  deviceId: string,
  metrics: Metrics | undefined,
): void {
  if (reporter === null || reporter === undefined || metrics === undefined) return
  const pcts = extractMetricPercentages(metrics)
  if (pcts.cpu !== undefined) void reporter.reportMetric(deviceId, 'cpu', pcts.cpu).catch(() => undefined)
  if (pcts.mem !== undefined) void reporter.reportMetric(deviceId, 'mem', pcts.mem).catch(() => undefined)
  if (pcts.disk !== undefined) void reporter.reportMetric(deviceId, 'disk', pcts.disk).catch(() => undefined)
}
