import type {
  ChatEngine,
  DeviceSummary,
  DiscoverNodeProjectsResult,
  OnboardRemoteNodeResult,
  Project,
  RemoteNodeProbeResult,
  SshTargetInput,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import type { BotsApi } from '../../api/bots'
import type { ApiClient } from '../../api/client'
import { Button } from '../../ui'
import { OnboardingReadinessChecklist } from './OnboardingReadinessChecklist'

export const ONBOARDING_DISMISSED_KEY = 'starhive.v2.onboardingDismissed'

export function readOnboardingDismissed(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeOnboardingDismissed(dismissed: boolean): void {
  try {
    if (dismissed) localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1')
    else localStorage.removeItem(ONBOARDING_DISMISSED_KEY)
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

export interface OnboardingCardsProps {
  api?: ApiClient
  botsApi: BotsApi
  rootDeviceId: string
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  dismissed?: boolean
  onDismissChange?: (dismissed: boolean) => void
  canWrite: boolean
  onToast: (message: string) => void
  onOpenFolder?: (deviceId: string) => void
  onOpenSettings?: () => void
  onCreateBot?: () => void
}

function parseSshTargetSpec(raw: string): SshTargetInput | null {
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

/**
 * 创世 `✦ Starhive` 冷启动 Vibe Onboarding 交互卡片组：
 * 1. 冷启动欢迎卡片（Root 硬件/项目概况 + 3 个快捷引导）；
 * 2. 内存态一次性 SSH 凭据输入卡（直传 Root `POST /api/onboarding/ssh-credential`，绝不落盘、绝不进对话流）；
 * 3. 只读探测结果与 Onboarding 确认卡（默认 `untrusted` 角色，自动签发一次性 Member Bundle 入域）；
 * 4. 节点项目盘点与 Scenario Bot 一键孵化卡。
 */
export function StarhiveOnboardingCards(props: OnboardingCardsProps): ReactNode {
  const { api, botsApi, rootDeviceId, devices, projects, canWrite, onToast } = props
  const [internalDismissed, setInternalDismissed] = useState<boolean>(() => readOnboardingDismissed())
  const dismissed = props.dismissed ?? internalDismissed
  const [panelMode, setPanelMode] = useState<'collapsed' | 'ssh' | 'discover'>('collapsed')

  // SSH 目标与探测状态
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
  const [nodeRole, setNodeRole] = useState<'untrusted' | 'trusted'>('untrusted')
  const [deployResult, setDeployResult] = useState<OnboardRemoteNodeResult | null>(null)
  const [discoverResult, setDiscoverResult] = useState<DiscoverNodeProjectsResult | null>(null)
  const [incubatedCount, setIncubatedCount] = useState<number | null>(null)

  const handleSubmitCredential = async (): Promise<void> => {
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
      // 立即清空前端内存态输入，防止残留
      setPasswordInput('')
      setPrivateKeyInput('')
      setPassphraseInput('')
      setCredentialTicketId(ticket.ticketId)
      setShowCredCard(false)
      onToast('临时凭据已安全载入（5 分钟内一次性有效，不落盘）')
    } catch (err) {
      onToast(`提交临时凭据失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const handleProbe = async (): Promise<void> => {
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
        role: nodeRole,
      })
      setDeployResult(res)
      setCredentialTicketId(undefined)
      if (res.needsCredential) setShowCredCard(true)
      if (res.ok) {
        onToast(res.summary)
      }
    } catch (err) {
      onToast(`节点纳管失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const handleDiscover = async (deviceId: string): Promise<void> => {
    setBusy(true)
    setIncubatedCount(null)
    try {
      const parsed = parseSshTargetSpec(sshSpec)
      const res = await botsApi.discoverOnboardingProjects({
        deviceId,
        ...(parsed !== null
          ? {
              sshTarget: {
                ...parsed,
                ...(credentialTicketId !== undefined ? { credentialTicketId } : {}),
              },
            }
          : {}),
      })
      setDiscoverResult(res)
      setPanelMode('discover')
    } catch (err) {
      onToast(`项目盘点失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const handleIncubate = async (): Promise<void> => {
    if (discoverResult === null || discoverResult.recommendedBots.length === 0) return
    setBusy(true)
    try {
      const res = await botsApi.incubateOnboardingBots({
        items: discoverResult.recommendedBots.map(r => ({
          bot: r.bot,
          initialFlows: r.initialFlows,
        })),
      })
      setIncubatedCount(res.createdBots.length)
      onToast(`已一键孵化 ${res.createdBots.length} 个 Scenario Bot 与 ${res.createdFlows.length} 条初始 Flow`)
    } catch (err) {
      onToast(`孵化失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const onlineCount = devices.filter(d => d.status === 'online').length

  if (dismissed) return null

  const handleDismiss = (): void => {
    if (props.onDismissChange !== undefined) {
      props.onDismissChange(true)
    } else {
      writeOnboardingDismissed(true)
      setInternalDismissed(true)
    }
  }

  return (
    <div
      data-testid="starhive-onboarding-card"
      style={{
        margin: '10px 14px 4px',
        padding: 12,
        borderRadius: 10,
        border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
        background: 'var(--bg-elevated, rgba(255,255,255,0.03))',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontWeight: 600, fontSize: 13 }}>
            ✦ 欢迎来到 Starhive 工作区
          </div>
          <div style={{ fontSize: 12, opacity: 0.78 }}>
            当前 {onlineCount}/{devices.length} 台设备在线 · {projects.length} 个项目 · 完成下方 3 步检查即可开始高效协作
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <Button
            variant={panelMode === 'ssh' ? 'primary' : 'default'}
            disabled={!canWrite}
            onClick={() => setPanelMode(m => (m === 'ssh' ? 'collapsed' : 'ssh'))}
            data-testid="onboarding-open-ssh-btn"
          >
            添加远程设备
          </Button>
          <Button
            variant={panelMode === 'discover' ? 'primary' : 'default'}
            disabled={!canWrite || busy}
            onClick={() => void handleDiscover(rootDeviceId)}
            data-testid="onboarding-discover-root-btn"
          >
            盘点项目并创建助手
          </Button>
          <Button
            onClick={handleDismiss}
            data-testid="onboarding-dismiss-btn"
            aria-label="关闭新手引导"
            title="暂时收起，可随时在右上角重新打开"
          >
            收起引导
          </Button>
        </div>
      </div>

      <OnboardingReadinessChecklist
        {...(api !== undefined ? { api } : {})}
        rootDeviceId={rootDeviceId}
        devices={devices}
        projects={projects}
        {...(props.enabledEnginesByDevice !== undefined
          ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
          : {})}
        canWrite={canWrite}
        onToast={onToast}
        {...(props.onOpenFolder !== undefined ? { onOpenFolder: props.onOpenFolder } : {})}
        {...(props.onOpenSettings !== undefined ? { onOpenSettings: props.onOpenSettings } : {})}
      />

      {panelMode === 'ssh' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <input
              type="text"
              value={sshSpec}
              onChange={e => setSshSpec(e.target.value)}
              placeholder="输入 SSH 地址，如 ssh root@192.168.1.50 或 ubuntu@hk.example.com -p 2222"
              style={{ flex: 1, minWidth: 220 }}
              data-testid="onboarding-ssh-input"
            />
            <Button
              variant="primary"
              disabled={busy || !sshSpec.trim()}
              onClick={() => void handleProbe()}
              data-testid="onboarding-probe-btn"
            >
              {busy ? '探测中…' : '只读探测'}
            </Button>
            <Button
              disabled={busy}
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
                🔒 临时安全连接凭据（一次性使用）
              </div>
              <div style={{ fontSize: 11, opacity: 0.8 }}>
                凭据仅在内存中短暂保留用于本次连接，绝不落盘、绝不写入对话记录或日志。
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
                    <select
                      value={nodeRole}
                      onChange={e => setNodeRole(e.target.value as 'untrusted' | 'trusted')}
                      aria-label="设备角色"
                    >
                      <option value="untrusted">普通设备（推荐，仅执行任务）</option>
                      <option value="trusted">管理设备（可管理工作区）</option>
                    </select>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                    <Button
                      variant="primary"
                      disabled={busy || !nodeDeviceId.trim() || !nodeLabel.trim()}
                      onClick={() => void handleDeploy()}
                      data-testid="onboarding-confirm-deploy-btn"
                    >
                      确认添加并加入工作区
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
              {deployResult.ok ? (
                <Button onClick={() => void handleDiscover(deployResult.deviceId)}>
                  立即盘点项目并孵化 Bot →
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {panelMode === 'discover' && discoverResult !== null ? (
        <div
          data-testid="onboarding-incubate-card"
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
            🧭 盘点结果（{discoverResult.deviceId}）：发现 {discoverResult.projects.length} 个项目
          </div>
          {discoverResult.recommendedBots.length === 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ opacity: 0.78 }}>暂未发现可自动分组的项目，可手动创建 Scenario Bot。</span>
              {props.onCreateBot !== undefined ? (
                <Button
                  variant="primary"
                  disabled={!canWrite}
                  onClick={props.onCreateBot}
                  data-testid="onboarding-create-bot-btn"
                >
                  + 新建场景 Bot
                </Button>
              ) : null}
            </div>
          ) : (
            <>
              {discoverResult.recommendedBots.map((rec, i) => (
                <div
                  key={i}
                  style={{
                    border: '1px solid var(--border-subtle, rgba(255,255,255,0.1))',
                    borderRadius: 6,
                    padding: 8,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>
                    {rec.bot.avatar ?? '🧭'} {rec.bot.name}（宿主：{rec.bot.hostDeviceId}）
                  </div>
                  <div style={{ opacity: 0.8, marginTop: 2 }}>{rec.rationale}</div>
                  <div style={{ opacity: 0.72, fontSize: 11, marginTop: 2 }}>
                    附带 {rec.initialFlows.length} 条初始 Flow（正常静默、异常提醒）
                  </div>
                </div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                {incubatedCount !== null ? (
                  <span className="hq-pill" data-testid="onboarding-incubated-badge">
                    ✓ 已孵化 {incubatedCount} 个 Scenario Bot
                  </span>
                ) : (
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => void handleIncubate()}
                    data-testid="onboarding-incubate-btn"
                  >
                    一键孵化 Scenario Bot
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}
