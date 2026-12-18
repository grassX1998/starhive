import type {
  DeviceSummary,
  TaskFindingSeverity,
  TelemetryCategory,
  TelemetryDomain,
  TelemetryFindingInboxItem,
} from '@starhive/protocol'
import { useMemo, type ReactNode } from 'react'

import { Button } from '../../../ui'
import styles from './BotTelemetryObservationsCard.module.css'

export interface BotTelemetryObservationsCardProps {
  items: readonly TelemetryFindingInboxItem[]
  devices: readonly DeviceSummary[]
  loading?: boolean
  error?: string | null
  busyFingerprints?: ReadonlySet<string>
  canWrite: boolean
  offline: boolean
  onClearError?: () => void
  onRefresh?: () => void
  onPromoteToPlan: (fingerprint: string) => Promise<unknown>
  onDismiss: (fingerprint: string) => Promise<unknown>
}

export const TELEMETRY_DOMAIN_LABELS: Record<TelemetryDomain, string> = {
  platform_engine: '平台与引擎',
  infra_ops: '基础设施运维',
  project_domain: '业务项目域',
}

const TELEMETRY_CATEGORY_LABELS: Record<TelemetryCategory, string> = {
  engine_adapter: '引擎适配',
  dcp_memory: '上下文/记忆',
  prompt_skill: '提示词/技能',
  ux_attention: '交互/关注度',
}

const SEVERITY_LABELS: Record<TaskFindingSeverity, string> = {
  critical: '严重',
  high: '高危',
  medium: '中危',
  low: '低危',
}

function severityClassName(severity: TaskFindingSeverity): string {
  switch (severity) {
    case 'critical':
      return styles.sevCritical ?? ''
    case 'high':
      return styles.sevHigh ?? ''
    case 'medium':
      return styles.sevMedium ?? ''
    case 'low':
      return styles.sevLow ?? ''
  }
}

function hasUntrustedTaint(item: TelemetryFindingInboxItem): boolean {
  return (
    item.sourceTrust === 'untrusted' ||
    (item.taintSources !== undefined && item.taintSources.length > 0)
  )
}

/**
 * 归属 Bot 的 Tier 1 遥测聚合观测看板卡片：
 * - 无观测项且无错误时静默折叠（返回 null），不制造噪音或收件箱红点；
 * - 展示规范化指纹、类别/严重度徽标、累计命中次数、聚合来源设备、`T2 / untrusted` 安全提示与脱敏证据摘要；
 * - 提供「升级为 Plan Task」与「永久忽略指纹」两个显式操作按钮。
 */
export function BotTelemetryObservationsCard(
  props: BotTelemetryObservationsCardProps,
): ReactNode {
  const {
    items,
    devices,
    loading = false,
    error = null,
    busyFingerprints,
    canWrite,
    offline,
    onClearError,
    onRefresh,
    onPromoteToPlan,
    onDismiss,
  } = props

  const deviceNameById = useMemo(
    () => new Map(devices.map(d => [d.deviceId, d.hostname])),
    [devices],
  )

  // 无数据时静默折叠，不产生多余噪音或收件箱红点
  if (items.length === 0 && error === null) {
    return null
  }

  return (
    <section
      className={styles.card}
      data-testid="bot-telemetry-observations-card"
      aria-label="Tier 1 遥测聚合观测"
    >
      <div className={styles.cardHead}>
        <div className={styles.cardHeadLeft}>
          <span>📡 遥测聚合观测</span>
          <span className={styles.countPill} data-testid="telemetry-observations-count">
            {items.length} 条待分诊
          </span>
        </div>
        {onRefresh !== undefined ? (
          <Button
            size="sm"
            disabled={loading || offline}
            onClick={onRefresh}
            data-testid="telemetry-refresh-btn"
          >
            {loading ? '刷新中…' : '刷新'}
          </Button>
        ) : null}
      </div>

      {error !== null ? (
        <div className={styles.errorBanner} role="alert" data-testid="telemetry-error-banner">
          <span>{error}</span>
          {onClearError !== undefined ? (
            <button
              type="button"
              className={styles.errorClose}
              aria-label="关闭错误提示"
              onClick={onClearError}
            >
              ×
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={styles.list}>
        {items.map(item => {
          const isBusy = busyFingerprints?.has(item.fingerprint) === true
          const untrusted = hasUntrustedTaint(item)
          const evidenceLines = [...item.details, ...item.snippets].slice(0, 4)

          return (
            <article
              key={item.fingerprint}
              className={styles.item}
              data-testid={`telemetry-item-${item.fingerprint}`}
            >
              <div className={styles.badgesRow}>
                <span
                  className={`${styles.badge} ${severityClassName(item.severity)}`}
                  data-testid="telemetry-item-severity"
                >
                  {SEVERITY_LABELS[item.severity]} ({item.severity})
                </span>
                <span className={`${styles.badge} ${styles.catBadge}`} data-testid="telemetry-item-category">
                  {TELEMETRY_CATEGORY_LABELS[item.category]} · {TELEMETRY_DOMAIN_LABELS[item.domain]}
                </span>
                <span className={`${styles.badge} ${styles.hitBadge}`} data-testid="telemetry-item-count">
                  累计 {item.occurrenceCount} 次
                </span>
                {untrusted ? (
                  <span
                    className={`${styles.badge} ${styles.t2Badge}`}
                    data-testid="telemetry-item-t2-badge"
                    title={
                      item.taintSources !== undefined && item.taintSources.length > 0
                        ? `不可信来源（${item.taintSources.join(', ')}），需人工确认后再升级`
                        : '不可信来源（untrusted），已围栏隔离，需人工确认后再升级'
                    }
                  >
                    ⚠ untrusted
                  </span>
                ) : null}
              </div>

              <div className={styles.fingerprintRow}>
                <code
                  className={styles.fingerprintCode}
                  title={item.fingerprint}
                  data-testid="telemetry-item-fingerprint"
                >
                  {item.fingerprint}
                </code>
              </div>

              <div className={styles.metaRow}>
                <span>来源设备：</span>
                <span className={styles.deviceList} data-testid="telemetry-item-devices">
                  {item.sourceDevices.map(devId => (
                    <span key={devId} className={styles.deviceChip} title={devId}>
                      {deviceNameById.get(devId) ?? devId}
                    </span>
                  ))}
                </span>
                {item.evidenceRefs.length > 0 ? (
                  <span>· 证据 {item.evidenceRefs.length} 条</span>
                ) : null}
              </div>

              {evidenceLines.length > 0 ? (
                <div className={styles.evidenceBox} data-testid="telemetry-item-evidence">
                  {evidenceLines.map((line, idx) => (
                    <p key={idx} className={styles.evidenceLine}>
                      {line}
                    </p>
                  ))}
                </div>
              ) : null}

              <div className={styles.actionsRow}>
                <Button
                  size="sm"
                  disabled={!canWrite || offline || isBusy}
                  onClick={() => void onDismiss(item.fingerprint)}
                  data-testid={`telemetry-dismiss-btn-${item.fingerprint}`}
                >
                  {isBusy ? '处理中…' : '永久忽略指纹'}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!canWrite || offline || isBusy}
                  onClick={() => void onPromoteToPlan(item.fingerprint)}
                  data-testid={`telemetry-promote-btn-${item.fingerprint}`}
                >
                  {isBusy ? '升级中…' : '升级为 Plan Task'}
                </Button>
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}
