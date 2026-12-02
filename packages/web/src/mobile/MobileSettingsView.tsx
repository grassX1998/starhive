import { useMemo, useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import type { GatewayInfoResponse } from '../api/types'
import { SettingsWorkspacePane } from '../components/settings/SettingsWorkspacePane'
import { getClientBridge, type DesktopUpdateState } from '../lib/clientBridge'
import {
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  applyThemeToDocument,
  resolveActiveTheme,
  selectTheme,
} from '../theme'
import { Button } from '../ui'

export interface MobileSettingsViewProps {
  api: ApiClient
  gatewayInfo: GatewayInfoResponse | undefined
  canWrite: boolean
  now: number
  onToast: (message: string) => void
  onLogout: () => void
}

/** Tab 4：移动端设置页（主题引擎同步 + 工作区审批与扫码 + 客户端更新检查与安装）。 */
export function MobileSettingsView(props: MobileSettingsViewProps): ReactNode {
  const bridge = useMemo(() => getClientBridge(), [])
  const [updateState, setUpdateState] = useState<DesktopUpdateState>({ status: 'idle' })
  const [appearance, setAppearance] = useState<'dark' | 'light'>(() => {
    const scheme = document.documentElement.dataset['scheme']
    return scheme === 'light' ? 'light' : 'dark'
  })

  const handleTheme = (next: 'dark' | 'light'): void => {
    setAppearance(next)
    selectTheme(next, next === 'dark' ? DEFAULT_DARK_THEME_ID : DEFAULT_LIGHT_THEME_ID)
    applyThemeToDocument(resolveActiveTheme(next))
    bridge.syncStatusBarTheme(next)
    props.onToast(`已切换为${next === 'dark' ? '深色' : '浅色'}主题`)
  }

  const handleUpdateAction = async (): Promise<void> => {
    try {
      if (updateState.status === 'downloaded' || updateState.status === 'available') {
        const prevStatus = updateState.status
        setUpdateState({ ...updateState, status: 'downloading' })
        await bridge.installUpdate()
        setUpdateState({ ...updateState, status: prevStatus })
        return
      }
      setUpdateState({ status: 'checking' })
      const res = await bridge.checkForUpdates()
      setUpdateState(res)
      if (res.status === 'idle') props.onToast('当前已是最新版本')
      if (res.status === 'error') props.onToast(res.error ?? '检查更新失败')
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setUpdateState({ status: 'error', error: msg })
      props.onToast(msg)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="mobile-settings-view">
      <header className="m-appbar">
        <div className="m-appbar-title">
          <strong>设置</strong>
          <small>Starhive v{props.gatewayInfo?.version ?? 'dev'}</small>
        </div>
      </header>

      <div className="m-scroll">
        <section style={{ marginBottom: 18 }}>
          <h4 style={{ margin: '0 0 8px' }}>外观主题</h4>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              variant={appearance === 'dark' ? 'primary' : 'default'}
              style={{ minHeight: 44, flex: 1 }}
              onClick={() => handleTheme('dark')}
            >
              深色模式
            </Button>
            <Button
              variant={appearance === 'light' ? 'primary' : 'default'}
              style={{ minHeight: 44, flex: 1 }}
              onClick={() => handleTheme('light')}
            >
              浅色模式
            </Button>
          </div>
        </section>

        <section style={{ marginBottom: 18 }}>
          <SettingsWorkspacePane
            api={props.api}
            canWrite={props.canWrite}
            now={props.now}
            onToast={props.onToast}
          />
        </section>

        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {bridge.supportsNativeUpdates ? (
            <Button style={{ minHeight: 44 }} onClick={() => void handleUpdateAction()}>
              {updateState.status === 'checking'
                ? '正在检查更新…'
                : updateState.status === 'downloading'
                  ? '正在下载并校验更新…'
                  : updateState.status === 'available'
                    ? `下载并安装 v${updateState.version ?? ''}`
                    : updateState.status === 'downloaded'
                      ? `安装新版本 v${updateState.version ?? ''}`
                      : '检查客户端更新'}
            </Button>
          ) : null}
          {props.gatewayInfo?.principal?.authMethod !== 'desktop-ipc' ? (
            <Button style={{ minHeight: 44 }} onClick={props.onLogout}>
              退出当前会话
            </Button>
          ) : null}
        </section>
      </div>
    </div>
  )
}
