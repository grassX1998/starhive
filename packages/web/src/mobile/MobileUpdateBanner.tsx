import { useState, type ReactNode } from 'react'

import type { DesktopUpdateState } from '../lib/clientBridge'

export interface MobileUpdateBannerProps {
  updateState: DesktopUpdateState
  onInstall: () => Promise<void>
  onDismiss: (version: string) => Promise<unknown>
  onToast: (message: string) => void
}

/**
 * 移动端顶部轻量就绪横幅：
 * 仅在更新资源已就绪（`mode: 'hot'` Web 热更或 `mode: 'shell'` APK 安装包）且用户未忽略该版本时展示，
 * 自然位于顶栏上方不遮挡操作按钮。
 */
export function MobileUpdateBanner(props: MobileUpdateBannerProps): ReactNode {
  const { updateState, onInstall, onDismiss, onToast } = props
  const [submitting, setSubmitting] = useState(false)

  const version = updateState.version?.trim()
  const isReady = updateState.status === 'downloaded' || updateState.status === 'installing'
  if (!isReady || !version || updateState.dismissedVersion === version) {
    return null
  }

  const isHot = updateState.mode === 'hot'
  const installing = submitting || updateState.status === 'installing'
  const bannerText = isHot ? `新界面 v${version} 已就绪` : `v${version} 已就绪`
  const actionLabel = isHot
    ? installing
      ? '刷新中…'
      : '立即刷新'
    : installing
      ? '安装中…'
      : '立即更新'

  const handleInstall = async (): Promise<void> => {
    setSubmitting(true)
    try {
      await onInstall()
    } catch (error) {
      onToast(error instanceof Error ? error.message : isHot ? '应用界面热更新失败' : '启动更新安装失败')
    } finally {
      setSubmitting(false)
    }
  }

  const handleDismiss = async (): Promise<void> => {
    try {
      await onDismiss(version)
    } catch (error) {
      onToast(error instanceof Error ? error.message : '忽略更新提示失败')
    }
  }

  return (
    <div
      className="m-update-banner"
      role="status"
      data-testid="mobile-update-banner"
      data-update-mode={isHot ? 'hot' : 'shell'}
    >
      <span className="m-update-banner-dot" aria-hidden="true" />
      <span className="m-update-banner-text" data-testid="mobile-update-banner-text">
        {bannerText}
      </span>
      <button
        type="button"
        className="m-update-banner-action"
        data-testid="mobile-update-banner-install"
        disabled={installing}
        onClick={() => void handleInstall()}
      >
        {actionLabel}
      </button>
      <button
        type="button"
        className="m-update-banner-dismiss"
        data-testid="mobile-update-banner-dismiss"
        aria-label="忽略此版本"
        title="忽略此版本"
        onClick={() => void handleDismiss()}
      >
        ✕
      </button>
    </div>
  )
}
