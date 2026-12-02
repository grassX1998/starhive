import type { DesktopStatusResponse } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { isApiError, type ApiClient } from '../../api/client'
import { getClientBridge, type TailnetProbeInfo } from '../../lib/clientBridge'
import { humanError } from '../../lib/errors'
import { Button } from '../../ui'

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
 * 桌面端（macOS / Windows）与 Android 共用的 Zero-Hub 无密码入域引导页：
 * - 步骤 1：Tailnet 私有网络连通性预检；
 * - 步骤 2：Android 原生扫码或粘贴 `starhive-pair-v1:<token>` 提交入域申请；
 * - 步骤 3：展示大号 6 位 SAS 验证码等待管理端审批，批准后无缝进入主界面；
 * - 兜底支持离线导入 `member-bundle.json` 与桌面端一键挂载本机常驻 Broker。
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
      hint: 'Tailnet 探测失败，请检查 Tailscale 连接状态',
    }))
    setTailnet(info)
    if (bridge.supportsLocalBrokerAttach) {
      const probe = await bridge.probeLocalBroker()
      setLocalBroker(probe)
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

  const submitToken = async (rawToken: string): Promise<void> => {
    const trimmed = rawToken.trim()
    if (!trimmed) {
      setErrorText('请先粘贴管理端生成的配对令牌（starhive-pair-v1:...）')
      return
    }
    setBusy(true)
    setErrorText(null)
    try {
      const next = await props.api.startDesktopPairing({
        pairingToken: trimmed,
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
      setPairingToken(scanned)
      await submitToken(scanned)
    } catch (error) {
      setErrorText(humanError(error))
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

  return (
    <div className="login" data-testid="client-onboarding">
      <div className="card" style={{ maxWidth: 480, width: '100%', padding: 24 }}>
        <h2 style={{ margin: '0 0 6px' }}>接入 Starhive 工作区</h2>
        <p className="muted small" style={{ margin: '0 0 16px' }}>
          Zero-Hub 免密配对：私钥由本机安全钥匙串硬件加密保存，经 6 位 SAS 验证码核对后直连工作区节点。
        </p>

        {/* 步骤 1：Tailnet 私有网络预检 */}
        <div
          className="grp"
          style={{ marginBottom: 14, padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 10 }}
        >
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              {tailnet === null
                ? '正在检测私有网络连通性…'
                : !tailnet.checked
                  ? '私有网络（Tailnet）接入提示'
                  : tailnet.reachable
                    ? '私有网络（Tailnet）就绪'
                    : '未检测到 Tailnet 私有网络'}
            </div>
            <small className="muted">
              {tailnet?.hint ??
                (tailnet?.tailnetIp
                  ? `本机 Tailnet IP：${tailnet.tailnetIp}`
                  : '请确保已开启 Tailscale 并接入 Starhive 私有网络')}
            </small>
          </div>
          {tailnet !== null && !tailnet.reachable ? (
            <Button size="sm" onClick={() => void bridge.openTailscaleApp()}>
              打开 Tailscale
            </Button>
          ) : (
            <Button size="sm" onClick={() => void runNetworkCheck()}>
              重检
            </Button>
          )}
        </div>

        {/* 桌面端探测到本机常驻 Broker 时，提供一键免密挂载 */}
        {(localBroker.available || status?.localBrokerAvailable) && pending === null ? (
          <div
            className="grp"
            style={{ marginBottom: 14, padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 10 }}
          >
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, fontSize: 13 }}>检测到本机运行中的 Starhive 节点</div>
              <small className="muted">
                {localBroker.deviceId ? `节点 ${localBroker.deviceId} · ` : ''}可直接复用本机节点免密接入
              </small>
            </div>
            <Button variant="primary" size="sm" loading={busy} onClick={() => void handleAttachLocal()}>
              挂载本机节点
            </Button>
          </div>
        ) : null}

        {errorText !== null ? (
          <div className="mark-err" role="alert" style={{ marginBottom: 12, fontSize: 13 }}>
            {errorText}
          </div>
        ) : null}

        {pending !== null ? (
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
              请在管理端「设置 → 工作区与角色」核对下方 6 位验证码并点击批准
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
          <>
            {bridge.supportsQrScan ? (
              <Button
                variant="primary"
                style={{ width: '100%', minHeight: 44, marginBottom: 12 }}
                loading={busy}
                onClick={() => void handleScanQr()}
              >
                扫描管理端二维码入域
              </Button>
            ) : null}

            <label style={{ display: 'block', marginBottom: 10 }}>
              <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
                配对令牌（在管理端「设置 → 工作区与角色」生成）
              </span>
              <textarea
                aria-label="配对令牌"
                rows={3}
                value={pairingToken}
                onChange={e => setPairingToken(e.target.value)}
                placeholder="粘贴 starhive-pair-v1:..."
                style={{ width: '100%', fontFamily: 'monospace', fontSize: 12 }}
              />
            </label>

            <label style={{ display: 'block', marginBottom: 14 }}>
              <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
                设备备注名（可选）
              </span>
              <input
                aria-label="设备备注名"
                type="text"
                value={deviceLabel}
                onChange={e => setDeviceLabel(e.target.value)}
                placeholder="例如：MacBook Pro / 办公 Windows / Pixel 9"
                style={{ width: '100%' }}
              />
            </label>

            <Button
              variant="primary"
              style={{ width: '100%', minHeight: 42 }}
              loading={busy}
              onClick={() => void submitToken(pairingToken)}
            >
              提交入域配对申请
            </Button>

            <div style={{ marginTop: 14 }}>
              <button
                type="button"
                className="link small muted"
                style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}
                onClick={() => setShowAdvanced(v => !v)}
              >
                {showAdvanced ? '收起离线导入成员包 ▲' : '或者：导入离线成员包（member-bundle.json）▼'}
              </button>
              {showAdvanced ? (
                <div style={{ marginTop: 10 }}>
                  <textarea
                    aria-label="离线成员包 JSON"
                    rows={4}
                    value={bundleJson}
                    onChange={e => setBundleJson(e.target.value)}
                    placeholder="粘贴 member-bundle.json 全文"
                    style={{ width: '100%', fontFamily: 'monospace', fontSize: 12, marginBottom: 8 }}
                  />
                  <Button size="sm" loading={busy} onClick={() => void handleImportBundle()}>
                    导入成员包并激活
                  </Button>
                </div>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
