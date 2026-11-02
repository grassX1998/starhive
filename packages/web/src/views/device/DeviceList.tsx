/**
 * Device column (WP13): gateway card, enrollment entry, identity-grouped cards.
 *
 * Pending rows show install progress/fingerprint and never claim the device is
 * installed, online or usable. Approved cards keep identity, connection and
 * sample freshness separate and never call a registered digest "current".
 *
 * @module @starhive/web/views/device/DeviceList
 */
import type { StarhiveApi } from '../../api/client'
import type { DeploymentOperationView, DeviceV2View, GatewayView } from '../../api/types'
import { Icon } from '@starhive/web-icons'
import { GatewayStatus } from './GatewayStatus'
import type { GatewayProjection } from './gateway-state'
import { joinBlocker, type JoinPreflight } from './enrollment-state'
import {
  connectionFacts,
  heartbeatLabel,
  identityLabel,
  installLabel,
  installStage,
  isUninstalledOperation,
  pendingRegistrationFacts,
  sampleLabel,
  sampleLabelFor,
} from './device-facts'
import {
  formatBytes,
  formatPercent,
  latestMetrics,
  metricsLabel,
  percentageOf,
  toolOf,
} from './common'

export interface DeviceListProps {
  readonly api: StarhiveApi
  readonly preflight: JoinPreflight
  readonly gatewayAddress: string
  readonly approved: readonly DeviceV2View[]
  readonly pending: readonly DeviceV2View[]
  readonly inactive: readonly DeviceV2View[]
  readonly selectedId: string
  readonly operation: DeploymentOperationView | null
  readonly loading: boolean
  readonly listError: string | null
  readonly onSelect: (deviceId: string) => void
  readonly onDetails: (deviceId: string) => void
  readonly onJoin: () => void
  readonly onProjection: (projection: GatewayProjection, gateway: GatewayView | null) => void
}

export function DeviceList({
  api,
  preflight,
  gatewayAddress,
  approved,
  pending,
  inactive,
  selectedId,
  operation,
  loading,
  listError,
  onSelect,
  onDetails,
  onJoin,
  onProjection,
}: DeviceListProps) {
  const blocker = joinBlocker(preflight)
  const total = approved.length + pending.length + inactive.length

  return (
    <aside className="sh-device-column" aria-label="Gateway 与设备列表">
      <GatewayStatus api={api} onProjection={onProjection} />

      <div className="sh-device-column-head">
        <h2>
          设备 <small>{total}</small>
        </h2>
      </div>

      <button
        type="button"
        className="sh-button sh-button-primary sh-device-join"
        data-device-generate-command
        disabled={blocker !== undefined}
        onClick={onJoin}
      >
        <Icon id="plus" size={13} /> 生成入域命令
      </button>
      {blocker !== undefined ? (
        <p className="sh-device-hint" data-device-join-blocked>
          {blocker}
        </p>
      ) : null}
      <p className="sh-device-note" data-device-initial-release>
        本次入域目标 ·{' '}
        {preflight.releaseReady
          ? `release ${preflight.releaseDigest?.slice(0, 12) ?? '已发布'}`
          : '无可安装初始 release'}
        {preflight.releaseSource === 'fallback' ? '（回落发布清单最新，未配置初始 release）' : ''}
        {preflight.releaseSource === 'initial' ? '（bootstrap 配置的初始 release）' : ''}
        {gatewayAddress === '' ? '' : ` · 经由 ${gatewayAddress}`}
      </p>

      {listError !== null ? (
        <p className="sh-device-error" data-device-list-error>
          {listError}
        </p>
      ) : null}

      <p className="sh-device-caption">已批准 · {approved.length}</p>
      {approved.length === 0 ? (
        <p className="sh-device-empty-line">
          {loading ? '正在载入设备…' : '尚无已批准设备'}
        </p>
      ) : (
        approved.map((device) => (
          <DeviceCard
            key={device.id}
            device={device}
            operation={device.id === selectedId ? operation : null}
            selected={device.id === selectedId}
            onSelect={() => onSelect(device.id)}
            onDetails={() => onDetails(device.id)}
          />
        ))
      )}

      {pending.length > 0 ? (
        <>
          <div className="sh-device-pending-head">
            <span className="sh-device-caption">待审批</span>
            <span className="sh-badge">{pending.length}</span>
          </div>
          {pending.map((device) => (
            <PendingCard
              key={device.id}
              device={device}
              selected={device.id === selectedId}
              onSelect={() => onSelect(device.id)}
              onDetails={() => onDetails(device.id)}
            />
          ))}
        </>
      ) : null}
      {inactive.length > 0 ? (
        <>
          <div className="sh-device-pending-head">
            <span className="sh-device-caption">已拒绝 / 已撤销</span>
            <span className="sh-badge">{inactive.length}</span>
          </div>
          {inactive.map((device) => (
            <InactiveCard
              key={device.id}
              device={device}
              selected={device.id === selectedId}
              onSelect={() => onSelect(device.id)}
              onDetails={() => onDetails(device.id)}
            />
          ))}
        </>
      ) : null}


      <div className="sh-device-legend">
        身份、业务连接与样本新鲜度分别展示。
        <br />
        pending 不等于已安装；gateway 健康不等于 active。
        <br />
        维护操作以服务端校验为最终权威。
      </div>
    </aside>
  )
}

