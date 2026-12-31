import {
  MAX_DEVICE_NAME_CHARS,
  type ConfigResponse,
  type DeviceSummary,
  type GitHubReleasesResponse,
  type TailnetPolicyStateResponse,
  type UpdateRecord,
} from '@starhive/protocol'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import {
  deviceStatusText,
  formatDateTime,
  formatGigabytes,
  isUpdateStaleForDevice,
  updateDetail,
  updateHeadline,
  type ConnectionPhase,
} from '../copy'
import { Icon } from '../icons'
import { DeviceIcon } from './DeviceIcon'
import { Modal } from './Modal'
import { ReleaseChangelogBody } from './settings/ReleaseChangelogBody'
import { metricSeverity } from '../lib/deviceMetrics'
import { humanError } from '../lib/errors'
import { ROOT_ONLY_REMOVE_DEVICE_HINT } from '../state/workspacePermissions'

export interface DeviceInfoDialogProps {
  device: DeviceSummary
  connection: ConnectionPhase
  config: ConfigResponse | undefined
  updates: UpdateRecord[]
  ackedUpdates: string[]
  availableVersion: string | undefined
  gatewayUpdating: boolean
  now: number
  api?: ApiClient
  canWrite?: boolean
  canRemoveDevice?: boolean
  onToast?: (message: string) => void
  onClose: () => void
  onUpdate: (version: string) => void
  onAck: (updateId: string) => void
  onNewSession: () => void
  onRunCommand: () => void
  onRemove: () => void
  onRename?: (name: string | null) => Promise<void>
  onToggleWeb?: (enabled: boolean) => Promise<void>
  onOpenNetworkPolicy?: (deviceId: string) => void
}

function percent(used: number, total: number): number {
  if (total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((used / total) * 100)))
}

function Meter({
  label,
  value,
  ratio,
}: {
  label: string
  value: string
  ratio?: number
}): ReactNode {
  const severity = metricSeverity(ratio)
  return (
    <div className={`meter is-${severity}`} data-severity={severity}>
      <div>
        <span>{label}</span>
        <span className="meter-val">{value}</span>
      </div>
      {ratio === undefined ? null : (
        <div className="bar">
          <i style={{ width: `${ratio}%` }} />
        </div>
      )}
    </div>
  )
}

