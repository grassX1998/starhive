import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import type { GatewayInfoResponse } from '../api/types'
import { SettingsWorkspacePane } from '../components/settings/SettingsWorkspacePane'
import { useResolvedScheme } from '../hooks/useScheme'
import { getClientBridge, type TailnetProbeInfo } from '../lib/clientBridge'
import { setSchemePref } from '../state/appearance'
import { Button, StatusDot } from '../ui'
import { MobileAppUpdateCard } from './MobileAppUpdateCard'
import { usePullUpToSendPref } from './mobileGesturePrefs'
import { MobileNotificationSettingsCard } from './MobileNotificationSettingsCard'

export interface MobileSettingsViewProps {
  api: ApiClient
  gatewayInfo: GatewayInfoResponse | undefined
  canWrite: boolean
  now: number
  onBack?: () => void
  onToast: (message: string) => void
  onLogout: () => void
}

/** 移动端全屏设置页（主题引擎同步 + Tailnet 连接诊断 + 工作区审批与扫码 + 客户端更新）。 */
export function MobileSettingsView(props: MobileSettingsViewProps): ReactNode {
  const bridge = useMemo(() => getClientBridge(), [])
  const [tailnetProbe, setTailnetProbe] = useState<TailnetProbeInfo | null>(null)
  const [probingTailnet, setProbingTailnet] = useState(false)
  const [pullUpToSend, setPullUpToSend] = usePullUpToSendPref()
  const appearance = useResolvedScheme()

  const runTailnetProbe = useCallback(async (): Promise<void> => {
    setProbingTailnet(true)
    try {
      const info = await bridge.probeTailnet()
      setTailnetProbe(info)
    } catch (error) {
      setTailnetProbe({
        checked: true,
        reachable: false,
        hint: error instanceof Error ? error.message : 'Tailnet 探测失败',
      })
    } finally {
      setProbingTailnet(false)
    }
  }, [bridge])

  useEffect(() => {
    void runTailnetProbe()
  }, [runTailnetProbe])

  const handleTheme = (next: 'dark' | 'light'): void => {
    setSchemePref(next)
    props.onToast(`已切换为${next === 'dark' ? '深色' : '浅色'}主题`)
  }

  const handleOpenTailscale = async (): Promise<void> => {
    try {
      await bridge.openTailscaleApp()
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '无法打开 Tailscale')
    }
  }

  const connectionModeLabel =
    tailnetProbe?.mode === 'lan'
      ? '局域网直连'
      : tailnetProbe?.mode === 'embedded'
        ? '内嵌安全网络'
        : tailnetProbe?.mode === 'external'
          ? '外部 Tailnet'
          : tailnetProbe?.mode === 'none'
            ? '未连接'
            : null

  const tailnetTone =
    tailnetProbe === null || !tailnetProbe.checked
      ? 'off'
      : tailnetProbe.reachable
        ? 'ok'
        : 'warn'

  const tailnetStatusLabel =
    probingTailnet
      ? '正在检测网络连接…'
      : tailnetProbe === null
        ? '等待检测'
        : !tailnetProbe.checked
          ? '当前环境无原生网络探测'
          : tailnetProbe.mode === 'lan' && tailnetProbe.reachable
            ? '已通过局域网直连'
            : tailnetProbe.mode === 'embedded'
              ? tailnetProbe.reachable
                ? '已连通内嵌安全网络'
                : '内嵌安全网络连接中'
              : tailnetProbe.mode === 'external'
                ? tailnetProbe.reachable
                  ? '已连通外部 Tailnet'
                  : '外部 Tailnet 暂不可达'
                : tailnetProbe.reachable
                  ? '已连通 Tailnet'
                  : '未检测到安全网络连通'

  const showOpenTailscaleBtn =
    tailnetProbe !== null &&
    tailnetProbe.mode !== 'lan' &&
    tailnetProbe.mode !== 'embedded' &&
    !(tailnetProbe.mode === 'none' && tailnetProbe.embeddedAvailable === true)

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-settings-view"
    >
      <header className="m-appbar">
        {props.onBack !== undefined ? (
          <button
            type="button"
            className="m-icon-btn"
            aria-label="返回"
            data-testid="mobile-settings-back"
            onClick={props.onBack}
          >
            ←
          </button>
        ) : null}
        <div className="m-appbar-title">
          <strong>设置</strong>
          <small>Starhive v{props.gatewayInfo?.version ?? 'dev'}</small>
        </div>
      </header>

      <div className="m-scroll">
        <MobileAppUpdateCard onToast={props.onToast} />

        <section style={{ marginBottom: 18 }}>
          <h4 style={{ margin: '0 0 8px' }}>网络连接诊断</h4>
          <div className="m-card" style={{ cursor: 'default' }} data-testid="mobile-tailnet-card">
            <div className="m-card-row">
              <StatusDot tone={tailnetTone} />
              <span className="m-card-title" data-testid="mobile-tailnet-status">
                {tailnetStatusLabel}
              </span>
              {connectionModeLabel !== null ? (
                <span
                  className="pill"
                  data-testid="mobile-connection-mode"
                  style={{ fontSize: 11, padding: '2px 7px' }}
                >
                  {connectionModeLabel}
                </span>
              ) : null}
              {tailnetProbe?.latencyMs !== undefined ? (
                <span className="muted small" data-testid="mobile-tailnet-latency">
                  {tailnetProbe.latencyMs}ms
                </span>
              ) : null}
            </div>
            <div className="m-card-meta">
              {tailnetProbe?.tailnetIp ? <span>IP: {tailnetProbe.tailnetIp}</span> : null}
              {tailnetProbe?.activeNodeLabel ? (
                <>
                  {tailnetProbe.tailnetIp ? <span>·</span> : null}
                  <span>节点: {tailnetProbe.activeNodeLabel}</span>
                </>
              ) : null}
              {tailnetProbe?.hint ? <span>{tailnetProbe.hint}</span> : null}
            </div>
            <div className="m-inline-actions">
              <Button
                size="sm"
                data-testid="mobile-tailnet-probe-btn"
                loading={probingTailnet}
                onClick={() => void runTailnetProbe()}
              >
                重新检测
              </Button>
              {showOpenTailscaleBtn ? (
                <Button
                  size="sm"
                  data-testid="mobile-open-tailscale-btn"
                  onClick={() => void handleOpenTailscale()}
                >
                  打开 Tailscale
                </Button>
              ) : null}
            </div>
          </div>
        </section>

        <MobileNotificationSettingsCard bridge={bridge} onToast={props.onToast} />

        <section style={{ marginBottom: 18 }}>
          <h4 style={{ margin: '0 0 8px' }}>交互手势</h4>
          <div className="m-card" style={{ cursor: 'default' }} data-testid="mobile-gesture-settings-card">
            <div className="m-card-row" style={{ justifyContent: 'space-between', gap: 12 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="m-card-title">上拉输入框发送</div>
                <div className="muted small" style={{ marginTop: 2 }}>
                  按住底部输入框向上拉并松手直接发送消息，便于左手单手操作
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={pullUpToSend}
                aria-label="上拉输入框发送"
                data-testid="mobile-pull-up-send-toggle"
                className={`m-switch${pullUpToSend ? ' is-on' : ''}`}
                onClick={() => {
                  const next = !pullUpToSend
                  setPullUpToSend(next)
                  props.onToast(next ? '已开启上拉输入框发送' : '已关闭上拉输入框发送')
                }}
              >
                <span className="m-switch-thumb" />
              </button>
            </div>
          </div>
        </section>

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
            compact
            onToast={props.onToast}
          />
        </section>

        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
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
