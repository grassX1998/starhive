import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import { ClientOnboarding } from '../components/onboarding/ClientOnboarding'
import type { BootstrapRetryState } from '../hooks/useAppConnection'
import { useVisibleInterval } from '../hooks/useVisibleInterval'
import { getClientBridge, type TailnetProbeInfo } from '../lib/clientBridge'
import { Button, StatusDot } from '../ui'

export interface MobileConnectRecoveryProps {
  api: ApiClient
  bootstrapRetry: BootstrapRetryState
  onRetryNow: () => void
  onPaired: () => void
  onToast: (message: string) => void
}

const PROBE_INTERVAL_MS = 3_000

function connectionModeBadge(mode: TailnetProbeInfo['mode']): string | null {
  switch (mode) {
    case 'lan':
      return '局域网直连'
    case 'embedded':
      return '内嵌安全网络'
    case 'external':
      return '外部 Tailnet'
    case 'none':
      return '未连接'
    default:
      return null
  }
}

function tailnetHeadline(probe: TailnetProbeInfo | null, probing: boolean): string {
  if (probing && probe === null) return '正在探测集群网络…'
  if (probe === null) return '等待网络探测'
  if (!probe.checked) return '正在建立连接'
  if (probe.mode === 'lan' && probe.reachable) return '已通过局域网直连'
  if (probe.mode === 'embedded') {
    return probe.reachable ? '内嵌安全网络已连通' : '正在接入内嵌安全网络…'
  }
  if (probe.mode === 'external') {
    return probe.reachable ? '外部 Tailnet 已连通' : '外部 Tailnet 暂不可达'
  }
  return probe.reachable ? '已连通安全网络' : '正在等待安全网络就绪…'
}

/**
 * Android 已配对客户端冷启动 / 断连恢复页：
 * - 实时轮询 `probeTailnet()` 展示内嵌安全网络 / 局域网 / 外部 Tailnet 状态；
 * - 展示自动退避重连次数与倒计时，支持立即手动重试；
 * - 提供网络诊断详情与重新配对入口，彻底避免已配对移动端误落桌面密码登录页。
 */
