import { useState, type ReactNode } from 'react'

import { useDesktopClientUpdate } from '../../hooks/useDesktopClientUpdate'
import { Icon } from '../../icons'
import { Button } from '../../ui'

export interface DesktopClientUpdateCardProps {
  onToast?: (message: string) => void
}

/**
 * 桌面客户端（Electron）独立更新卡片：
 * 仅在桌面壳环境内渲染，展示当前客户端版本、后台自动更新进度与一键安装重启按钮。
 */
export function DesktopClientUpdateCard(props: DesktopClientUpdateCardProps): ReactNode {
  const { isDesktop, appVersion, updateState, checkForUpdates, installUpdate } =
    useDesktopClientUpdate()
  const [installing, setInstalling] = useState(false)

  if (!isDesktop) return null

  const busy =
    installing ||
    updateState.status === 'checking' ||
    updateState.status === 'available' ||
    updateState.status === 'downloading'

  const handleAction = async (): Promise<void> => {
    if (updateState.status === 'downloaded') {
      setInstalling(true)
      try {
        await installUpdate()
      } finally {
        setInstalling(false)
      }
      return
    }
    const res = await checkForUpdates()
    if (res.status === 'idle') {
      props.onToast?.('当前桌面客户端已是最新版本')
    } else if (res.status === 'error' && res.error) {
      props.onToast?.(`检查桌面客户端更新失败：${res.error}`)
    }
  }

  const isHot = updateState.mode === 'hot'
  let subtitle = '已开启后台自动检查与免重装热更新'
  if (updateState.status === 'checking') {
    subtitle = '正在检查 GitHub Releases 最新版本…'
  } else if (updateState.status === 'available') {
    subtitle = isHot
      ? `发现新版本 v${updateState.version ?? ''}（免重装热更新），准备下载…`
      : `发现新版本 v${updateState.version ?? ''}，准备下载…`
  } else if (updateState.status === 'downloading') {
    subtitle = isHot
      ? `正在下载热更新包 v${updateState.version ?? ''}（${updateState.progress ?? 0}%）…`
      : `正在下载 v${updateState.version ?? ''}（${updateState.progress ?? 0}%）…`
  } else if (updateState.status === 'downloaded') {
    subtitle = isHot
      ? `热更新包 v${updateState.version ?? ''} 已通过 Ed25519 验签就绪，无需重装客户端`
      : `新版本 v${updateState.version ?? ''} 已完成校验并就绪，重启后自动生效`
  } else if (updateState.status === 'error') {
    subtitle = `更新检查异常：${updateState.error ?? '请稍后重试'}`
  }

  const buttonLabel =
    installing
      ? isHot
        ? '正在热更新…'
        : '正在安装重启…'
      : updateState.status === 'downloaded'
        ? isHot
          ? `立即热更新 v${updateState.version ?? ''}`
          : `安装并重启 v${updateState.version ?? ''}`
        : updateState.status === 'downloading'
          ? `下载中 ${updateState.progress ?? 0}%`
          : updateState.status === 'checking' || updateState.status === 'available'
            ? '检查中…'
            : updateState.status === 'error'
              ? '重试检查'
              : '检查更新'

  return (
    <div className="grp" data-testid="desktop-client-update-card">
      <div className="gi">
        <Icon name="up" />
        <div className="l">
          桌面客户端{appVersion !== undefined ? ` · v${appVersion}` : ''}
          <small>{subtitle}</small>
        </div>
        <Button
          size="sm"
          variant={updateState.status === 'downloaded' ? 'primary' : 'default'}
          loading={busy}
          disabled={busy}
          onClick={() => void handleAction()}
        >
          {buttonLabel}
        </Button>
      </div>
    </div>
  )
}