function MetricRow({
  label,
  percent,
  value,
  detail,
  muted,
}: {
  label: string
  percent: number | null
  value: string
  detail?: string
  muted?: boolean
}) {
  return (
    <div className="sh-device-metric" data-device-metric={label}>
      <div>
        <span>{label}</span> <strong>{value}</strong>
        {detail === undefined ? null : <small>{detail}</small>}
      </div>
      <div className="sh-device-bar" aria-hidden="true">
        {percent === null || muted === true ? null : (
          <i style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
        )}
      </div>
    </div>
  )
}

function DeviceCard({
  device,
  operation,
  selected,
  onSelect,
  onDetails,
}: {
  device: DeviceV2View
  operation: DeploymentOperationView | null
  selected: boolean
  onSelect: () => void
  onDetails: () => void
}) {
  const metrics = latestMetrics(device)
  const state = device.metrics.state
  const stale = state === 'stale' || state === 'offline'
  const missing = state === 'missing'
  const cpu = metrics?.cpu
  const memory = metrics?.memory
  const disk = metrics?.disk
  const cpuValue =
    missing || cpu === undefined || cpu.status !== 'ok'
      ? '—'
      : formatPercent(cpu.usedPercent)
  const memoryPercent =
    memory === undefined ? null : percentageOf(memory.usedBytes, memory.totalBytes)
  const diskPercent = disk === undefined ? null : percentageOf(disk.usedBytes, disk.totalBytes)
  const connection = connectionFacts(device)

  return (
    <article
      className={`sh-device-card${selected ? ' is-current' : ''}`}
      data-device-card={device.id}
      data-device-online={device.online ? 'true' : 'false'}
      data-device-metrics-state={state}
    >
      <button
        type="button"
        className="sh-device-pick"
        data-device-pick={device.id}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <strong>{device.name}</strong>
        <span>
          <i className={`sh-device-dot${device.online ? '' : ' off'}`} />
          {identityLabel(device.approval.state)}
        </span>
      </button>
      <p className="sh-device-card-line" data-device-connection>
        连接 · {connection.label}
      </p>
      <div className="sh-device-metrics">
        <MetricRow
          label="CPU"
          percent={cpu?.usedPercent ?? null}
          value={cpuValue}
          muted={missing || cpu?.status !== 'ok'}
        />
        <MetricRow
          label="内存"
          percent={memoryPercent}
          value={
            missing || memory === undefined
              ? '—'
              : `${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`
          }
          muted={missing || memory?.status !== 'ok'}
        />
        <MetricRow
          label="磁盘"
          percent={diskPercent}
          value={
            missing || disk === undefined
              ? '—'
              : `${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`
          }
          detail={missing || disk === undefined ? undefined : disk.path}
          muted={missing || disk?.status !== 'ok'}
        />
      </div>
      <div className="sh-device-metric-age" data-device-metrics-label>
        {isUninstalledOperation(operation)
          ? sampleLabelFor(device, operation)
          : `${metricsLabel(device.metrics)}${stale && device.metrics.latest !== null ? ` · ${sampleLabel(device.metrics)}` : ''}`}
      </div>
      <div className="sh-device-tools">
        {(['claude', 'codex'] as const).map((kind) => {
          const tool = toolOf(device, kind)
          return (
            <span key={kind} title={tool?.installed === true ? '已安装' : '未安装'}>
              <Icon id={tool?.installed === true ? 'status' : 'terminal'} size={12} /> {kind} ·{' '}
              {tool?.installed === true ? '已安装' : '未安装'}
            </span>
          )
        })}
      </div>
      <div className="sh-device-foot">
        {heartbeatLabel(device)}
        <div className="sh-device-foot-row">
          <span>{device.deployment.releaseDigest === undefined ? '无登记 current' : '登记摘要可查'}</span>
          <button type="button" className="sh-link" data-device-details={device.id} onClick={onDetails}>
            详情
          </button>
        </div>
      </div>
    </article>
  )
}

