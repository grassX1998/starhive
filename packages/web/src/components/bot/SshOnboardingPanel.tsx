import type {
  OnboardRemoteNodeResult,
  RemoteNodeProbeResult,
  SshTargetInput,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import type { BotsApi } from '../../api/bots'
import { ROOT_ONLY_SSH_ONBOARD_HINT } from '../../state/workspacePermissions'
import { Button } from '../../ui'

export function parseSshTargetSpec(raw: string): SshTargetInput | null {
  const cleaned = raw.trim().replace(/^ssh\s+/i, '').trim()
  if (!cleaned) return null
  const portMatch = /-p\s+(\d+)/.exec(cleaned)
  const port = portMatch ? Number(portMatch[1]) : 22
  const withoutPort = cleaned.replace(/-p\s+\d+/, '').trim()
  const parts = withoutPort.split(/\s+/)
  const hostSpec = parts[parts.length - 1] ?? ''
  if (!hostSpec) return null
  const atIdx = hostSpec.indexOf('@')
  if (atIdx > 0) {
    return {
      username: hostSpec.slice(0, atIdx),
      host: hostSpec.slice(atIdx + 1),
      port,
    }
  }
  return { username: 'root', host: hostSpec, port }
}

export interface SshOnboardingPanelProps {
  botsApi: BotsApi
  canWrite: boolean
  isRoot?: boolean
  onToast: (message: string) => void
  onDiscoverNode?: (deviceId: string, sshTarget?: SshTargetInput & { credentialTicketId?: string }) => void
  onDeployed?: (result: OnboardRemoteNodeResult) => void
}

/**
 * 复用型 SSH 一键纳管面板：
 * - 一次性内存态凭据卡（直传 Root `POST /api/onboarding/ssh-credential`，绝不落盘）；
 * - 只读探测硬件/OS/Tailscale/Docker；
 * - 确认纳管并自动签发一次性 Member Bundle 入域。
 */
export function SshOnboardingPanel(props: SshOnboardingPanelProps): ReactNode {
  const { botsApi, canWrite, onToast } = props
  const isRoot = props.isRoot !== false
  const canSsh = canWrite && isRoot
  const [sshSpec, setSshSpec] = useState('')
  const [credentialTicketId, setCredentialTicketId] = useState<string | undefined>(undefined)
  const [showCredCard, setShowCredCard] = useState(false)
  const [authMode, setAuthMode] = useState<'password' | 'privateKey'>('password')
  const [passwordInput, setPasswordInput] = useState('')
  const [privateKeyInput, setPrivateKeyInput] = useState('')
  const [passphraseInput, setPassphraseInput] = useState('')

  const [busy, setBusy] = useState(false)
  const [probeResult, setProbeResult] = useState<RemoteNodeProbeResult | null>(null)
  const [nodeLabel, setNodeLabel] = useState('')
  const [nodeDeviceId, setNodeDeviceId] = useState('')
  const [deployResult, setDeployResult] = useState<OnboardRemoteNodeResult | null>(null)

  const handleSubmitCredential = async (): Promise<void> => {
    if (!canSsh) return
    setBusy(true)
    try {
      const ticket = await botsApi.submitSshCredential(
        authMode === 'password'
          ? { authMode: 'password', password: passwordInput }
          : {
              authMode: 'privateKey',
              privateKey: privateKeyInput,
              ...(passphraseInput ? { passphrase: passphraseInput } : {}),
            },
      )
      setPasswordInput('')
      setPrivateKeyInput('')
      setPassphraseInput('')
      setCredentialTicketId(ticket.ticketId)
      setShowCredCard(false)
      onToast('临时凭据已安全存入本机临时内存（5 分钟内一次性有效）')
    } catch (err) {
      onToast(`提交临时凭据失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const handleProbe = async (): Promise<void> => {
    if (!canSsh) return
    const parsed = parseSshTargetSpec(sshSpec)
    if (parsed === null) {
      onToast('请输入有效的 SSH 目标，例如 root@192.168.1.50')
      return
    }
    setBusy(true)
    setDeployResult(null)
    try {
      const res = await botsApi.probeOnboardingNode({
        ...parsed,
        ...(credentialTicketId !== undefined ? { credentialTicketId } : {}),
      })
      setProbeResult(res)
      if (res.needsCredential) {
        setShowCredCard(true)
      }
      if (res.reachable) {
        setNodeDeviceId(res.suggestedDeviceId ?? parsed.host.replace(/[^a-zA-Z0-9._-]+/g, '-'))
        setNodeLabel(res.hostname ?? parsed.host)
      }
    } catch (err) {
      onToast(`SSH 探测失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const handleDeploy = async (): Promise<void> => {
    if (!canSsh) return
    const parsed = parseSshTargetSpec(sshSpec)
    if (parsed === null || !nodeDeviceId.trim() || !nodeLabel.trim()) return
    setBusy(true)
    try {
      const res = await botsApi.deployOnboardingNode({
        target: {
          ...parsed,
          ...(credentialTicketId !== undefined ? { credentialTicketId } : {}),
        },
        deviceId: nodeDeviceId.trim(),
        label: nodeLabel.trim(),
        role: 'member',
      })
      setDeployResult(res)
      setCredentialTicketId(undefined)
      if (res.needsCredential) setShowCredCard(true)
      if (res.ok) {
        onToast(res.summary)
        props.onDeployed?.(res)
      }
    } catch (err) {
      onToast(`节点纳管失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      data-testid="ssh-onboarding-panel"
      style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}
    >
      {!isRoot ? (
        <div
          role="note"
          data-testid="ssh-onboarding-root-only-hint"
          style={{
            border: '1px solid rgba(245, 158, 11, 0.35)',
            borderRadius: 8,
            padding: '8px 10px',
            fontSize: 12,
            background: 'rgba(245, 158, 11, 0.08)',
          }}
        >
          {ROOT_ONLY_SSH_ONBOARD_HINT}
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <input
          type="text"
          value={sshSpec}
          onChange={e => setSshSpec(e.target.value)}
          disabled={!canSsh || busy}
          placeholder="输入 SSH 地址，如 ssh root@192.168.1.50 或 ubuntu@hk.example.com -p 2222"
          style={{ flex: 1, minWidth: 220 }}
          data-testid="onboarding-ssh-input"
        />
        <Button
          variant="primary"
          disabled={!canSsh || busy || !sshSpec.trim()}
          title={!isRoot ? ROOT_ONLY_SSH_ONBOARD_HINT : undefined}
          onClick={() => void handleProbe()}
          data-testid="onboarding-probe-btn"
        >
          {busy ? '探测中…' : '只读探测'}
        </Button>
        <Button
          disabled={!canSsh || busy}
          title={!isRoot ? ROOT_ONLY_SSH_ONBOARD_HINT : undefined}
          onClick={() => setShowCredCard(v => !v)}
          data-testid="onboarding-toggle-cred-btn"
        >
          {credentialTicketId ? '✓ 已载入内存凭据' : '提供临时凭据'}
        </Button>
      </div>

      {showCredCard ? (
        <div
          data-testid="ssh-credential-card"
          style={{
            border: '1px solid rgba(245, 158, 11, 0.35)',
            borderRadius: 8,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            background: 'rgba(245, 158, 11, 0.06)',
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 600 }}>
            🔒 安全临时连接凭据（仅本次有效）
          </div>
          <div style={{ fontSize: 11, opacity: 0.8 }}>
            凭据仅保存在本机临时内存用于本次 SSH 连接，绝不保存到磁盘、对话记录或日志。
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <Button
              variant={authMode === 'password' ? 'primary' : 'default'}
              onClick={() => setAuthMode('password')}
            >
              临时密码
            </Button>
            <Button
              variant={authMode === 'privateKey' ? 'primary' : 'default'}
              onClick={() => setAuthMode('privateKey')}
            >
              临时私钥
            </Button>
          </div>
          {authMode === 'password' ? (
            <input
              type="password"
              autoComplete="off"
              value={passwordInput}
              onChange={e => setPasswordInput(e.target.value)}
              placeholder="输入一次性 SSH 密码"
              data-testid="ssh-cred-password-input"
            />
          ) : (
            <>
              <textarea
                rows={4}
                value={privateKeyInput}
                onChange={e => setPrivateKeyInput(e.target.value)}
                placeholder="粘贴临时私钥内容（PEM / OpenSSH）"
                data-testid="ssh-cred-key-input"
              />
              <input
                type="password"
                autoComplete="off"
                value={passphraseInput}
                onChange={e => setPassphraseInput(e.target.value)}
                placeholder="私钥口令（如无请留空）"
              />
            </>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <Button onClick={() => setShowCredCard(false)}>取消</Button>
            <Button
              variant="primary"
              disabled={
                !canSsh ||
                busy ||
                (authMode === 'password' ? !passwordInput : !privateKeyInput.trim())
              }
              onClick={() => void handleSubmitCredential()}
              data-testid="ssh-cred-submit-btn"
            >
              安全载入内存
            </Button>
          </div>
        </div>
      ) : null}

      {probeResult !== null ? (
        <div
          data-testid="onboarding-confirm-card"
          style={{
            border: '1px solid var(--border-subtle, rgba(255,255,255,0.14))',
            borderRadius: 8,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            fontSize: 12,
          }}
        >
          <div style={{ fontWeight: 600 }}>
            {probeResult.reachable ? '🟢 只读探测成功' : '🔴 探测失败'} · {probeResult.username}@
            {probeResult.host}:{probeResult.port}
          </div>
          {probeResult.reachable ? (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {probeResult.os ? <span className="hq-pill neutral">OS: {probeResult.os}</span> : null}
                {probeResult.arch ? <span className="hq-pill neutral">架构: {probeResult.arch}</span> : null}
                <span className="hq-pill neutral">
                  Tailscale: {probeResult.hasTailscale ? probeResult.tailscaleIp || '已安装' : '未检测到'}
                </span>
                {probeResult.diskFreeGb !== undefined ? (
                  <span className="hq-pill neutral">可用磁盘: {probeResult.diskFreeGb} GB</span>
                ) : null}
                {probeResult.dockerDetected ? <span className="hq-pill neutral">Docker ✓</span> : null}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <input
                  type="text"
                  value={nodeDeviceId}
                  onChange={e => setNodeDeviceId(e.target.value)}
                  placeholder="设备 ID（如 nas）"
                  data-testid="onboarding-device-id-input"
                />
                <input
                  type="text"
                  value={nodeLabel}
                  onChange={e => setNodeLabel(e.target.value)}
                  placeholder="显示名称（如 家庭 NAS）"
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <Button
                  variant="primary"
                  disabled={!canSsh || busy || !nodeDeviceId.trim() || !nodeLabel.trim()}
                  title={!isRoot ? ROOT_ONLY_SSH_ONBOARD_HINT : undefined}
                  onClick={() => void handleDeploy()}
                  data-testid="onboarding-confirm-deploy-btn"
                >
                  确认接入并自动完成安全配对
                </Button>
              </div>
            </>
          ) : (
            <div style={{ opacity: 0.85 }}>{probeResult.error}</div>
          )}
        </div>
      ) : null}

      {deployResult !== null ? (
        <div
          data-testid="onboarding-deploy-result"
          style={{
            border: '1px solid var(--border-subtle, rgba(255,255,255,0.14))',
            borderRadius: 8,
            padding: 10,
            fontSize: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <span>{deployResult.summary}</span>
          {deployResult.ok && props.onDiscoverNode !== undefined ? (
            <Button
              onClick={() => {
                const parsed = parseSshTargetSpec(sshSpec)
                props.onDiscoverNode?.(
                  deployResult.deviceId,
                  parsed !== null
                    ? {
                        ...parsed,
                        ...(credentialTicketId !== undefined ? { credentialTicketId } : {}),
                      }
                    : undefined,
                )
              }}
            >
              立即扫描项目并创建助手 →
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