export function DeviceInfoDialog(props: DeviceInfoDialogProps): ReactNode {
  const { device, connection, config, updates, ackedUpdates, now } = props
  const [togglingWeb, setTogglingWeb] = useState(false)
  const [githubState, setGithubState] = useState<GitHubReleasesResponse | undefined>(undefined)
  const [tailnetPolicy, setTailnetPolicy] = useState<TailnetPolicyStateResponse | undefined>(undefined)
  const [autoBusy, setAutoBusy] = useState(false)
  const [editingName, setEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState(device.hostname)
  const [renaming, setRenaming] = useState(false)
  const renameInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setEditingName(false)
    setNameDraft(device.hostname)
  }, [device.deviceId])

  useEffect(() => {
    if (!editingName) setNameDraft(device.hostname)
  }, [device.hostname, editingName])

  useEffect(() => {
    if (!editingName) return
    const input = renameInputRef.current
    if (input === null) return
    input.focus()
    input.select()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setEditingName(false)
      setNameDraft(device.hostname)
    }
    input.addEventListener('keydown', onKeyDown)
    return () => input.removeEventListener('keydown', onKeyDown)
  }, [device.hostname, editingName])

  const submitInlineRename = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (props.onRename === undefined || props.canWrite === false || renaming) return
    const trimmed = nameDraft.trim()
    setRenaming(true)
    try {
      await props.onRename(trimmed.length === 0 ? null : trimmed)
      setEditingName(false)
    } catch {
      // 错误提示由上层统一 toast，保持编辑态以便修改。
    } finally {
      setRenaming(false)
    }
  }

  useEffect(() => {
    const api = props.api
    if (api === undefined) return
    let cancelled = false
    if (typeof api.getGitHubReleases === 'function') {
      void api
        .getGitHubReleases()
        .then(result => {
          if (!cancelled) setGithubState(result)
        })
        .catch(() => undefined)
    }
    if (typeof api.getTailnetPolicy === 'function') {
      void api
        .getTailnetPolicy()
        .then(result => {
          if (!cancelled) setTailnetPolicy(result)
        })
        .catch(() => undefined)
    }
    return () => {
      cancelled = true
    }
  }, [props.api, device.deviceId])
  const online = device.status === 'online' && connection === 'open'
  const rawUpdate = updates.find(item => item.target === device.deviceId)
  const update = isUpdateStaleForDevice(rawUpdate, device.version) ? undefined : rawUpdate
  const acked = update !== undefined && ackedUpdates.includes(update.updateId)
  const metrics = online ? device.metrics : undefined
  const autoEnabled = githubState?.autoUpdate.devices[device.deviceId] ?? false
  const matchingRelease =
    props.availableVersion === undefined
      ? undefined
      : githubState?.releases.find(
          item =>
            item.version === props.availableVersion ||
            item.tagName === `v${props.availableVersion}` ||
            item.assets.some(asset => asset.kind === 'broker' && asset.version === props.availableVersion),
        )

  const toggleAutoUpdate = (enabled: boolean): void => {
    const api = props.api
    if (api === undefined) return
    setAutoBusy(true)
    void api
      .setAutoUpdate(device.deviceId, enabled)
      .then(res => {
        setGithubState(prev => (prev === undefined ? prev : { ...prev, autoUpdate: res.autoUpdate }))
        props.onToast?.(
          enabled ? `已开启「${device.hostname}」自动更新` : `已关闭「${device.hostname}」自动更新`,
        )
      })
      .catch((error: unknown) => {
        props.onToast?.(humanError(error))
      })
      .finally(() => setAutoBusy(false))
  }

  let updateSection: ReactNode
  if (update !== undefined && (update.status === 'pending' || update.status === 'running')) {
    updateSection = (
      <div className="note info" role="status">
        <span className="spin" aria-hidden="true" />
        <div>
          {updateHeadline(update, device.hostname)}
          <p className="small muted">{updateDetail(update)}</p>
        </div>
      </div>
    )
  } else if (
    update !== undefined &&
    !acked &&
    (update.status === 'rolled_back' || update.status === 'failed')
  ) {
    const failureDetail = update.detail?.trim()
    updateSection = (
      <div className="note warn" role="alert">
        <Icon name="warn" />
        <div>
          <b>{updateHeadline(update, device.hostname)}</b>
          <p>{updateDetail(update)}</p>
          {failureDetail !== undefined && failureDetail !== '' ? (
            <p className="small muted" data-testid="device-update-detail" style={{ marginTop: 4 }}>
              失败原因：{failureDetail}
            </p>
          ) : null}
          <p style={{ marginTop: 8 }}>
            <button
              type="button"
              className="btn sm"
              disabled={!online || props.gatewayUpdating}
              onClick={() => props.onUpdate(update.to)}
            >
              重试更新
            </button>{' '}
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                props.onAck(update.updateId)
                props.onClose()
              }}
            >
              知道了
            </button>
          </p>
        </div>
      </div>
    )
  } else if (update !== undefined && !acked && update.status === 'halted') {
    updateSection = (
      <div className="note err" role="alert">
        <Icon name="alert" />
        <div>
          <b>{updateHeadline(update, device.hostname)}</b>
          <p>{updateDetail(update)}</p>
          <details style={{ border: 0, padding: 0, marginTop: 6 }}>
            <summary>在设备上查看</summary>
            <p className="small">登录这台机器，查看 starhive 的更新日志，然后手动启动服务。</p>
          </details>
        </div>
      </div>
    )
  } else if (update !== undefined && !acked && update.status === 'unknown') {
    updateSection = (
      <div className="note info" role="status">
        <Icon name="q" />
        <div>
          <b>{updateHeadline(update, device.hostname)}</b>
          <p>{updateDetail(update)}</p>
        </div>
      </div>
    )
  } else if (props.availableVersion !== undefined) {
    updateSection = (
      <div className="note info">
        <Icon name="up" />
        <div style={{ flex: 1 }}>
          <b>有可用更新 {props.availableVersion}</b>
          <p className="small muted">更新时终端会短暂重连，会话不会丢失。</p>
        </div>
        <button
          type="button"
          className="btn pri sm"
          disabled={!online || props.gatewayUpdating}
          onClick={() => {
            if (props.availableVersion !== undefined) props.onUpdate(props.availableVersion)
          }}
        >
          更新
        </button>
      </div>
    )
  } else {
    updateSection = (
      <p className="muted small" style={{ marginTop: 12 }}>
        <Icon name="check" /> 已是最新版本
      </p>
    )
  }

  return (
    <Modal label={`${device.hostname} 的设备信息`} onClose={props.onClose}>
      <div className="dh">
        <DeviceIcon device={device} connection={connection} surface="card" />
        {editingName ? (
          <form className="dh-rename" onSubmit={event => void submitInlineRename(event)}>
            <input
              ref={renameInputRef}
              type="text"
              className="input"
              aria-label="设备名称"
              placeholder="留空恢复默认主机名"
              maxLength={MAX_DEVICE_NAME_CHARS}
              value={nameDraft}
              disabled={renaming}
              onChange={event => setNameDraft(event.target.value)}
            />
            <button
              type="submit"
              className="btn pri sm"
              disabled={props.canWrite === false || renaming}
            >
              保存
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={renaming}
              onClick={() => {
                setEditingName(false)
                setNameDraft(device.hostname)
              }}
            >
              取消
            </button>
          </form>
        ) : (
          <>
            <h2>{device.hostname}</h2>
            {props.onRename !== undefined ? (
              <button
                type="button"
                className="ib"
                disabled={props.canWrite === false}
                aria-label="重命名设备"
                title="重命名设备"
                onClick={() => {
                  setNameDraft(device.hostname)
                  setEditingName(true)
                }}
              >
                <Icon name="pencil" />
              </button>
            ) : null}
          </>
        )}
        <button type="button" className="ib" onClick={props.onClose} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db">
        <div className="muted">
          {deviceStatusText(device, connection, now)} · 版本 {device.version}
        </div>
        {metrics === undefined ? (
          <p className="muted small">
            {online
              ? '暂未收到资源占用数据。'
              : connection !== 'open'
                ? '连接恢复后显示资源占用。'
                : '离线时不显示资源占用。'}
          </p>
        ) : (
          <>
            {metrics.cpuPercent !== undefined ? (
              <Meter
                label="CPU"
                value={`${metrics.cpuPercent.toFixed(1)}%${
                  metrics.cpuCores !== undefined ? `（${metrics.cpuCores} 核）` : ''
                }${metrics.cpuLoad.load1 > 0 ? ` · 负载 ${metrics.cpuLoad.load1.toFixed(2)}` : ''}`}
                ratio={Math.max(0, Math.min(100, Math.round(metrics.cpuPercent)))}
              />
            ) : (
              <Meter label="CPU 负载" value={metrics.cpuLoad.load1.toFixed(2)} />
            )}
            <Meter
              label="内存"
              value={`${formatGigabytes(metrics.mem.usedBytes)} / ${formatGigabytes(metrics.mem.totalBytes)}`}
              ratio={percent(metrics.mem.usedBytes, metrics.mem.totalBytes)}
            />
            {metrics.disks !== undefined && metrics.disks.length > 0 ? (
              metrics.disks.map(disk => (
                <Meter
                  key={disk.mount}
                  label={metrics.disks!.length === 1 ? '磁盘' : `磁盘 (${disk.mount})`}
                  value={`${formatGigabytes(disk.usedBytes)} / ${formatGigabytes(disk.totalBytes)}`}
                  ratio={percent(disk.usedBytes, disk.totalBytes)}
                />
              ))
            ) : (
              <Meter
                label="磁盘"
                value={`${formatGigabytes(metrics.disk.usedBytes)} / ${formatGigabytes(metrics.disk.totalBytes)}`}
                ratio={percent(metrics.disk.usedBytes, metrics.disk.totalBytes)}
              />
            )}
          </>
        )}
        {updateSection}
        {matchingRelease !== undefined ? (
          <details>
            <summary>查看 {matchingRelease.tagName} 更新日志</summary>
            <ReleaseChangelogBody body={matchingRelease.body} />
          </details>
        ) : null}
        {githubState !== undefined ? (
          <div className="grp" style={{ marginTop: 12 }}>
            <div className="gi">
              <div className="l">
                自动更新服务
                <small>同步到新版本时自动平滑更新此设备端，会话不会丢失</small>
              </div>
              <label className="auto-toggle">
                <input
                  type="checkbox"
                  aria-label={`${device.hostname} 自动更新`}
                  checked={autoEnabled}
                  disabled={props.canWrite === false || autoBusy}
                  onChange={e => toggleAutoUpdate(e.target.checked)}
                />
                {autoEnabled ? '已开启' : '已关闭'}
              </label>
            </div>
          </div>
        ) : null}

        {tailnetPolicy !== undefined && tailnetPolicy.enabled ? (() => {
          const matchedNode =
            tailnetPolicy.nodes.find(n => n.deviceId === device.deviceId) ??
            (device.tailnet?.ip !== undefined
              ? tailnetPolicy.nodes.find(n => n.primaryIp === device.tailnet?.ip)
              : undefined)
          const nodePolicy =
            matchedNode !== undefined ? tailnetPolicy.model.nodePolicies[matchedNode.nodeId] : undefined
          const activeExposures = (nodePolicy?.exposures ?? []).filter(e => e.enabled)
          const pendingRoutes = (matchedNode?.availableRoutes ?? []).filter(
            r => !r.danger && !(nodePolicy?.routes[r.cidr]?.approved ?? r.approved),
          )
          return (
            <div className="grp" style={{ marginTop: 12 }}>
              <div className="gi">
                <div className="l">
                  域内网络与暴露接口
                  <small>
                    {matchedNode === undefined
                      ? '仅入域设备互访 · 默认最小权限'
                      : `已放行 ${activeExposures.length} 个业务接口${
                          activeExposures.length > 0
                            ? `（${activeExposures.map(e => `:${e.ports}`).join(', ')}）`
                            : ''
                        }${pendingRoutes.length > 0 ? ` · ${pendingRoutes.length} 条待审批路由` : ''}`}
                  </small>
                </div>
                {props.onOpenNetworkPolicy !== undefined ? (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      props.onClose()
                      props.onOpenNetworkPolicy?.(device.deviceId)
                    }}
                  >
                    管理策略 ↗
                  </button>
                ) : null}
              </div>
            </div>
          )
        })() : null}

        <details>
          <summary>详情</summary>
          <dl>
            <dt>系统</dt>
            <dd>
              {device.os} · {device.arch}
            </dd>
            <dt>设备 ID</dt>
            <dd style={{ fontFamily: 'var(--mono)' }}>{device.deviceId}</dd>
            {device.tailnet !== undefined && device.tailnet !== null ? (
              <>
                <dt>内网地址</dt>
                <dd style={{ fontFamily: 'var(--mono)' }}>
                  {device.tailnet.ip}
                  {device.tailnet.name !== undefined && device.tailnet.name !== ''
                    ? ` (${device.tailnet.name})`
                    : ''}
                </dd>
              </>
            ) : null}
            {device.linkMode !== undefined ? (
              <>
                <dt>连接方式</dt>
                <dd>
                  {device.linkMode === 'local'
                    ? '本机零拷贝直连'
                    : device.linkMode === 'direct'
                      ? 'P2P mTLS 直连'
                      : '中继转发'}
                </dd>
              </>
            ) : null}
            {device.webEnabled !== undefined ? (
              <>
                <dt>本地 Web</dt>
                <dd style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>
                    {device.webEnabled
                      ? `已开启（${device.webBind === 'tailnet' ? '内网' : '仅本机'} :${device.webPort ?? 8443}）`
                      : '未开启'}
                  </span>
                  {props.onToggleWeb !== undefined ? (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!online || togglingWeb}
                      onClick={() => {
                        const next = !device.webEnabled
                        if (
                          !next &&
                          device.linkMode === 'local' &&
                          !window.confirm('关闭当前正在访问的本机 Web 服务后，本页面将断开连接，确定继续吗？')
                        ) {
                          return
                        }
                        setTogglingWeb(true)
                        void props.onToggleWeb?.(next).finally(() => setTogglingWeb(false))
                      }}
                    >
                      {togglingWeb ? '切换中…' : device.webEnabled ? '关闭' : '开启'}
                    </button>
                  ) : null}
                </dd>
              </>
            ) : null}
            <dt>设置</dt>
            <dd>
              {config === undefined
                ? '暂时无法确认'
                : device.configRev === config.rev
                  ? '已同步'
                  : `等待同步${device.status === 'offline' ? '（上线后自动同步）' : ''}`}
            </dd>
            <dt>最近见到</dt>
            <dd>{formatDateTime(device.lastSeenAt)}</dd>
            {metrics?.sampledAt !== undefined ? (
              <>
                <dt>指标采样</dt>
                <dd>{formatDateTime(metrics.sampledAt)}</dd>
              </>
            ) : null}
          </dl>
        </details>
      </div>
      <div className="df">
        <div style={{ marginRight: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            className="btn danger"
            data-testid="device-info-remove-btn"
            disabled={props.canRemoveDevice === false || props.canWrite === false}
            title={props.canRemoveDevice === false ? ROOT_ONLY_REMOVE_DEVICE_HINT : undefined}
            onClick={props.onRemove}
          >
            <Icon name="trash" />
            移除设备
          </button>
          {props.canRemoveDevice === false ? (
            <span className="muted small" data-testid="device-info-remove-root-hint">
              {ROOT_ONLY_REMOVE_DEVICE_HINT}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="btn"
          disabled={!online}
          onClick={() => {
            props.onRunCommand()
          }}
        >
          <Icon name="run" />
          运行命令
        </button>
        <button type="button" className="btn pri" disabled={!online} onClick={props.onNewSession}>
          <Icon name="plus" />
          新会话
        </button>
      </div>
    </Modal>
  )
}