function PendingCard({
  device,
  selected,
  onSelect,
  onDetails,
}: {
  device: DeviceV2View
  selected: boolean
  onSelect: () => void
  onDetails: () => void
}) {
  const stage = installStage(device)
  const registration = pendingRegistrationFacts(device)
  const spki = device.identity.spkiSha256
  return (
    <article
      className={`sh-device-pending${selected ? ' is-current' : ''}`}
      data-device-pending={device.id}
      data-device-legacy={registration.legacy ? 'true' : 'false'}
    >
      <button
        type="button"
        className="sh-device-pick"
        data-device-pick={device.id}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <strong>{device.name}</strong>
        <span>
          {identityLabel(device.approval.state)}
          {registration.legacy ? ' · 旧登记' : ''}
        </span>
      </button>
      <p>安装 · {installLabel(stage)}</p>
      <p className="sh-device-mono">自报：{selfReportLine(device)}</p>
      <code className="sh-device-fingerprint" title={spki ?? '缺失'}>
        {spki ?? (registration.legacy ? '旧登记 · 无权威 SPKI' : '权威 SPKI 缺失')}
      </code>
      {spki === undefined ? (
        <p className="sh-device-note" data-device-pending-hint>
          {registration.fingerprintCopy}
        </p>
      ) : null}
      <p className="sh-device-mono">
        revision {device.approval.revision} · {device.approval.enrollmentId}
      </p>
      <div className="sh-device-pending-actions">
        <button
          type="button"
          className="sh-button"
          data-device-approve-entry={device.id}
          onClick={onDetails}
        >
          查看并核对申请
        </button>
      </div>
    </article>
  )
}

function InactiveCard({
  device,
  selected,
  onSelect,
  onDetails,
}: {
  device: DeviceV2View
  selected: boolean
  onSelect: () => void
  onDetails: () => void
}) {
  const connection = connectionFacts(device)
  return (
    <article
      className={`sh-device-pending${selected ? ' is-current' : ''}`}
      data-device-inactive={device.approval.state}
      data-device-inactive-card={device.id}
    >
      <button
        type="button"
        className="sh-device-pick"
        data-device-pick={device.id}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <strong>{device.name}</strong>
        <span>{identityLabel(device.approval.state)}</span>
      </button>
      <p>连接 · {connection.label}</p>
      <p className="sh-device-mono">正文样本不刷新；不代表本地文件已删除或进程已终止。</p>
      <div className="sh-device-pending-actions">
        <button type="button" className="sh-button" onClick={onDetails}>
          查看详情
        </button>
      </div>
    </article>
  )
}

function selfReportLine(device: DeviceV2View): string {
  const os = device.capabilities['os']
  const arch = device.capabilities['arch']
  const parts = [os, arch].filter((value): value is string => typeof value === 'string' && value.length > 0)
  return parts.length === 0 ? '未上报系统信息' : parts.join(' · ')
}
