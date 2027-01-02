import type {
  DeviceSummary,
  EngineLoginMethod,
  SubscriptionAccountEngine,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { Icon } from '../../icons'

export interface LoginMethodOption {
  value: EngineLoginMethod
  label: string
}

export interface AccountLoginSetupFormProps {
  engine: SubscriptionAccountEngine
  onlineDevices: readonly DeviceSummary[]
  allDevices: readonly DeviceSummary[]
  hostDeviceId: string
  accountLabel: string
  shareMode: 'all' | 'custom'
  selectedPeers: readonly string[]
  method: EngineLoginMethod
  methodOptions: readonly LoginMethodOption[]
  onHostDeviceChange: (deviceId: string) => void
  onAccountLabelChange: (label: string) => void
  onShareModeChange: (mode: 'all' | 'custom') => void
  onTogglePeer: (deviceId: string) => void
  onMethodChange: (method: EngineLoginMethod) => void
}

/** 添加订阅账号前的宿主机、账号名称与跨机共享范围设置表单。 */
export function AccountLoginSetupForm(props: AccountLoginSetupFormProps): ReactNode {
  const {
    engine,
    onlineDevices,
    allDevices,
    hostDeviceId,
    accountLabel,
    shareMode,
    selectedPeers,
    method,
    methodOptions,
  } = props
  const peerDevices = allDevices.filter(d => d.deviceId !== hostDeviceId)

  return (
    <div className="acct-login-setup" data-testid="account-login-setup">
      <label className="field">
        <span>凭据宿主机（唯一保存 refresh_token）</span>
        <select
          className="sel"
          data-testid="account-login-host-select"
          value={hostDeviceId}
          onChange={event => props.onHostDeviceChange(event.target.value)}
        >
          {onlineDevices.map(dev => (
            <option key={dev.deviceId} value={dev.deviceId}>
              {`${dev.hostname} (${dev.os}/${dev.arch})`}
            </option>
          ))}
        </select>
      </label>

      <label className="field">
        <span>账号名称（可选，留空自动使用邮箱或主机名）</span>
        <input
          type="text"
          className="inp"
          data-testid="account-login-label-input"
          maxLength={128}
          placeholder={engine === 'agy' ? '如：主力 Google Pro' : '如：工作 ChatGPT Plus'}
          value={accountLabel}
          onChange={event => props.onAccountLabelChange(event.target.value)}
        />
      </label>

      <div className="field">
        <span>跨机共享范围</span>
        <div className="acct-share-radios" role="radiogroup" aria-label="共享范围">
          <label className="acct-radio-opt">
            <input
              type="radio"
              name="newShareMode"
              checked={shareMode === 'all'}
              onChange={() => props.onShareModeChange('all')}
            />
            <span>全集群节点可用（默认，跨机即用）</span>
          </label>
          <label className="acct-radio-opt">
            <input
              type="radio"
              name="newShareMode"
              checked={shareMode === 'custom'}
              onChange={() => props.onShareModeChange('custom')}
            />
            <span>仅宿主机 / 指定节点白名单</span>
          </label>
        </div>
        {shareMode === 'custom' ? (
          <div className="acct-peer-checklist">
            {peerDevices.length === 0 ? (
              <span className="muted small">当前无其他入域节点（仅宿主机本机可用）</span>
            ) : (
              peerDevices.map(dev => (
                <label key={dev.deviceId} className="acct-peer-item">
                  <input
                    type="checkbox"
                    checked={selectedPeers.includes(dev.deviceId)}
                    onChange={() => props.onTogglePeer(dev.deviceId)}
                  />
                  <span>{dev.hostname}</span>
                </label>
              ))
            )}
          </div>
        ) : null}
        <div className="acct-egress-tip" role="note">
          <Icon name="warn" />
          <span>
            风控提示：跨机共享时建议相关节点配置相同出口代理或 Tailnet Exit Node，降低多地 IP
            并发触发上游风控的概率。
          </span>
        </div>
      </div>

      {methodOptions.length > 1 ? (
        <div className="login-methods" role="tablist" aria-label="登录方式">
          {methodOptions.map(opt => (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={method === opt.value}
              className={`chip${method === opt.value ? ' on' : ''}`}
              onClick={() => props.onMethodChange(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
