import type {
  BotDefinition,
  ChatEngine,
  DeviceSummary,
  Project,
  SessionReviewSuggestion,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import { basename } from '../../copy'
import { Button } from '../../ui'
import styles from '../hostAgent/HostWorkspace.module.css'
import { computeOnboardingReadiness } from '../onboarding/readiness'
import {
  readOnboardingDismissed,
  StarhiveOnboardingCards,
  writeOnboardingDismissed,
  type OnboardingPanelMode,
} from './OnboardingCards'
import { SessionReviewCards } from './SessionReviewCards'

export interface BotOnboardingBridge {
  api?: ApiClient
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  onOpenFolder?: (deviceId: string) => void
  onActivateProject?: (projectKey: string) => void
  onAddDevice?: () => void
  onDismissChange?: (dismissed: boolean) => void
}

export interface BotRightCanvasOverviewProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  scopedProjects: readonly Project[]
  allProjects?: readonly Project[]
  taskCount: number
  attentionCount: number
  enabledCronsCount: number
  flowCount: number
  canWrite: boolean
  onboarding?: BotOnboardingBridge
  onToast?: (message: string) => void
  onOpenCrons: () => void
  onOpenScope: () => void
  onCreateBot?: () => void
  onOpenSettings?: () => void
  onEditBot?: () => void
  reviewSuggestions?: readonly SessionReviewSuggestion[]
  memoryDraft?: string
  onResolveReviewSuggestion?: (fingerprint: string, decision: 'apply' | 'dismiss') => Promise<boolean>
  onboardingDismissed?: boolean
  onReopenOnboarding?: () => void
}

/**
 * Bot 右侧主画布默认就绪卡 / 集群摘要：
 * - 创世 ✦ Starhive 承载统一「就绪引导流」（3 步清单 + 一键导入配置 + SSH 纳管 + 孵化向导）；
 * - 引导完成后自动折叠为右上角可随时召回的「新手向导 / SSH 纳管」入口；
 * - 展示集群设备在线概览、纳管项目、场景 Bot 数量、自动复盘建议与高频入口。
 */
