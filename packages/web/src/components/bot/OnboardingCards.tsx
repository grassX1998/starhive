import type {
  ChatEngine,
  DeviceSummary,
  DiscoverNodeProjectsResult,
  Project,
  SshTargetInput,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { BotsApi } from '../../api/bots'
import type { ApiClient } from '../../api/client'
import { KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import { keyForProject } from '../../state/workspaceState'
import { Button } from '../../ui'
import { computeOnboardingReadiness } from '../onboarding/readiness'
import { useLocalAgentImport } from '../onboarding/useLocalAgentImport'
import { SshOnboardingPanel } from './SshOnboardingPanel'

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

export type OnboardingPanelMode = 'collapsed' | 'ssh' | 'discover'

export interface OnboardingCardsProps {
  botsApi: BotsApi
  api?: ApiClient
  rootDeviceId: string
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  dismissed?: boolean
  onDismissChange?: (dismissed: boolean) => void
  canWrite: boolean
  isRoot?: boolean
  onToast: (message: string) => void
  onOpenSettings?: () => void
  onCreateBot?: () => void
  onOpenFolder?: (deviceId: string) => void
  onActivateProject?: (projectKey: string) => void
  onAddDevice?: () => void
  /** 外部初始面板模式（如从右上角「SSH 纳管」入口召回时直接展开 SSH 面板）。 */
  initialPanelMode?: OnboardingPanelMode
  /** 受控收起回调；传入时由宿主管理显隐，同时写入持久化标记。 */
  onDismiss?: () => void
  /** 嵌入右侧主画布时使用紧凑外边距。 */
  embedded?: boolean
}

/**
 * 创世 `✦ Starhive` 统一渐进式就绪引导流：
 * 1. 3 步就绪清单（设备在线 → 接入首个项目 → 一键导入本机配置/引擎就绪）；
 * 2. SSH 一键纳管（内存态临时凭据 + 只读探测 + 自动签发 Member Bundle）；
 * 3. 节点项目盘点与 Scenario Bot 一键孵化。
 */
export function StarhiveOnboardingCards(props: OnboardingCardsProps): ReactNode {
  const { botsApi, rootDeviceId, devices, projects, canWrite, onToast } = props
  const [localDismissed, setLocalDismissed] = useState<boolean>(() => readOnboardingDismissed())
  const dismissed = props.dismissed ?? localDismissed
  const [panelMode, setPanelMode] = useState<OnboardingPanelMode>(
    () => props.initialPanelMode ?? 'collapsed',
  )
  const [busy, setBusy] = useState(false)
  const [discoverResult, setDiscoverResult] = useState<DiscoverNodeProjectsResult | null>(null)
  const [incubatedCount, setIncubatedCount] = useState<number | null>(null)

  useEffect(() => {
    if (props.initialPanelMode !== undefined) {
      setPanelMode(props.initialPanelMode)
    }
  }, [props.initialPanelMode])

  const readiness = computeOnboardingReadiness({
    devices,
    projects,
    ...(props.enabledEnginesByDevice !== undefined
      ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
      : {}),
    preferredDeviceId: rootDeviceId,
  })
  const { onlineDevices, targetDevice, readyEngines, step1Done, step2Done, step3Done, allReady } =
    readiness
  const targetDeviceId = targetDevice?.deviceId ?? rootDeviceId
  const firstProject = projects[0]

  const { importing, handleImportLocalConfig, secretWizardNode } = useLocalAgentImport({
    api: props.api,
    devices,
    deviceId: targetDeviceId,
    canWrite,
    successMessage: '已一键导入本机配置',
    onToast,
    ...(props.onOpenSettings !== undefined ? { onOpenAgentConfig: props.onOpenSettings } : {}),
  })

  const handleDiscover = async (
    deviceId: string,
    sshTarget?: SshTargetInput & { credentialTicketId?: string },
  ): Promise<void> => {
    if (sshTarget !== undefined && props.isRoot === false) return
    setBusy(true)
    setIncubatedCount(null)
    try {
      const res = await botsApi.discoverOnboardingProjects({
        deviceId,
        ...(sshTarget !== undefined ? { sshTarget } : {}),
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
      onToast(`已一键创建 ${res.createdBots.length} 个场景助手与 ${res.createdFlows.length} 条自动巡检规则`)
    } catch (err) {
      onToast(`孵化失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
    }
  }

  if (props.onDismiss === undefined && dismissed) return null

  const handleDismiss = (): void => {
    writeOnboardingDismissed(true)
    if (props.onDismiss !== undefined) {
      props.onDismiss()
    } else if (props.onDismissChange !== undefined) {
      props.onDismissChange(true)
    } else {
      setLocalDismissed(true)
    }
  }

  const completedSteps = [step1Done, step2Done, step3Done].filter(Boolean).length

  return (
    <div
      data-testid="starhive-onboarding-card"
      style={{
        margin: props.embedded ? '0 0 14px' : '10px 14px 4px',
        padding: 14,
        borderRadius: 10,
        border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
        background: 'var(--bg-elevated, rgba(255,255,255,0.03))',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontWeight: 600, fontSize: 13 }}>
            ✦ {allReady ? 'Starhive 工作台就绪（全部完成）' : `阶段 1：单机 3 步就绪引导（已完成 ${completedSteps}/3）`}
          </div>
          <div style={{ fontSize: 12, opacity: 0.78, marginTop: 2 }}>
            当前 {onlineDevices.length}/{devices.length} 台设备在线 · {projects.length} 个项目 · 完成下方步骤即可并行执行任务，或按需扩展远程设备与场景助手
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <Button
            variant={panelMode === 'discover' ? 'primary' : 'default'}
            disabled={!canWrite || busy}
            onClick={() => void handleDiscover(rootDeviceId)}
            data-testid="onboarding-discover-root-btn"
          >
            扫描项目并创建助手
          </Button>
          <Button
            variant={panelMode === 'ssh' ? 'primary' : 'default'}
            disabled={!canWrite}
            onClick={() => setPanelMode(m => (m === 'ssh' ? 'collapsed' : 'ssh'))}
            data-testid="onboarding-open-ssh-btn"
          >
            {panelMode === 'ssh' ? '接入远程设备 (SSH)' : '阶段 2：扩展远程设备 ▸'}
          </Button>
          <Button
            onClick={handleDismiss}
            data-testid="onboarding-dismiss-btn"
            aria-label="收起新手引导"
            title="收起引导（可随时从右上角重新召回）"
          >
            收起引导
          </Button>
        </div>
      </div>

      {panelMode === 'ssh' ? (
        <SshOnboardingPanel
          botsApi={botsApi}
          canWrite={canWrite}
          {...(props.isRoot !== undefined ? { isRoot: props.isRoot } : {})}
          onToast={onToast}
          onDiscoverNode={(deviceId, sshTarget) => void handleDiscover(deviceId, sshTarget)}
        />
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
              <span style={{ opacity: 0.78 }}>暂未发现可自动分组的项目，可手动创建场景助手。</span>
              {props.onCreateBot !== undefined ? (
                <Button
                  variant="primary"
                  disabled={!canWrite}
                  onClick={props.onCreateBot}
                  data-testid="onboarding-create-bot-btn"
                >
                  + 新建场景助手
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
                    附带 {rec.initialFlows.length} 条自动巡检规则（正常静默、异常提醒）
                  </div>
                </div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                {incubatedCount !== null ? (
                  <span className="hq-pill" data-testid="onboarding-incubated-badge">
                    ✓ 已创建 {incubatedCount} 个场景助手
                  </span>
                ) : (
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => void handleIncubate()}
                    data-testid="onboarding-incubate-btn"
                  >
                    一键创建场景助手
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      ) : null}

      <ol
        className="empty-steps"
        aria-label="就绪检查清单"
        data-testid="onboarding-readiness-checklist"
        style={{ margin: 0 }}
      >
        <li
          className={`empty-step${step1Done ? ' done' : ' active'}`}
          data-testid="onboarding-step-device"
          style={{ flexWrap: 'wrap', alignItems: 'center' }}
        >
          <span className="empty-step-num" aria-hidden="true">
            {step1Done ? <Icon name="check" /> : '1'}
          </span>
          <div className="empty-step-body" style={{ flex: '1 1 160px', minWidth: 160 }}>
            <strong>设备在线</strong>
            <span>
              {step1Done
                ? `已连接 ${onlineDevices.length} 台在线设备（${onlineDevices[0]!.hostname}${onlineDevices.length > 1 ? ' 等' : ''}）`
                : '还没有在线设备，先纳管本机或远程开发机'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginLeft: 'auto' }}>
            {step1Done ? <span className="empty-step-tag">已就绪</span> : null}
            {props.onAddDevice !== undefined ? (
              <Button
                size="sm"
                variant={!step1Done ? 'primary' : 'default'}
                disabled={!canWrite}
                onClick={props.onAddDevice}
                data-testid="onboarding-step-add-device-btn"
              >
                添加设备
              </Button>
            ) : null}
          </div>
        </li>

        <li
          className={`empty-step${step2Done ? ' done' : step1Done ? ' active' : ''}`}
          data-testid="onboarding-step-project"
          style={{ flexWrap: 'wrap', alignItems: 'center' }}
        >
          <span className="empty-step-num" aria-hidden="true">
            {step2Done ? <Icon name="check" /> : '2'}
          </span>
          <div className="empty-step-body" style={{ flex: '1 1 160px', minWidth: 160 }}>
            <strong>接入首个项目</strong>
            <span>
              {step2Done
                ? `已纳管 ${projects.length} 个项目，可在左侧栏切换或直接进入`
                : '选择代码仓库或工作目录，自动隔离分支并追踪 Diff'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginLeft: 'auto' }}>
            {step2Done && firstProject !== undefined && props.onActivateProject !== undefined ? (
              <Button
                size="sm"
                onClick={() => props.onActivateProject?.(keyForProject(firstProject))}
                data-testid="onboarding-enter-project-btn"
              >
                进入项目
              </Button>
            ) : null}
            {props.onOpenFolder !== undefined ? (
              <Button
                size="sm"
                variant={step1Done && !step2Done ? 'primary' : 'default'}
                disabled={!step1Done || !canWrite}
                onClick={() => props.onOpenFolder?.(targetDeviceId)}
                data-testid="onboarding-add-project-btn"
              >
                <Icon name="folder" />
                {step2Done ? '继续添加' : '添加项目'}
              </Button>
            ) : step2Done ? (
              <span className="empty-step-tag">已就绪</span>
            ) : null}
          </div>
        </li>

        <li
          className={`empty-step${step3Done ? ' done' : step1Done && step2Done ? ' active' : ''}`}
          data-testid="onboarding-step-engine"
          style={{ flexWrap: 'wrap', alignItems: 'center' }}
        >
          <span className="empty-step-num" aria-hidden="true">
            {step3Done ? <Icon name="check" /> : '3'}
          </span>
          <div className="empty-step-body" style={{ flex: '1 1 160px', minWidth: 160 }}>
            <strong>一键导入本机配置</strong>
            <span>
              {step3Done
                ? `可用引擎：${readyEngines.map(eng => KIND_LABEL[eng]).join('、')}`
                : '未检测到就绪引擎，可一键导入本机 Agent 配置或手动配置模型与 API Key'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginLeft: 'auto' }}>
            {!step3Done ? (
              <Button
                size="sm"
                variant={step1Done ? 'primary' : 'default'}
                disabled={!step1Done || !canWrite || importing}
                loading={importing}
                onClick={() => void handleImportLocalConfig()}
                data-testid="onboarding-import-local-config"
              >
                一键导入本机配置
              </Button>
            ) : null}
            {props.onOpenSettings !== undefined ? (
              <Button
                size="sm"
                onClick={props.onOpenSettings}
                data-testid="onboarding-open-settings-btn"
              >
                {step3Done ? '管理配置' : '配置模型与 API Key'}
              </Button>
            ) : null}
          </div>
        </li>
      </ol>
      {secretWizardNode}
    </div>
  )
}
