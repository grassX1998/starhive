import {
  normalizeQuotaSnapshotAt,
  type AccountClusterStatus,
  type AccountPatchRequest,
  type AccountShareScope,
  type DeviceSummary,
  type LocalAdoptableAccount,
  type QuotaWindow,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { formatQuotaResetCountdown } from '../../../hooks/useSubscriptionAccounts'
import { Icon } from '../../../icons'
import { Modal } from '../../Modal'

export interface AccountPoolSectionProps {
  engine: SubscriptionAccountEngine
  accounts: readonly AccountClusterStatus[]
  adoptable: readonly LocalAdoptableAccount[]
  devices: readonly DeviceSummary[]
  canWrite: boolean
  refreshingIds: Readonly<Record<string, boolean>>
  adoptingKeys: Readonly<Record<string, boolean>>
  busyIds: Readonly<Record<string, boolean>>
  onAddAccount: () => void
  onReloginAccount: (account: SubscriptionAccountConfig) => void
  onAdoptLocal: (item: LocalAdoptableAccount) => void
  onToggleEnabled: (account: SubscriptionAccountConfig, enabled: boolean) => void
  onUpdateAccount: (accountId: string, patch: AccountPatchRequest) => Promise<boolean>
  onDeleteAccount: (account: SubscriptionAccountConfig) => Promise<boolean>
  onRefreshQuota: (accountId: string) => void
}

function shareScopeLabel(
  account: SubscriptionAccountConfig,
  devices: readonly DeviceSummary[],
): string {
  if (account.sharedTo === 'all') return '全集群共享'
  const others = account.sharedTo.filter(id => id !== account.hostDeviceId)
  if (others.length === 0) return '仅宿主机'
  if (others.length === 1) {
    const name = devices.find(d => d.deviceId === others[0])?.hostname ?? others[0]
    return `共享给 ${name}`
  }
  return `共享给 ${others.length} 台节点`
}

function quotaBarTone(usedPercent: number): 'ok' | 'warn' | 'err' {
  if (usedPercent >= 90) return 'err'
  if (usedPercent >= 75) return 'warn'
  return 'ok'
}

function formatWindowTitle(engine: SubscriptionAccountEngine, win: QuotaWindow): string {
  if (engine === 'agy') {
    const trimmed = win.label.trim()
    if (win.scope === 'gemini') {
      return /^gemini$/i.test(trimmed) ? 'Gemini (5h)' : `Gemini · ${trimmed}`
    }
    if (win.scope === '3p') {
      return /^3p$/i.test(trimmed) ? '3P · Claude/GPT (5h)' : `3P (Claude/GPT) · ${trimmed}`
    }
  }
  return win.label
}

function AccountEditModal(props: {
  account: SubscriptionAccountConfig
  devices: readonly DeviceSummary[]
  saving: boolean
  onClose: () => void
  onSave: (patch: AccountPatchRequest) => Promise<void>
}): ReactNode {
  const { account, devices, saving, onClose, onSave } = props
  const [label, setLabel] = useState(account.label)
  const [shareMode, setShareMode] = useState<'all' | 'custom'>(
    account.sharedTo === 'all' ? 'all' : 'custom',
  )
  const [selectedPeers, setSelectedPeers] = useState<string[]>(
    account.sharedTo === 'all'
      ? devices.filter(d => d.deviceId !== account.hostDeviceId).map(d => d.deviceId)
      : account.sharedTo.filter(id => id !== account.hostDeviceId),
  )
  const [maxConcurrent, setMaxConcurrent] = useState(
    account.maxConcurrent !== undefined ? String(account.maxConcurrent) : '',
  )
  const [egressHint, setEgressHint] = useState(account.egressHint ?? '')

  const peerDevices = devices.filter(d => d.deviceId !== account.hostDeviceId)
  const togglePeer = (deviceId: string): void => {
    setSelectedPeers(prev =>
      prev.includes(deviceId) ? prev.filter(id => id !== deviceId) : [...prev, deviceId],
    )
  }

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    const trimmedLabel = label.trim()
    if (trimmedLabel.length === 0) return
    const nextSharedTo: AccountShareScope = shareMode === 'all' ? 'all' : selectedPeers
    const parsedMax = maxConcurrent.trim() === '' ? null : Number.parseInt(maxConcurrent.trim(), 10)
    const normalizedMax =
      parsedMax !== null && Number.isFinite(parsedMax) && parsedMax >= 1 && parsedMax <= 64
        ? parsedMax
        : null
    const trimmedHint = egressHint.trim()
    await onSave({
      label: trimmedLabel,
      sharedTo: nextSharedTo,
      maxConcurrent: normalizedMax,
      egressHint: trimmedHint.length > 0 ? trimmedHint : null,
    })
  }

  return (
    <Modal label={`编辑订阅账号 · ${account.label}`} className="acct-edit-dlg" onClose={onClose}>
      <div className="dh">
        <Icon name={account.engine} />
        <h2>编辑订阅账号</h2>
        <button type="button" className="ib" aria-label="关闭" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <form onSubmit={event => void handleSubmit(event)}>
        <div className="db acct-edit-body">
          <label className="field">
            <span>账号名称</span>
            <input
              type="text"
              className="inp"
              data-testid="account-edit-label-input"
              value={label}
              maxLength={128}
              required
              onChange={event => setLabel(event.target.value)}
            />
          </label>

          <div className="field">
            <span>跨机共享范围</span>
            <div className="acct-share-radios" role="radiogroup" aria-label="跨机共享范围">
              <label className="acct-radio-opt">
                <input
                  type="radio"
                  name="shareMode"
                  checked={shareMode === 'all'}
                  data-testid="account-share-all"
                  onChange={() => setShareMode('all')}
                />
                <span>全集群节点可用（默认，仅借用短期 access_token）</span>
              </label>
              <label className="acct-radio-opt">
                <input
                  type="radio"
                  name="shareMode"
                  checked={shareMode === 'custom'}
                  data-testid="account-share-custom"
                  onChange={() => setShareMode('custom')}
                />
                <span>仅宿主机 / 指定节点白名单</span>
              </label>
            </div>
            {shareMode === 'custom' ? (
              <div className="acct-peer-checklist" data-testid="account-share-peers">
                {peerDevices.length === 0 ? (
                  <span className="muted small">当前无其他入域节点（仅宿主机本机可用）</span>
                ) : (
                  peerDevices.map(dev => (
                    <label key={dev.deviceId} className="acct-peer-item">
                      <input
                        type="checkbox"
                        checked={selectedPeers.includes(dev.deviceId)}
                        onChange={() => togglePeer(dev.deviceId)}
                      />
                      <span>{dev.hostname}</span>
                      <span className="muted small">{dev.status === 'online' ? '在线' : '离线'}</span>
                    </label>
                  ))
                )}
              </div>
            ) : null}
            <div className="acct-egress-tip" role="note">
              <Icon name="warn" />
              <span>
                风控提示：跨机共享同一订阅账号时，建议共享节点配置相同的出口代理或 Tailnet Exit
                Node，避免多地 IP 并发触发上游账号验证。
              </span>
            </div>
          </div>

          <div className="acct-edit-grid">
            <label className="field">
              <span>软并发上限（可选，1–64）</span>
              <input
                type="number"
                className="inp"
                min={1}
                max={64}
                placeholder="不限"
                data-testid="account-edit-max-concurrent"
                value={maxConcurrent}
                onChange={event => setMaxConcurrent(event.target.value)}
              />
            </label>
            <label className="field">
              <span>出口/代理备注（纯展示，禁填密码）</span>
              <input
                type="text"
                className="inp"
                maxLength={128}
                placeholder="如：香港出口代理"
                data-testid="account-edit-egress-hint"
                value={egressHint}
                onChange={event => setEgressHint(event.target.value)}
              />
            </label>
          </div>
        </div>
        <div className="df">
          <button type="button" className="btn" disabled={saving} onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            className="btn pri"
            data-testid="account-edit-save-btn"
            disabled={saving || label.trim().length === 0}
          >
            {saving ? '保存中…' : '保存更改'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

export function AccountPoolSection(props: AccountPoolSectionProps): ReactNode {
  const { engine, accounts, adoptable, devices, canWrite } = props
  const [editing, setEditing] = useState<SubscriptionAccountConfig | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  const onlineDevices = devices.filter(d => d.status === 'online')
  const engineAccounts = accounts.filter(item => item.account.engine === engine)
  const engineAdoptable = adoptable.filter(item => item.engine === engine)

  return (
    <div className="acct-pool" data-testid={`account-pool-${engine}`}>
      <div className="gi acct-pool-hd">
        <div className="l">
          <span className="acct-pool-title">
            <b>订阅账号池</b>
            <span className="pill na">{`${engineAccounts.length} 个账号`}</span>
          </span>
          <small>
            宿主机单主托管 refresh_token，域内节点按需租借短期令牌并按 Quota 自动调度与故障转移。
          </small>
        </div>
        {canWrite ? (
          <button
            type="button"
            className="btn sm pri"
            data-testid={`account-add-btn-${engine}`}
            disabled={onlineDevices.length === 0}
            title={onlineDevices.length === 0 ? '需要至少一台在线节点发起 OAuth 登录' : undefined}
            onClick={props.onAddAccount}
          >
            <Icon name="plus" />
            添加账号
          </button>
        ) : null}
      </div>

      {engineAdoptable.length > 0 ? (
        <div className="acct-adopt-list" data-testid={`account-adopt-list-${engine}`}>
          {engineAdoptable.map(item => {
            const key = `${item.deviceId}:${item.engine}`
            const adopting = props.adoptingKeys[key] === true
            return (
              <div
                key={key}
                className="acct-adopt-banner"
                data-testid={`account-adopt-${engine}-${item.deviceId}`}
              >
                <div className="acct-adopt-info">
                  <Icon name="check" />
                  <span>
                    检测到 <b>{item.hostname}</b> 已有本机登录
                    {item.account !== undefined ? `（${item.account}）` : ''}，尚未纳入跨机账号池
                  </span>
                </div>
                {canWrite ? (
                  <button
                    type="button"
                    className="btn sm pri"
                    data-testid={`account-adopt-btn-${engine}-${item.deviceId}`}
                    disabled={adopting}
                    onClick={() => props.onAdoptLocal(item)}
                  >
                    {adopting ? '纳管中…' : '一键纳管到账号池并共享'}
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}

      {engineAccounts.length === 0 ? (
        <div className="gi acct-empty">
          <span className="muted small">
            暂未配置订阅账号；未配置时各节点自动回退使用各自本机登录（零配置兼容）。
          </span>
        </div>
      ) : (
        <div className="acct-rows">
          {engineAccounts.map(item => {
            const { account, hostHostname, hostOnline, authState, authError, activeSessions } = item
            const quota =
              item.quota !== undefined ? normalizeQuotaSnapshotAt(item.quota, nowMs) : undefined
            const refreshing = props.refreshingIds[account.id] === true
            const busy = props.busyIds[account.id] === true
            const isDeletingConfirm = confirmDeleteId === account.id
            const isAlert =
              authState === 'expired' ||
              authState === 'missing' ||
              authState === 'error' ||
              quota?.state === 'blocked'

            return (
              <div
                key={account.id}
                className={`gi acct-row${account.enabled ? '' : ' is-disabled'}${isAlert ? ' is-alert' : ''}`}
                data-testid={`account-row-${account.id}`}
              >
                <div className="acct-row-main">
                  <div className="acct-row-head">
                    <span className="acct-label">{account.label}</span>
                    {account.accountEmail !== undefined ? (
                      <span className="acct-email muted small">{account.accountEmail}</span>
                    ) : null}
                    <span className="pill na">
                      {account.storageKind === 'host-home' ? '本机纳管' : '独立托管'}
                    </span>
                    <span className="pill na" title={`宿主机：${hostHostname}`}>
                      <span className={`dot${hostOnline ? '' : ' off'}`} />
                      {hostHostname}
                    </span>
                    <span
                      className={`pill ${account.sharedTo === 'all' ? 'ok' : 'na'}`}
                      data-testid={`account-share-badge-${account.id}`}
                    >
                      {shareScopeLabel(account, devices)}
                    </span>
                    {activeSessions > 0 || account.maxConcurrent !== undefined ? (
                      <span className="pill na">
                        {account.maxConcurrent !== undefined
                          ? `并发 ${activeSessions}/${account.maxConcurrent}`
                          : `${activeSessions} 活跃会话`}
                      </span>
                    ) : null}
                    {account.egressHint !== undefined ? (
                      <span className="pill na" title={`出口备注：${account.egressHint}`}>
                        {account.egressHint}
                      </span>
                    ) : null}
                    {!account.enabled ? <span className="pill na">已停用</span> : null}
                    {!hostOnline ? <span className="pill need">宿主机离线</span> : null}
                    {authState === 'expired' ? (
                      <span className="pill fail" title={authError}>
                        <Icon name="warn" />
                        登录已过期
                      </span>
                    ) : authState === 'missing' ? (
                      <span className="pill fail" title={authError}>
                        <Icon name="warn" />
                        凭据缺失
                      </span>
                    ) : authState === 'error' ? (
                      <span className="pill fail" title={authError}>
                        <Icon name="warn" />
                        认证异常
                      </span>
                    ) : null}
                    {quota?.state === 'blocked' ? (
                      <span className="pill fail" title={quota.detail}>
                        <Icon name="warn" />
                        账号受限 / 需验证
                      </span>
                    ) : null}
                  </div>

                  {quota !== undefined && quota.windows.length > 0 ? (
                    <div className="acct-quota-list" data-testid={`account-quota-${account.id}`}>
                      {quota.windows.map(win => {
                        const tone = quotaBarTone(win.usedPercent)
                        const resetLabel = formatQuotaResetCountdown(win.resetsAtMs, nowMs)
                        return (
                          <div key={win.key} className="acct-quota-item">
                            <span className="acct-quota-name">
                              {formatWindowTitle(engine, win)}
                            </span>
                            <div
                              className="acct-quota-bar"
                              role="progressbar"
                              aria-label={formatWindowTitle(engine, win)}
                              aria-valuenow={win.usedPercent}
                              aria-valuemin={0}
                              aria-valuemax={100}
                            >
                              <span
                                className={`acct-quota-fill tone-${tone}`}
                                style={{ width: `${Math.min(100, Math.max(0, win.usedPercent))}%` }}
                              />
                            </div>
                            <span className={`acct-quota-pct mono tone-${tone}`}>
                              {`${win.usedPercent}%`}
                            </span>
                            {resetLabel !== undefined ? (
                              <span className="acct-quota-reset muted small">{resetLabel}</span>
                            ) : null}
                          </div>
                        )
                      })}
                    </div>
                  ) : quota?.detail !== undefined ? (
                    <div className="muted small acct-quota-detail">{quota.detail}</div>
                  ) : null}
                </div>

                <div className="acct-row-ops">
                  {canWrite && (authState === 'expired' || authState === 'missing') && hostOnline ? (
                    <button
                      type="button"
                      className="btn sm pri"
                      data-testid={`account-relogin-${account.id}`}
                      onClick={() => props.onReloginAccount(account)}
                    >
                      重新登录
                    </button>
                  ) : null}

                  {canWrite ? (
                    <button
                      type="button"
                      className={`btn sm${account.enabled ? '' : ' pri'}`}
                      data-testid={`account-toggle-${account.id}`}
                      disabled={busy}
                      onClick={() => props.onToggleEnabled(account, !account.enabled)}
                    >
                      {account.enabled ? '停用' : '启用'}
                    </button>
                  ) : null}

                  {canWrite && hostOnline ? (
                    <button
                      type="button"
                      className="btn sm ghost"
                      data-testid={`account-refresh-${account.id}`}
                      title="立即刷新 Quota 与认证态"
                      aria-label={`刷新 ${account.label} Quota`}
                      disabled={refreshing}
                      onClick={() => props.onRefreshQuota(account.id)}
                    >
                      {refreshing ? <span className="spin" /> : <Icon name="refresh" />}
                    </button>
                  ) : null}

                  {canWrite ? (
                    <button
                      type="button"
                      className="btn sm ghost"
                      data-testid={`account-edit-${account.id}`}
                      disabled={busy}
                      onClick={() => setEditing(account)}
                    >
                      设置
                    </button>
                  ) : null}

                  {canWrite ? (
                    isDeletingConfirm ? (
                      <>
                        <button
                          type="button"
                          className="btn sm dang"
                          data-testid={`account-delete-confirm-${account.id}`}
                          disabled={busy}
                          onClick={() => {
                            void props.onDeleteAccount(account).then(ok => {
                              if (ok) setConfirmDeleteId(null)
                            })
                          }}
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          className="btn sm ghost"
                          disabled={busy}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn sm ghost"
                        data-testid={`account-delete-${account.id}`}
                        aria-label={`删除 ${account.label}`}
                        title="删除账号"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(account.id)}
                      >
                        <Icon name="trash" />
                      </button>
                    )
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {editing !== null ? (
        <AccountEditModal
          account={editing}
          devices={devices}
          saving={props.busyIds[editing.id] === true}
          onClose={() => setEditing(null)}
          onSave={async patch => {
            const ok = await props.onUpdateAccount(editing.id, patch)
            if (ok) setEditing(null)
          }}
        />
      ) : null}
    </div>
  )
}