export function BotRightCanvasOverview(props: BotRightCanvasOverviewProps): ReactNode {
  const {
    bot,
    allBots,
    devices,
    scopedProjects,
    taskCount,
    attentionCount,
    enabledCronsCount,
    flowCount,
    canWrite,
    onboarding,
  } = props
  const isStarhive = bot.kind === 'starhive'
  const onlineDevices = devices.filter(d => d.status === 'online')
  const scenarioBots = allBots.filter(b => b.kind === 'scenario' && b.archived !== true)
  const projectsForOnboarding = props.allProjects ?? scopedProjects

  const [localDismissed, setLocalDismissed] = useState<boolean>(() => readOnboardingDismissed())
  const [manualRecall, setManualRecall] = useState<OnboardingPanelMode | null>(null)
  const dismissed = props.onboardingDismissed ?? localDismissed

  const readiness = computeOnboardingReadiness({
    devices,
    projects: projectsForOnboarding,
    ...(onboarding?.enabledEnginesByDevice !== undefined
      ? { enabledEnginesByDevice: onboarding.enabledEnginesByDevice }
      : {}),
    preferredDeviceId: bot.hostDeviceId,
  })

  const hasOnboardingFlow = isStarhive && onboarding?.api !== undefined
  const showOnboarding =
    hasOnboardingFlow && (manualRecall !== null || (!dismissed && !readiness.allReady))

  const reopenOnboarding = (mode: OnboardingPanelMode): void => {
    writeOnboardingDismissed(false)
    setLocalDismissed(false)
    onboarding?.onDismissChange?.(false)
    props.onReopenOnboarding?.()
    setManualRecall(mode)
  }

  const handleDismissOnboarding = (): void => {
    writeOnboardingDismissed(true)
    setLocalDismissed(true)
    onboarding?.onDismissChange?.(true)
    setManualRecall(null)
  }

  return (
    <div className={styles.docShell} data-testid="bot-right-overview">
      <div
        className={styles.docHead}
        style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}
      >
        <div>
          <h2 className={styles.docTitle}>
            {isStarhive ? '✦ Starhive 集群就绪总览' : `${bot.avatar || '🧭'} ${bot.name} · 场景就绪概览`}
          </h2>
          <div className={styles.docSub}>
            <span>
              {isStarhive
                ? '一屏掌握集群在线设备、纳管项目与场景助手状态，直接发起自动化或配置。'
                : bot.description || '在左侧直接下达任务指令，此处可随时查看定时任务与场景扩展视图。'}
            </span>
          </div>
        </div>
        {hasOnboardingFlow && !showOnboarding ? (
          <div
            data-testid="overview-onboarding-recall"
            style={{ display: 'flex', gap: 6, flexWrap: 'wrap', flexShrink: 0 }}
          >
            <Button
              size="sm"
              onClick={() => reopenOnboarding('collapsed')}
              data-testid="overview-reopen-onboarding-btn"
            >
              新手向导
            </Button>
            <Button
              size="sm"
              disabled={!canWrite}
              onClick={() => reopenOnboarding('ssh')}
              data-testid="overview-open-ssh-btn"
            >
              SSH 纳管
            </Button>
          </div>
        ) : null}
      </div>

      {showOnboarding && onboarding?.api !== undefined ? (
        <StarhiveOnboardingCards
          embedded
          botsApi={onboarding.api.bots}
          api={onboarding.api}
          rootDeviceId={bot.hostDeviceId}
          devices={devices}
          projects={projectsForOnboarding}
          {...(onboarding.enabledEnginesByDevice !== undefined
            ? { enabledEnginesByDevice: onboarding.enabledEnginesByDevice }
            : {})}
          canWrite={canWrite}
          onToast={props.onToast ?? (() => undefined)}
          {...(props.onOpenSettings !== undefined ? { onOpenSettings: props.onOpenSettings } : {})}
          {...(props.onCreateBot !== undefined ? { onCreateBot: props.onCreateBot } : {})}
          {...(onboarding.onOpenFolder !== undefined ? { onOpenFolder: onboarding.onOpenFolder } : {})}
          {...(onboarding.onActivateProject !== undefined
            ? { onActivateProject: onboarding.onActivateProject }
            : {})}
          {...(onboarding.onAddDevice !== undefined ? { onAddDevice: onboarding.onAddDevice } : {})}
          {...(manualRecall !== null ? { initialPanelMode: manualRecall } : {})}
          onDismiss={handleDismissOnboarding}
        />
      ) : null}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(132px, 1fr))',
          gap: 10,
          marginBottom: 14,
        }}
      >
        <div className={styles.card} style={{ padding: '10px 12px', margin: 0 }}>
          <div style={{ fontSize: 11, color: 'var(--faint)', marginBottom: 4 }}>在线设备</div>
          <div style={{ fontSize: 20, fontWeight: 700 }}>
            {onlineDevices.length}
            <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--muted)' }}>
              /{devices.length}
            </span>
          </div>
        </div>
        <div className={styles.card} style={{ padding: '10px 12px', margin: 0 }}>
          <div style={{ fontSize: 11, color: 'var(--faint)', marginBottom: 4 }}>
            {isStarhive ? '已纳管项目' : '领地项目'}
          </div>
          <div style={{ fontSize: 20, fontWeight: 700 }}>{scopedProjects.length}</div>
        </div>
        <div className={styles.card} style={{ padding: '10px 12px', margin: 0 }}>
          <div style={{ fontSize: 11, color: 'var(--faint)', marginBottom: 4 }}>
            {isStarhive ? '自定义场景 Bot' : '活跃子任务'}
          </div>
          <div style={{ fontSize: 20, fontWeight: 700 }}>
            {isStarhive ? scenarioBots.length : taskCount}
          </div>
        </div>
        <div className={styles.card} style={{ padding: '10px 12px', margin: 0 }}>
          <div style={{ fontSize: 11, color: 'var(--faint)', marginBottom: 4 }}>自动化 / 待确认</div>
          <div style={{ fontSize: 20, fontWeight: 700 }}>
            {enabledCronsCount}
            <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--muted)' }}>
              {' '}
              定时 · {attentionCount} 待确认
            </span>
          </div>
        </div>
      </div>

      <div className={styles.card} style={{ padding: 12, marginBottom: 12 }}>
        <div className={styles.cardHead} style={{ marginBottom: 8 }}>
          <span>快捷操作</span>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {isStarhive && props.onCreateBot !== undefined ? (
            <Button
              variant="primary"
              disabled={!canWrite}
              onClick={props.onCreateBot}
              data-testid="overview-create-bot-btn"
            >
              + 新建场景 Bot
            </Button>
          ) : null}
          {props.onOpenSettings !== undefined ? (
            <Button onClick={props.onOpenSettings} data-testid="overview-open-settings-btn">
              配置模型与引擎
            </Button>
          ) : null}
          <Button onClick={props.onOpenCrons} data-testid="overview-open-crons-btn">
            管理定时任务（{flowCount}）
          </Button>
          {!hasOnboardingFlow &&
          isStarhive &&
          props.onboardingDismissed === true &&
          props.onReopenOnboarding !== undefined ? (
            <Button onClick={props.onReopenOnboarding} data-testid="overview-reopen-onboarding-btn">
              打开新手引导
            </Button>
          ) : null}
          {!isStarhive && props.onEditBot !== undefined ? (
            <Button disabled={!canWrite} onClick={props.onEditBot}>
              编辑领地与宿主
            </Button>
          ) : (
            <Button onClick={props.onOpenScope}>查看领地与记忆</Button>
          )}
        </div>
      </div>

      {(props.reviewSuggestions ?? []).some(s => (s.status ?? 'pending') === 'pending') ? (
        <div className={styles.card} style={{ padding: 12, marginBottom: 12 }}>
          <SessionReviewCards
            suggestions={props.reviewSuggestions ?? []}
            currentMemory={props.memoryDraft ?? ''}
            disabled={!canWrite}
            variant="overview"
            {...(props.onResolveReviewSuggestion !== undefined
              ? { onResolveSuggestion: props.onResolveReviewSuggestion }
              : {})}
          />
        </div>
      ) : null}

      {isStarhive && devices.length > 0 ? (
        <div className={styles.card} style={{ padding: 12 }}>
          <div className={styles.cardHead} style={{ marginBottom: 8 }}>
            <span>集群设备摘要</span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {devices.slice(0, 8).map(device => (
              <span
                key={device.deviceId}
                className={styles.pill}
                title={`${device.hostname} (${device.deviceId}) · ${device.status === 'online' ? '在线' : '离线'}`}
              >
                {device.status === 'online' ? '● ' : '○ '}
                {device.hostname}
              </span>
            ))}
          </div>
        </div>
      ) : scopedProjects.length > 0 ? (
        <div className={styles.card} style={{ padding: 12 }}>
          <div className={styles.cardHead} style={{ marginBottom: 8 }}>
            <span>领地项目</span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {scopedProjects.slice(0, 8).map(proj => (
              <span key={`${proj.deviceId}:${proj.path}`} className={styles.pill} title={proj.path}>
                {basename(proj.path)}
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
