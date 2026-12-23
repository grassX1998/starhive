import type { DesktopStatusResponse } from '@starhive/protocol'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'

import { isApiError, type ApiClient } from '../../api/client'
import { getClientBridge, type TailnetProbeInfo } from '../../lib/clientBridge'
import { humanError } from '../../lib/errors'
import { Button } from '../../ui'

const ONBOARDING_TEXTAREA_STYLE: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  resize: 'none',
  padding: '8px 10px',
  minHeight: 76,
  height: 'auto',
  lineHeight: 1.5,
  border: '1px solid var(--line-strong)',
  borderRadius: 7,
  background: 'var(--card)',
  color: 'var(--text)',
  fontFamily: 'monospace',
  fontSize: 12,
  wordBreak: 'break-all',
}

const ONBOARDING_INPUT_STYLE: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  height: 38,
  padding: '8px 10px',
  lineHeight: 1.5,
  border: '1px solid var(--line-strong)',
  borderRadius: 7,
  background: 'var(--card)',
  color: 'var(--text)',
  fontSize: 13,
}

function formatLocalAttachError(raw: string | undefined): string {
  const msg = raw?.trim() ?? ''
  if (!msg) return '挂载本机节点失败，请稍后重试。'
  if (msg.includes('EADDRINUSE')) {
    return `本机节点 Web 端口已被占用，请更换端口或升级本机节点后重试（${msg}）`
  }
  if (msg.includes('unsupported control action')) {
    return '当前本机节点版本过旧，请先将本机 Starhive 节点升级到最新版后重试。'
  }
  return `挂载本机节点失败：${msg}`
}

export interface ClientOnboardingProps {
  api: ApiClient
  onPaired: () => void
  onToast?: (message: string) => void
}

function formatSasCode(raw: string): string {
  const digits = raw.replace(/\s+/g, '')
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : raw
}

function remainingSeconds(expiresAt: string, nowMs: number): number {
  const ms = Date.parse(expiresAt) - nowMs
  return Number.isFinite(ms) ? Math.max(0, Math.ceil(ms / 1000)) : 0
}

/**
 * 桌面端（macOS / Windows）与 Android 共用的无密码连接引导页：
 * - 检测到本机常驻 Broker 时，首屏仅展示「一键接入本机」主卡；
 * - 远程配对拆分为 3 步向导：1. 检查私有网络 → 2. 扫码或粘贴配对码 → 3. 核对 6 位确认码；
 * - 兜底支持离线导入成员配置文件（member-bundle.json）。
 */