export function MobileConnectRecovery(props: MobileConnectRecoveryProps): ReactNode {
  const { api, bootstrapRetry, onRetryNow, onPaired, onToast } = props
  const bridge = useMemo(() => getClientBridge(), [])
  const [probe, setProbe] = useState<TailnetProbeInfo | null>(null)
  const [probing, setProbing] = useState(false)
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const [showOnboarding, setShowOnboarding] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const runProbe = useCallback(async (): Promise<void> => {
    setProbing(true)
    try {
      const info = await bridge.probeTailnet()
      setProbe(info)
    } catch (error) {
      setProbe({
        checked: true,
        reachable: false,
        hint: error instanceof Error ? error.message : '网络状态探测失败',
      })
    } finally {
      setProbing(false)
    }
  }, [bridge])

  useEffect(() => {
    if (showOnboarding) return
    void runProbe()
  }, [runProbe, showOnboarding])

  useVisibleInterval(() => {
    void runProbe()
  }, showOnboarding ? null : PROBE_INTERVAL_MS)

  useEffect(() => {
    if (bootstrapRetry.nextRetryAt !== null) setNowMs(Date.now())
  }, [bootstrapRetry.nextRetryAt])

  useVisibleInterval(
    () => setNowMs(Date.now()),
    bootstrapRetry.nextRetryAt === null ? null : 500,
  )

  if (showOnboarding) {
    return (
      <div
        data-testid="mobile-recovery-onboarding"
        style={{
          minHeight: '100dvh',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg)',
          paddingTop: 'var(--sat, 0px)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            padding: '10px 14px 0',
          }}
        >
          <Button
            size="sm"
            data-testid="mobile-recovery-back-btn"
            onClick={() => setShowOnboarding(false)}
          >
            ← 返回连接恢复
          </Button>
        </div>
        <ClientOnboarding
          api={api}
          onPaired={() => {
            setShowOnboarding(false)
            onPaired()
          }}
          onToast={onToast}
        />
      </div>
    )
  }

  const countdownSec =
    bootstrapRetry.nextRetryAt !== null
      ? Math.max(0, Math.ceil((bootstrapRetry.nextRetryAt - nowMs) / 1000))
      : 0
  const retryStatusText = bootstrapRetry.retrying
    ? '正在尝试重新连接节点…'
    : bootstrapRetry.nextRetryAt !== null && countdownSec > 0
      ? `第 ${bootstrapRetry.attempt} 次重试后，${countdownSec} 秒后自动重连`
      : bootstrapRetry.attempt > 0
        ? `正在准备第 ${bootstrapRetry.attempt + 1} 次自动重连…`
        : '正在等待集群节点响应…'

  const modeBadge = connectionModeBadge(probe?.mode)
  const tone = probe === null || !probe.checked ? 'off' : probe.reachable ? 'ok' : 'warn'
  const showOpenTailscale =
    probe !== null &&
    probe.mode !== 'lan' &&
    probe.mode !== 'embedded' &&
    !(probe.mode === 'none' && probe.embeddedAvailable === true)

  const handleManualRetry = (): void => {
    bridge.haptic('light')
    void runProbe()
    onRetryNow()
  }

  const handleOpenTailscale = async (): Promise<void> => {
    try {
      await bridge.openTailscaleApp()
    } catch (error) {
      onToast(error instanceof Error ? error.message : '无法打开 Tailscale')
    }
  }

  return (
    <div
      className="login"
      data-testid="mobile-connect-recovery"
      style={{
        minHeight: '100dvh',
        padding: 'calc(var(--sat, 0px) + 20px) 16px calc(var(--sab, 0px) + 24px)',
        boxSizing: 'border-box',
      }}
    >
      <div
        className="card"
        style={{
          width: '100%',
          maxWidth: 420,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          padding: 20,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="spin" aria-hidden="true" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: 17 }}>正在恢复 Starhive 连接</h2>
            <div
              className="muted small"
              data-testid="mobile-recovery-countdown"
              style={{ marginTop: 3 }}
            >
              {retryStatusText}
            </div>
          </div>
        </div>

        <div
          style={{
            border: '1px solid var(--line)',
            borderRadius: 10,
            padding: '12px 14px',
            background: 'var(--bg-soft, var(--bg))',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
          data-testid="mobile-recovery-tailnet-card"
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <StatusDot tone={tone} />
            <strong style={{ fontSize: 13 }} data-testid="mobile-recovery-tailnet-status">
              {tailnetHeadline(probe, probing)}
            </strong>
            {modeBadge !== null ? (
              <span
                className="pill"
                data-testid="mobile-recovery-mode"
                style={{ fontSize: 11, padding: '2px 7px' }}
              >
                {modeBadge}
              </span>
            ) : null}
            {probe?.latencyMs !== undefined ? (
              <span className="muted small">{probe.latencyMs}ms</span>
            ) : null}
          </div>
          {probe?.pairingProgress ? (
            <div className="muted small">{probe.pairingProgress}</div>
          ) : null}
          {probe?.hint ? (
            <div className="muted small" data-testid="mobile-recovery-tailnet-hint">
              {probe.hint}
            </div>
          ) : null}
          {(probe?.tailnetIp || probe?.activeNodeLabel) ? (
            <div className="muted small" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {probe.tailnetIp ? <span>IP: {probe.tailnetIp}</span> : null}
              {probe.activeNodeLabel ? <span>目标节点: {probe.activeNodeLabel}</span> : null}
            </div>
          ) : null}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <Button
            variant="primary"
            style={{ minHeight: 44, width: '100%' }}
            data-testid="mobile-recovery-retry-btn"
            loading={bootstrapRetry.retrying}
            onClick={handleManualRetry}
          >
            立即重试连接
          </Button>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              style={{ minHeight: 44, flex: 1 }}
              data-testid="mobile-recovery-diag-btn"
              onClick={() => {
                setShowDiagnostics(prev => !prev)
                if (!showDiagnostics) void runProbe()
              }}
            >
              {showDiagnostics ? '收起诊断' : '网络诊断'}
            </Button>
            <Button
              style={{ minHeight: 44, flex: 1 }}
              data-testid="mobile-recovery-repair-btn"
              onClick={() => setShowOnboarding(true)}
            >
              重新配对
            </Button>
          </div>
          {showOpenTailscale ? (
            <Button
              style={{ minHeight: 44, width: '100%' }}
              data-testid="mobile-recovery-tailscale-btn"
              onClick={() => void handleOpenTailscale()}
            >
              打开 Tailscale
            </Button>
          ) : null}
        </div>

        {showDiagnostics ? (
          <div
            data-testid="mobile-recovery-diag-panel"
            style={{
              borderTop: '1px solid var(--line)',
              paddingTop: 10,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              fontSize: 12,
            }}
          >
            <div className="muted">
              重连次数：{bootstrapRetry.attempt} 次
              {probe?.embeddedAvailable !== undefined
                ? ` · 内嵌引擎：${probe.embeddedAvailable ? '可用' : '不可用'}`
                : ''}
            </div>
            {bootstrapRetry.lastError ? (
              <div
                className="muted"
                data-testid="mobile-recovery-last-error"
                style={{ wordBreak: 'break-word' }}
              >
                最近错误：{bootstrapRetry.lastError}
              </div>
            ) : null}
            <div>
              <Button
                size="sm"
                loading={probing}
                data-testid="mobile-recovery-reprobe-btn"
                onClick={() => void runProbe()}
              >
                刷新网络探测
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
