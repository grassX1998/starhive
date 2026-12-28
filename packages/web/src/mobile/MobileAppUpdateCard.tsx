import { useState, type ReactNode } from 'react'

import { useNativeClientUpdate } from '../hooks/useDesktopClientUpdate'
import type { AutoUpdatePolicy } from '../lib/clientBridge'
import { Button, StatusDot } from '../ui'

export interface MobileAppUpdateCardProps {
  onToast: (message: string) => void
}

const POLICY_OPTIONS: readonly { value: AutoUpdatePolicy; label: string }[] = [
  { value: 'wifi_only', label: '仅 Wi-Fi' },
  { value: 'always', label: '始终' },
  { value: 'manual', label: '仅手动' },
]

/**
 * 移动端设置页自动更新卡片：
 * 展示当前客户端版本、实时检查/下载进度条、3 档自动下载策略切换（仅 Wi-Fi / 始终 / 仅手动）与一键安装按钮。
 */
export function MobileAppUpdateCard(props: MobileAppUpdateCardProps): ReactNode {
  const {
    hostKind,
    supportsNativeUpdates,
    appVersion,
    shellVersion,
    bundleSource,
    updateState,
    checkForUpdates,
    installUpdate,
    setAutoUpdatePolicy,
  } = useNativeClientUpdate()
  const [submitting, setSubmitting] = useState(false)
  const [updatingPolicy, setUpdatingPolicy] = useState(false)

  if (!supportsNativeUpdates) return null

  const activePolicy: AutoUpdatePolicy = updateState.policy ?? 'wifi_only'
  const isHot = updateState.mode === 'hot'
  const progress = Math.max(0, Math.min(100, updateState.progress ?? 0))
  const busy =
    submitting ||
    updateState.status === 'checking' ||
    updateState.status === 'downloading' ||
    updateState.status === 'installing'

  const statusTone =
    updateState.status === 'downloaded'
      ? 'ok'
      : updateState.status === 'error'
        ? 'err'
        : updateState.status === 'downloading' ||
            updateState.status === 'checking' ||
            updateState.status === 'installing'
          ? 'warn'
          : 'idle'

  let subtitle = '已开启后台静默检查，界面热更新将在下次启动自动生效'
  if (updateState.status === 'checking') {
    subtitle = '正在检查 GitHub Releases 最新版本…'
  } else if (updateState.status === 'available') {
    if (isHot) {
      subtitle =
        activePolicy === 'wifi_only'
          ? `发现新界面 v${updateState.version ?? ''}，将在 Wi-Fi 下静默热更，也可立即更新`
          : `发现新界面 v${updateState.version ?? ''}，点击下方按钮立即热更新`
    } else {
      subtitle =
        activePolicy === 'wifi_only'
          ? `发现新版本 v${updateState.version ?? ''}，将在 Wi-Fi 下自动预下载，也可手动安装`
          : `发现新版本 v${updateState.version ?? ''}，点击下方按钮下载并安装`
    }
  } else if (updateState.status === 'downloading') {
    subtitle = isHot
      ? `正在静默下载并校验新界面 v${updateState.version ?? ''}（${progress}%）…`
      : `正在后台下载并校验 v${updateState.version ?? ''}（${progress}%）…`
  } else if (updateState.status === 'downloaded') {
    subtitle = isHot
      ? `新界面 v${updateState.version ?? ''} 已校验就绪，下次启动将自动生效，也可立即刷新`
      : `v${updateState.version ?? ''} 已完成 SHA-256 校验，点击即可一键安装`
  } else if (updateState.status === 'installing') {
    subtitle = isHot
      ? `正在刷新应用新界面 v${updateState.version ?? ''}…`
      : `正在调用系统安装器更新至 v${updateState.version ?? ''}…`
  } else if (updateState.status === 'error') {
    subtitle = updateState.error ?? '更新检查或安装异常，请稍后重试'
  }

  const buttonLabel =
    updateState.status === 'checking'
      ? '正在检查更新…'
      : updateState.status === 'downloading'
        ? `下载中 ${progress}%`
        : updateState.status === 'installing' || submitting
          ? isHot
            ? '正在刷新…'
            : '正在安装…'
          : updateState.status === 'downloaded'
            ? isHot
              ? `立即刷新 v${updateState.version ?? ''}`
              : `立即安装 v${updateState.version ?? ''}`
            : updateState.status === 'available'
              ? isHot
                ? `更新界面 v${updateState.version ?? ''}`
                : `下载并安装 v${updateState.version ?? ''}`
              : updateState.status === 'error'
                ? '重试检查'
                : '检查更新'

  const handleAction = async (): Promise<void> => {
    setSubmitting(true)
    try {
      if (updateState.status === 'downloaded' || updateState.status === 'available') {
        await installUpdate()
        return
      }
      const res = await checkForUpdates()
      if (res.status === 'idle') props.onToast('当前已是最新版本')
      if (res.status === 'error') props.onToast(res.error ?? '检查更新失败')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }

  const handlePolicyChange = async (nextPolicy: AutoUpdatePolicy): Promise<void> => {
    if (nextPolicy === activePolicy || updatingPolicy) return
    setUpdatingPolicy(true)
    try {
      await setAutoUpdatePolicy(nextPolicy)
      const label = POLICY_OPTIONS.find(o => o.value === nextPolicy)?.label ?? nextPolicy
      props.onToast(`自动下载策略已切换为「${label}」`)
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '更新策略保存失败')
    } finally {
      setUpdatingPolicy(false)
    }
  }

  return (
    <section style={{ marginBottom: 18 }}>
      <h4 style={{ margin: '0 0 8px' }}>客户端自动更新</h4>
      <div className="m-card" style={{ cursor: 'default' }} data-testid="mobile-app-update-card">
        <div className="m-card-row">
          <StatusDot tone={statusTone} />
          <span className="m-card-title">Starhive 客户端</span>
          {appVersion !== undefined ? (
            <span className="pill" data-testid="mobile-update-current-version" style={{ fontSize: 11, padding: '2px 7px' }}>
              v{appVersion}
            </span>
          ) : null}
        </div>

        {shellVersion !== undefined ? (
          <div className="m-card-meta" data-testid="mobile-update-shell-version">
            <span>
              界面 v{appVersion ?? shellVersion}
              {bundleSource === 'bundle' ? '（热更）' : '（内置）'} · 原生壳 v{shellVersion}
            </span>
          </div>
        ) : null}

        <div className="m-card-meta" data-testid="mobile-update-status-text">
          <span>{subtitle}</span>
        </div>

        {updateState.status === 'downloading' ? (
          <div className="m-update-progress-track" data-testid="mobile-update-progress" aria-label={`下载进度 ${progress}%`}>
            <div className="m-update-progress-bar" style={{ width: `${progress}%` }} />
          </div>
        ) : null}

        {hostKind === 'android' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
            <span className="muted small">后台自动下载策略</span>
            <div className="m-segmented" role="radiogroup" aria-label="后台自动下载策略">
              {POLICY_OPTIONS.map(opt => {
                const selected = activePolicy === opt.value
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`m-segmented-btn${selected ? ' active' : ''}`}
                    data-testid={`mobile-update-policy-${opt.value}`}
                    disabled={updatingPolicy}
                    onClick={() => void handlePolicyChange(opt.value)}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}

        <div className="m-inline-actions" style={{ marginTop: 4 }}>
          <Button
            size="sm"
            variant={
              updateState.status === 'downloaded' || updateState.status === 'available'
                ? 'primary'
                : 'default'
            }
            style={{ minHeight: 40, flex: 1 }}
            data-testid="mobile-update-action-btn"
            loading={busy}
            disabled={busy}
            onClick={() => void handleAction()}
          >
            {buttonLabel}
          </Button>
        </div>
      </div>
    </section>
  )
}
