import type { Metrics } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { summarizeDeviceMetrics, type MetricSeverity } from '../lib/deviceMetrics'

export type DeviceMetricsStripVariant = 'sidebar' | 'overview' | 'mobile'

export interface DeviceMetricsStripProps {
  metrics: Metrics | undefined
  offline: boolean
  variant: DeviceMetricsStripVariant
  /** 是否允许点击展开附加挂载盘（默认 overview/mobile 为 true，sidebar 走悬浮 title）。 */
  allowExpandExtraDisks?: boolean
  testId?: string
}

function severityClass(severity: MetricSeverity): string {
  if (severity === 'danger') return 'is-danger'
  if (severity === 'warn') return 'is-warn'
  return 'is-normal'
}

function clampWidth(percent: number | undefined): string {
  if (percent === undefined || !Number.isFinite(percent)) return '0%'
  return `${Math.max(0, Math.min(100, Math.round(percent)))}%`
}

/**
 * 双端共享的设备资源占用紧凑条（CPU / 内存 / 系统盘 + 可选附加盘展开）：
 * - `sidebar`：桌面侧栏 3 等分迷你进度条，悬浮 `title` 展示核数、Load 与附加盘；
 * - `overview`：桌面节点概览区带副文与 `+N 盘` 展开胶囊；
 * - `mobile`：移动端 3 等分网格 + `3px` 进度条 + 副文 + 可点击折叠附加盘条。
 */
export function DeviceMetricsStrip({
  metrics,
  offline,
  variant,
  allowExpandExtraDisks,
  testId,
}: DeviceMetricsStripProps): ReactNode {
  const [extraExpanded, setExtraExpanded] = useState(false)

  if (offline) return null

  const summary = summarizeDeviceMetrics(metrics)
  const canExpand = allowExpandExtraDisks ?? variant !== 'sidebar'

  if (summary === null) {
    return (
      <div
        className={`dev-metrics dev-metrics--${variant} is-empty`}
        data-testid={testId ?? `device-metrics-${variant}`}
        title="暂未收到资源占用数据"
      >
        <span className="dev-metrics-placeholder">CPU — · 内存 — · 磁盘 —</span>
      </div>
    )
  }

  const diskLabel =
    variant === 'sidebar'
      ? '盘'
      : summary.disk.mount !== ''
        ? `盘 ${summary.disk.mount}`
        : '系统盘'

  const items = [
    { key: 'cpu', label: 'CPU', item: summary.cpu },
    { key: 'mem', label: '内存', item: summary.mem },
    { key: 'disk', label: diskLabel, item: summary.disk },
  ] as const

  return (
    <div
      className={`dev-metrics dev-metrics--${variant}`}
      data-testid={testId ?? `device-metrics-${variant}`}
      title={summary.tooltip}
    >
      <div className="dev-metrics-grid">
        {items.map(({ key, label, item }) => (
          <div
            key={key}
            className={`dev-metric-cell ${severityClass(item.severity)}`}
            data-metric={key}
            data-severity={item.severity}
          >
            <div className="dev-metric-head">
              <span className="dev-metric-lbl">{label}</span>
              <span className="dev-metric-val">{item.displayValue}</span>
            </div>
            <div className="dev-metric-bar" aria-hidden="true">
              <i style={{ width: clampWidth(item.percent) }} />
            </div>
            {variant !== 'sidebar' && item.compactSub !== undefined ? (
              <div className="dev-metric-sub">{item.compactSub}</div>
            ) : null}
          </div>
        ))}
        {variant === 'overview' && canExpand && summary.extraDisks.length > 0 ? (
          <button
            type="button"
            className="dev-metrics-extra-pill"
            aria-expanded={extraExpanded}
            data-testid="device-metrics-extra-toggle"
            onClick={event => {
              event.stopPropagation()
              setExtraExpanded(prev => !prev)
            }}
          >
            <span>+{summary.extraDisks.length} 盘</span>
            <span aria-hidden="true">{extraExpanded ? '▾' : '▸'}</span>
          </button>
        ) : null}
      </div>

      {variant === 'mobile' && canExpand && summary.extraDisks.length > 0 ? (
        <button
          type="button"
          className="dev-metrics-extra-bar"
          aria-expanded={extraExpanded}
          data-testid="device-metrics-extra-toggle"
          onClick={event => {
            event.stopPropagation()
            setExtraExpanded(prev => !prev)
          }}
        >
          <span>其他磁盘 (+{summary.extraDisks.length})</span>
          <span aria-hidden="true">{extraExpanded ? '▾' : '▸'}</span>
        </button>
      ) : null}

      {canExpand && extraExpanded && summary.extraDisks.length > 0 ? (
        <div
          className="dev-metrics-extra-list"
          data-testid="device-metrics-extra-list"
          onClick={event => event.stopPropagation()}
        >
          {summary.extraDisks.map(disk => (
            <div
              key={disk.mount}
              className={`dev-metrics-extra-row ${severityClass(disk.severity)}`}
              data-severity={disk.severity}
            >
              <div className="dev-metrics-extra-head">
                <span className="dev-metrics-extra-mount" title={disk.mount}>
                  {disk.mount}
                </span>
                <span className="dev-metrics-extra-vals">
                  <span>{disk.pairText}</span>
                  <strong>{disk.displayPercent}</strong>
                </span>
              </div>
              <div className="dev-metric-bar" aria-hidden="true">
                <i style={{ width: clampWidth(disk.percent) }} />
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