export function ClientOnboarding(props: ClientOnboardingProps): ReactNode {
  const { api, onPaired, onToast } = props
  const bridge = useMemo(() => getClientBridge(), [])
  const onPairedRef = useRef(onPaired)
  onPairedRef.current = onPaired
  const pairedNotifiedRef = useRef(false)
  const [status, setStatus] = useState<DesktopStatusResponse | null>(null)
  const [tailnet, setTailnet] = useState<TailnetProbeInfo | null>(null)
  const [localBroker, setLocalBroker] = useState<{ available: boolean; deviceId?: string }>({
    available: false,
  })
  const [localProbePending, setLocalProbePending] = useState<boolean>(
    () => bridge.supportsLocalBrokerAttach,
  )
  const [forceRemoteMode, setForceRemoteMode] = useState(false)
  const [networkStepDismissed, setNetworkStepDismissed] = useState(false)
  const [pairingToken, setPairingToken] = useState('')
  const [deviceLabel, setDeviceLabel] = useState('')
  const [bundleJson, setBundleJson] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const notifyPairedOnce = useCallback((): void => {
    if (pairedNotifiedRef.current) return
    pairedNotifiedRef.current = true
    bridge.haptic('success')
    onPairedRef.current()
  }, [bridge])

  const refreshStatus = useCallback(async (): Promise<void> => {
    try {
      const next = await api.getDesktopStatus()
      setStatus(next)
      if (next.mode === 'paired' || next.mode === 'attached') {
        notifyPairedOnce()
      }
    } catch (error) {
      setErrorText(humanError(error))
    }
  }, [api, notifyPairedOnce])

  const runNetworkCheck = useCallback(async (): Promise<void> => {
    const info = await bridge.probeTailnet().catch(() => ({
      checked: true,
      reachable: false,
      hint: '私有网络未就绪，请先检查 Tailscale 连接状态',
    }))
    setTailnet(info)
    if (bridge.supportsLocalBrokerAttach) {
      try {
        const probe = await bridge.probeLocalBroker()
        setLocalBroker(probe)
      } finally {
        setLocalProbePending(false)
      }
    }
  }, [bridge])

  useEffect(() => {
    void refreshStatus()
    void runNetworkCheck()
  }, [refreshStatus, runNetworkCheck])

  // 等待审批阶段每 2 秒同步状态 + 每秒刷新倒计时
  const isPending = status?.pairing.phase === 'pending'
  useEffect(() => {
    if (!isPending) return
    const pollTimer = setInterval(() => {
      void refreshStatus()
    }, 2_000)
    const tickTimer = setInterval(() => setNowMs(Date.now()), 1_000)
    return () => {
      clearInterval(pollTimer)
      clearInterval(tickTimer)
    }
  }, [isPending, refreshStatus])

  const normalizePairingPrefix = (compact: string): string | null => {
    const lower = compact.toLowerCase()
    for (const prefix of ['starhive-pair-v2:', 'starhive-pair-v1:']) {
      if (lower.startsWith(prefix)) {
        return `${prefix}${compact.slice(prefix.length)}`
      }
    }
    return null
  }

  const submitToken = async (rawToken: string): Promise<void> => {
    const compact = rawToken.replace(/\s+/g, '')
    if (!compact) {
      setErrorText('请先粘贴已登录设备生成的配对码')
      return
    }
    const normalized = normalizePairingPrefix(compact) ?? compact
    setBusy(true)
    setErrorText(null)
    try {
      const next = await props.api.startDesktopPairing({
        pairingToken: normalized,
        ...(deviceLabel.trim() ? { label: deviceLabel.trim() } : {}),
      })
      setStatus(next)
      if (next.pairing.phase === 'failed') {
        setErrorText(next.pairing.message)
      }
    } catch (error) {
      setErrorText(humanError(error))
    } finally {
      setBusy(false)
    }
  }

  const handleScanQr = async (): Promise<void> => {
    setErrorText(null)
    try {
      const scanned = await bridge.scanQrCode()
      if (!scanned) return
      const compact = scanned.replace(/\s+/g, '')
      const normalized = normalizePairingPrefix(compact)
      if (normalized === null) {
        setErrorText('未识别到有效的 Starhive 配对二维码，请扫描主节点「添加设备」中的配对二维码')
        return
      }
      setPairingToken(normalized)
      await submitToken(normalized)
    } catch (error) {
      if (!isApiError(error) && error instanceof Error && error.message.trim().length > 0) {
        setErrorText(error.message.trim())
      } else {
        setErrorText(humanError(error))
      }
    }
  }

  const handleCancel = async (): Promise<void> => {
    setBusy(true)
    setErrorText(null)
    try {
      const next = await props.api.cancelDesktopPairing()
      setStatus(next)
    } catch (error) {
      setErrorText(humanError(error))
    } finally {
      setBusy(false)
    }
  }

  const handleImportBundle = async (): Promise<void> => {
    const trimmed = bundleJson.trim()
    if (!trimmed) {
      setErrorText('请粘贴或上传离线成员包 JSON 内容')
      return
    }
    setBusy(true)
    setErrorText(null)
    try {
      const next = await props.api.importDesktopBundle({ bundleJson: trimmed })
      setStatus(next)
      if (next.mode === 'paired') {
        onToast?.('成员包导入成功，正在接入工作区…')
        notifyPairedOnce()
      }
    } catch (error) {
      setErrorText(humanError(error))
    } finally {
      setBusy(false)
    }
  }

  const handleAttachLocal = async (): Promise<void> => {
    setBusy(true)
    setErrorText(null)
    try {
      if (bridge.supportsLocalBrokerAttach) {
        const res = await bridge.attachLocalBroker()
        if (!res.ok) {
          setErrorText(formatLocalAttachError(res.error))
          return
        }
        onToast?.('已免密挂载本机 Starhive 节点')
        notifyPairedOnce()
        return
      }
      const next = await api.attachDesktopLocalBroker({})
      setStatus(next)
      if (next.mode === 'attached') notifyPairedOnce()
    } catch (error) {
      if (!isApiError(error) && error instanceof Error && error.message.trim().length > 0) {
        setErrorText(formatLocalAttachError(error.message))
      } else {
        setErrorText(humanError(error))
      }
    } finally {
      setBusy(false)
    }
  }

  const pending = status?.pairing.phase === 'pending' ? status.pairing : null
  const secsLeft = pending !== null ? remainingSeconds(pending.expiresAt, nowMs) : 0
  const hasLocalBroker = (localBroker.available || status?.localBrokerAvailable === true) && pending === null

  if (localProbePending && !hasLocalBroker && !forceRemoteMode && pending === null) {
    return (
      <div className="login" data-testid="client-onboarding">
        <div className="card" style={{ maxWidth: 440, width: '100%', padding: 28, textAlign: 'center' }}>
          <h2 style={{ margin: '0 0 8px' }}>正在检测本机 Starhive</h2>
          <p className="muted small" style={{ margin: 0 }}>
            请稍候，正在检查当前设备是否已运行 Starhive 服务…
          </p>
        </div>
      </div>
    )
  }

  // 检测到本机运行中的节点且用户未主动切换远程配对时，首屏仅突出单主 CTA「一键接入本机」
  if (hasLocalBroker && !forceRemoteMode) {
    return (
      <div className="login" data-testid="client-onboarding">
        <div className="card" data-testid="onboarding-local-card" style={{ maxWidth: 440, width: '100%', padding: 28 }}>
          <h2 style={{ margin: '0 0 8px' }}>一键接入本机 Starhive</h2>
          <p className="muted small" style={{ margin: '0 0 20px', lineHeight: 1.6 }}>
            已检测到本机正在运行 Starhive 服务，可直接免密进入工作区，无需手动配对。
          </p>

          {errorText !== null ? (
            <div className="mark-err" role="alert" style={{ marginBottom: 14, fontSize: 13 }}>
              {errorText}
            </div>
          ) : null}

          <Button
            variant="primary"
            style={{ width: '100%', minHeight: 46, fontSize: 15, fontWeight: 600 }}
            loading={busy}
            data-testid="onboarding-local-attach-btn"
            onClick={() => void handleAttachLocal()}
          >
            一键接入本机工作区
          </Button>

          <div style={{ marginTop: 18, textAlign: 'center' }}>
            <button
              type="button"
              className="link small muted"
              data-testid="onboarding-switch-remote"
              style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', opacity: 0.78 }}
              onClick={() => {
                setErrorText(null)
                setForceRemoteMode(true)
              }}
            >
              需要连接其他设备？改用远程配对 →
            </button>
          </div>
        </div>
      </div>
    )
  }

  const needsNetworkStep =
    pending === null && tailnet !== null && tailnet.checked && !tailnet.reachable && !networkStepDismissed
  const activeStep: 1 | 2 | 3 = pending !== null ? 3 : needsNetworkStep ? 1 : 2
  const steps: ReadonlyArray<{ num: 1 | 2 | 3; label: string }> = [
    { num: 1, label: '检查网络' },
    { num: 2, label: '输入配对码' },
    { num: 3, label: '核对确认码' },
  ]

  return (
    <div className="login" data-testid="client-onboarding">
      <div className="card" style={{ maxWidth: 480, width: '100%', padding: 24 }}>
        <h2 style={{ margin: '0 0 6px' }}>连接 Starhive 工作区</h2>
        <p className="muted small" style={{ margin: '0 0 16px' }}>
          密钥保存在本机安全钥匙串中，确认 6 位验证码后即可加密直连你的开发设备。
        </p>

        {/* 3 步向导进度条 */}
        <div
          data-testid="onboarding-stepper"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: 6,
            marginBottom: 16,
            fontSize: 12,
          }}
        >
          {steps.map(step => {
            const done = step.num < activeStep
            const current = step.num === activeStep
            return (
              <div
                key={step.num}
                aria-current={current ? 'step' : undefined}
                style={{
                  padding: '6px 8px',
                  borderRadius: 8,
                  textAlign: 'center',
                  fontWeight: current ? 600 : 400,
                  border: `1px solid ${current ? 'var(--pri, #6366f1)' : 'var(--line, rgba(128,128,128,0.22))'}`,
                  color: current ? 'var(--text)' : done ? 'var(--ok, #16a34a)' : 'var(--muted)',
                  background: current ? 'color-mix(in srgb, var(--pri, #6366f1) 10%, transparent)' : 'transparent',
                }}
              >
                {done ? '✓ ' : `${step.num}. `}
                {step.label}
              </div>
            )
          })}
        </div>

        {errorText !== null ? (
          <div className="mark-err" role="alert" style={{ marginBottom: 12, fontSize: 13 }}>
            {errorText}
          </div>
        ) : null}

        {activeStep === 1 ? (
          <div data-testid="onboarding-step-network">
            <div className="grp" style={{ marginBottom: 14, padding: '14px 16px' }}>
              <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 6 }}>未检测到私有网络连接</div>
              <p className="muted small" style={{ margin: '0 0 12px', lineHeight: 1.5 }}>
                {tailnet?.hint ?? '请先打开 Tailscale 并连入你的私有网络，以便安全访问远程开发设备。'}
              </p>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Button variant="primary" size="sm" onClick={() => void bridge.openTailscaleApp()}>
                  打开 Tailscale
                </Button>
                <Button size="sm" onClick={() => void runNetworkCheck()}>
                  重新检测
                </Button>
                <Button size="sm" onClick={() => setNetworkStepDismissed(true)}>
                  跳过，直接输入配对码
                </Button>
              </div>
            </div>
          </div>
        ) : activeStep === 3 && pending !== null ? (
          <div
            data-testid="onboarding-sas-view"
            style={{
              textAlign: 'center',
              padding: '20px 16px',
              borderRadius: 12,
              border: '1px solid var(--border, rgba(128,128,128,0.25))',
              marginBottom: 14,
            }}
          >
            <div className="muted small" style={{ marginBottom: 8 }}>
              请在已登录的 Starhive 配对弹窗（或「设置 → 工作区与角色」）核对下方 6 位确认码并点击批准
            </div>
            <div
              data-testid="sas-code-display"
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: 36,
                fontWeight: 700,
                letterSpacing: '0.15em',
                margin: '10px 0',
              }}
            >
              {formatSasCode(pending.sasCode)}
            </div>
            <div className="muted small" style={{ marginBottom: 16 }}>
              工作区 {pending.workspaceId} · 剩余有效期 {secsLeft}s
            </div>
            <Button size="sm" loading={busy} onClick={() => void handleCancel()}>
              取消配对
            </Button>
          </div>
        ) : (
          <div data-testid="onboarding-step-pair">
            <div
              className="grp"
              style={{
                marginBottom: 14,
                padding: '8px 12px',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12,
              }}
            >
              <span className="muted" style={{ flex: 1 }}>
                {tailnet === null
                  ? '正在检查私有网络…'
                  : tailnet.reachable
                    ? `私有网络已就绪${tailnet.tailnetIp ? `（${tailnet.tailnetIp}）` : ''}`
                    : !tailnet.checked
                      ? '请确认已连接私有网络（Tailscale）'
                      : '已跳过网络预检'}
              </span>
              <Button size="sm" onClick={() => void runNetworkCheck()}>
                重检
              </Button>
            </div>

            {bridge.supportsQrScan ? (
              <Button
                variant="primary"
                style={{ width: '100%', minHeight: 44, marginBottom: 12 }}
                loading={busy}
                onClick={() => void handleScanQr()}
              >
                扫描二维码连接
              </Button>
            ) : null}

            <label style={{ display: 'block', marginBottom: 10 }}>
              <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
                配对码（在已登录的 Starhive「设置 → 工作区与角色 → 生成入域邀请码」中获取）
              </span>
              <textarea
                className="input"
                aria-label="配对令牌"
                rows={3}
                value={pairingToken}
                onChange={e => setPairingToken(e.target.value)}
                placeholder="粘贴复制的配对码（以 starhive-pair-v1: 开头）"
                style={ONBOARDING_TEXTAREA_STYLE}
              />
            </label>

            <label style={{ display: 'block', marginBottom: 14 }}>
              <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
                设备备注名（可选）
              </span>
              <input
                className="input"
                aria-label="设备备注名"
                type="text"
                value={deviceLabel}
                onChange={e => setDeviceLabel(e.target.value)}
                placeholder="例如：MacBook Pro / 办公 Windows / Pixel 9"
                style={ONBOARDING_INPUT_STYLE}
              />
            </label>

            <Button
              variant="primary"
              style={{ width: '100%', minHeight: 42 }}
              loading={busy}
              onClick={() => void submitToken(pairingToken)}
            >
              提交配对申请
            </Button>

            <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button
                type="button"
                className="link small muted"
                style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left' }}
                onClick={() => setShowAdvanced(v => !v)}
              >
                {showAdvanced ? '收起离线导入配置 ▲' : '或者：通过离线成员配置文件接入 ▼'}
              </button>
              {showAdvanced ? (
                <div style={{ marginTop: 2 }}>
                  <textarea
                    className="input"
                    aria-label="离线成员包 JSON"
                    rows={4}
                    value={bundleJson}
                    onChange={e => setBundleJson(e.target.value)}
                    placeholder="粘贴 member-bundle.json 全文"
                    style={{ ...ONBOARDING_TEXTAREA_STYLE, minHeight: 96, marginBottom: 8 }}
                  />
                  <Button size="sm" loading={busy} onClick={() => void handleImportBundle()}>
                    导入配置并激活
                  </Button>
                </div>
              ) : null}
              {hasLocalBroker ? (
                <button
                  type="button"
                  className="link small muted"
                  style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left' }}
                  onClick={() => {
                    setErrorText(null)
                    setForceRemoteMode(false)
                  }}
                >
                  ← 返回一键接入本机节点
                </button>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
