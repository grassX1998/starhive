import {
  isMissionStageSatisfied,
  type MissionAcceptanceCriterion,
  type MissionControlAction,
  type MissionStage,
  type MissionStageWorkspaceTarget,
  type TaskTriggerRecord,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { TaskTriggerCard } from '../hostAgent/TaskTriggerCard'
import styles from './MissionBoard.module.css'
import { MissionVerifyResultSection } from './MissionVerifyResultSection'
import {
  extractStageObjective,
  formatInplaceBackoffHint,
  formatShortTimeLabel,
  formatStageDuration,
  formatStageExecutionMode,
  formatStageWorkspaceLocation,
  formatTimeGateRuleSummary,
  getStageOpenTaskLabel,
  getStagePrTag,
  getStageWorkspaceTargetBadge,
  missionStageStatusLabel,
  resolveStageWorkspaceTarget,
  stageStatusTone,
  type SemanticTone,
  type StageWorkspaceBadgeTone,
} from './missionBoardHelpers'

export interface MissionStageDrawerProps {
  open: boolean
  stage: MissionStage | null
  allStages: readonly MissionStage[]
  isCrossWorkspace?: boolean
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
  triggers: readonly TaskTriggerRecord[]
  stageTaskTitles?: Record<string, string>
  isTerminal: boolean
  ready: boolean
  busyAction: string | null
  taskArchived?: boolean
  onClose: () => void
  onSelectStage: (stageId: string, scrollIntoView: boolean) => void
  onRunControl: (
    action: MissionControlAction,
    extra?: { stageId?: string; retryFailedStages?: boolean; reason?: string },
  ) => Promise<void>
  onOpenTriggerTask?: (targetChatId: string, targetDeviceId?: string) => void
  onOpenStageTask?: (target: {
    chatId: string
    projectPath: string
    deviceId?: string
    workspaceTarget?: MissionStageWorkspaceTarget
  }) => void
}

function workspaceBadgeClass(tone: StageWorkspaceBadgeTone): string {
  switch (tone) {
    case 'botUi':
      return `${styles.wsBadge} ${styles.wsBadgeBotUi}`
    case 'deviceWs':
      return `${styles.wsBadge} ${styles.wsBadgeDeviceWs}`
    default:
      return `${styles.wsBadge} ${styles.wsBadgeProject}`
  }
}

function badgeToneClass(tone: SemanticTone): string {
  switch (tone) {
    case 'run':
      return `${styles.badge} ${styles.badgeRun}`
    case 'ok':
      return `${styles.badge} ${styles.badgeOk}`
    case 'warn':
      return `${styles.badge} ${styles.badgeWarn}`
    case 'err':
      return `${styles.badge} ${styles.badgeErr}`
    default:
      return styles.badge ?? ''
  }
}

function prTagClass(tone: 'merged' | 'open' | 'conflict' | 'neutral'): string {
  switch (tone) {
    case 'merged':
      return `${styles.prTag} ${styles.prTagMerged}`
    case 'open':
      return `${styles.prTag} ${styles.prTagOpen}`
    case 'conflict':
      return `${styles.prTag} ${styles.prTagConflict}`
    default:
      return styles.prTag ?? ''
  }
}

export function MissionStageDrawer({
  open,
  stage,
  allStages,
  isCrossWorkspace = false,
  acceptanceCriteria,
  triggers,
  stageTaskTitles,
  isTerminal,
  ready,
  busyAction,
  taskArchived = false,
  onClose,
  onSelectStage,
  onRunControl,
  onOpenTriggerTask,
  onOpenStageTask,
}: MissionStageDrawerProps): ReactNode {
  const visible = open && stage !== null

  if (!visible || stage === null) {
    return (
      <aside
        className={`${styles.drawer} ${styles.drawerClosed}`}
        aria-label="阶段详情抽屉"
        aria-hidden="true"
        data-testid="mission-stage-drawer"
        data-open="false"
      />
    )
  }

  const tone = stageStatusTone(stage.status)
  const obj = extractStageObjective(stage)
  const dur = formatStageDuration(stage.startedAt, stage.completedAt)
  const prTag = getStagePrTag(stage)
  const workspaceTarget = resolveStageWorkspaceTarget(stage)
  const wsBadge = getStageWorkspaceTargetBadge(stage, isCrossWorkspace)
  const wsLocation = formatStageWorkspaceLocation(stage)
  const execMode = formatStageExecutionMode(stage)
  const openTaskLabel = getStageOpenTaskLabel(stage)
  const isTimeGate = stage.kind === 'time_gate'
  const isInplaceBackoff = stage.status === 'pending' && Boolean(stage.waitingHolderChatId)
  const backoffHint = isInplaceBackoff ? formatInplaceBackoffHint(stage) : null
  const canSkip =
    !isTerminal &&
    !isMissionStageSatisfied(stage) &&
    (stage.status === 'pending' ||
      stage.status === 'paused' ||
      stage.status === 'failed' ||
      (isTimeGate && stage.status === 'running'))
  const canRetry = !isTerminal && (stage.status === 'paused' || stage.status === 'failed')

  const stageMap = new Map(allStages.map(s => [s.id, s]))
  const upstreamStages = stage.dependsOn
    .map(id => stageMap.get(id))
    .filter((s): s is MissionStage => s !== undefined)
  const downstreamStages = allStages.filter(s => s.dependsOn.includes(stage.id))
  const relatedTriggers =
    stage.chatId !== undefined
      ? triggers.filter(t => {
          if (t.when.kind === 'task_event') return t.when.target.chatId === stage.chatId
          if (t.when.kind === 'task_barrier') {
            return t.when.targets.some(target => target.chatId === stage.chatId)
          }
          return false
        })
      : []

  const branchName = stage.artifacts?.branch ?? stage.branch
  const changedFiles = stage.artifacts?.changedFiles ?? []
  const verifyResult = stage.artifacts?.verifyResult
  const stageCriteria =
    stage.kind !== 'verify' && stage.kind !== 'time_gate'
      ? (acceptanceCriteria ?? []).filter(ac => ac.ownerStageId === stage.id)
      : []

  return (
    <aside
      className={styles.drawer}
      aria-label="阶段详情抽屉"
      data-testid="mission-stage-drawer"
      data-open="true"
      data-stage-id={stage.id}
    >
      <div className={styles.drawerHeader}>
        <div className={styles.drawerTitleCol}>
          <h4 className={styles.drawerTitle}>{stage.title}</h4>
          <div className={styles.drawerSub}>
            <span className={badgeToneClass(tone)}>{missionStageStatusLabel(stage.status)}</span>
            {wsBadge !== null ? (
              <span
                className={workspaceBadgeClass(wsBadge.tone)}
                title={wsBadge.title}
                data-testid="mission-drawer-workspace-badge"
              >
                {wsBadge.label}
              </span>
            ) : null}
            {stage.kind === 'verify' ? (
              <span className={styles.verifyKindTag} data-testid="mission-drawer-verify-kind">
                测试验收
              </span>
            ) : null}
            {isTimeGate ? (
              <span className={styles.timeGateKindTag} data-testid="mission-drawer-time-gate-kind">
                时间门禁
              </span>
            ) : null}
            {isInplaceBackoff ? (
              <span className={styles.backoffTag} data-testid="mission-drawer-backoff-badge">
                写锁退避等待
              </span>
            ) : null}
            <code className={styles.codeChip}>{stage.id}</code>
            {prTag.kind === 'pr' ? (
              prTag.url ? (
                <a
                  className={`${prTagClass(prTag.tone)} ${styles.prTagLink}`}
                  href={prTag.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {prTag.text} ↗
                </a>
              ) : (
                <span className={prTagClass(prTag.tone)}>{prTag.text}</span>
              )
            ) : null}
          </div>
        </div>
        <button
          type="button"
          className={styles.drawerClose}
          data-testid="mission-drawer-close"
          aria-label="收起详情抽屉"
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      <div className={styles.drawerScroll}>
        <div className={styles.dSection}>
          <div className={styles.dSectionHead}>
            <span className={styles.dLabel}>任务目标（做什么）</span>
            <span className={styles.dHint}>
              {obj.source === 'description' ? '来自 stage.description' : '从 prompt 提取'}
            </span>
          </div>
          <div className={styles.dBox} data-testid="mission-drawer-objective">
            {obj.text}
          </div>
        </div>

        {isTimeGate && stage.timeGate !== undefined ? (
          <div className={styles.dSection} data-testid="mission-drawer-time-gate">
            <div className={styles.dSectionHead}>
              <span className={styles.dLabel}>时间门禁规则（0-Token）</span>
              <span className={styles.dHint}>不拉起子任务</span>
            </div>
            <div className={styles.dBox}>
              {formatTimeGateRuleSummary(stage.timeGate)}
              {stage.waitingUntil !== undefined
                ? `\n预计放行时间：${formatShortTimeLabel(stage.waitingUntil) ?? stage.waitingUntil}`
                : ''}
              {stage.timeGate.reason ? `\n说明：${stage.timeGate.reason}` : ''}
            </div>
          </div>
        ) : null}

        {isInplaceBackoff && backoffHint !== null ? (
          <div className={styles.dSection} data-testid="mission-drawer-inplace-backoff">
            <div className={styles.dSectionHead}>
              <span className={styles.dLabel}>原地工作区写锁退避（INPLACE_LOCKED）</span>
              <span className={styles.dHint}>自动监听释放</span>
            </div>
            <div className={`${styles.dBox} ${styles.dBoxWarn}`}>
              {backoffHint}
              {'\n'}当前阶段未计入失败次数，持锁任务结束或归档后将自动恢复派发。
            </div>
          </div>
        ) : null}

        {stage.errorReason ? (
          <div className={styles.dSection}>
            <span className={styles.dLabel}>
              {stage.status === 'failed' ? '失败原因' : '阻塞原因'}
            </span>
            <div
              className={`${styles.dBox} ${stage.status === 'failed' ? styles.dBoxErr : styles.dBoxWarn}`}
              data-testid="mission-drawer-error"
            >
              {stage.errorReason}
              {stage.failureCount > 0 ? `\n（已连续失败 ${stage.failureCount} 次）` : ''}
            </div>
          </div>
        ) : null}

        {verifyResult !== undefined ? (
          <MissionVerifyResultSection
            result={verifyResult}
            {...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {})}
            onSelectStage={onSelectStage}
          />
        ) : null}

        {stageCriteria.length > 0 ? (
          <div className={styles.dSection} data-testid="mission-drawer-stage-acs">
            <div className={styles.dSectionHead}>
              <span className={styles.dLabel}>本阶段认领的验收标准</span>
              <span className={styles.dHint}>{stageCriteria.length} 项</span>
            </div>
            <ul className={styles.verifyRtmList}>
              {stageCriteria.map(ac => (
                <li key={ac.id} className={styles.verifyRtmRow}>
                  <div className={styles.verifyRtmHead}>
                    <div className={styles.verifyRtmMeta}>
                      <code className={styles.verifyRtmId}>{ac.id}</code>
                      <span className={styles.verifyRtmKind}>{ac.verifyKind}</span>
                      {ac.mandatory !== false ? (
                        <span className={styles.verifyRtmMandatory}>必达</span>
                      ) : null}
                    </div>
                  </div>
                  <div className={styles.verifyRtmSummary}>{ac.summary}</div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {stage.summary ? (
          <div className={styles.dSection}>
            <span className={styles.dLabel}>执行摘要</span>
            <div className={styles.dBox}>{stage.summary}</div>
          </div>
        ) : null}

        <div className={styles.dSection}>
          <span className={styles.dLabel}>元信息</span>
          <div className={styles.dKvGrid}>
            <div className={styles.dKv}>
              <span>目标工作区</span>
              <strong title={wsLocation} data-testid="mission-drawer-workspace-location">
                {wsLocation}
              </strong>
            </div>
            <div className={styles.dKv}>
              <span>执行模式</span>
              <strong className={styles.dKvMono} data-testid="mission-drawer-exec-mode">
                {execMode}
              </strong>
            </div>
            <div className={styles.dKv}>
              <span>推进条件</span>
              <strong>
                {stage.advanceOn === 'pr_merged' ? 'PR 合并后推进' : '任务完成后推进'}
              </strong>
            </div>
            <div className={styles.dKv}>
              <span>耗时</span>
              <strong className={styles.dKvMono}>{dur ?? '未开始'}</strong>
            </div>
            <div className={styles.dKv}>
              <span>分支</span>
              <strong className={styles.dKvMono} title={branchName ?? '-'}>
                {branchName ?? (workspaceTarget === 'project' ? '未创建' : '原地执行')}
              </strong>
            </div>
            <div className={styles.dKv}>
              <span>子任务</span>
              <strong className={styles.dKvMono} title={stage.chatId ?? '待派发'}>
                {stage.chatId ?? '待派发'}
              </strong>
            </div>
          </div>
        </div>

        <div className={styles.dSection}>
          <span className={styles.dLabel}>上下游依赖</span>
          <div className={styles.dDepList}>
            {upstreamStages.length === 0 ? (
              <span className={styles.dHint}>入口阶段</span>
            ) : (
              upstreamStages.map(u => (
                <button
                  key={`up:${u.id}`}
                  type="button"
                  className={styles.dDepBtn}
                  onClick={() => onSelectStage(u.id, true)}
                >
                  上游：{u.id}
                </button>
              ))
            )}
            {downstreamStages.map(d => (
              <button
                key={`down:${d.id}`}
                type="button"
                className={styles.dDepBtn}
                onClick={() => onSelectStage(d.id, true)}
              >
                下游：{d.id}
              </button>
            ))}
          </div>
        </div>

        {changedFiles.length > 0 ? (
          <div className={styles.dSection}>
            <div className={styles.dSectionHead}>
              <span className={styles.dLabel}>变更文件</span>
              <span className={styles.dHint}>{changedFiles.length} 个</span>
            </div>
            <ul className={styles.dFileList} data-testid="mission-drawer-files">
              {changedFiles.map(file => (
                <li key={file} title={file}>
                  {file}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {relatedTriggers.length > 0 ? (
          <div className={styles.dSection}>
            <div className={styles.dSectionHead}>
              <span className={styles.dLabel}>关联触发器</span>
              <span className={styles.dHint}>{relatedTriggers.length} 条</span>
            </div>
            <div className={styles.dFileList} data-testid="mission-linked-triggers">
              {relatedTriggers.map(trigger => (
                <TaskTriggerCard
                  key={trigger.id}
                  trigger={trigger}
                  variant="inline"
                  {...(stageTaskTitles !== undefined ? { taskTitles: stageTaskTitles } : {})}
                  {...(onOpenTriggerTask !== undefined ? { onOpenTask: onOpenTriggerTask } : {})}
                />
              ))}
            </div>
          </div>
        ) : null}

        <div className={styles.dSection}>
          <span className={styles.dLabel}>完整 Prompt</span>
          <div className={`${styles.dBox} ${styles.promptBox}`} data-testid="mission-drawer-prompt">
            {stage.prompt}
          </div>
        </div>
      </div>

      <div className={styles.drawerFooter}>
        <div className={styles.drawerFooterLeft}>
          {canRetry ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnRun}`}
              data-testid="mission-drawer-retry"
              disabled={!ready || busyAction !== null}
              onClick={() => void onRunControl('resume', { retryFailedStages: true })}
            >
              {busyAction === 'resume' ? '重试中…' : '重试阶段'}
            </button>
          ) : null}
          {canSkip ? (
            <button
              type="button"
              className={styles.btn}
              data-testid={`mission-stage-skip-${stage.id}`}
              disabled={!ready || busyAction !== null}
              onClick={() =>
                void onRunControl('skip_stage', {
                  stageId: stage.id,
                  reason: '用户在 Mission 面板跳过阶段',
                })
              }
            >
              {busyAction === `skip_stage:${stage.id}` ? '跳过中…' : '跳过阶段'}
            </button>
          ) : null}
        </div>
        {stage.chatId && onOpenStageTask ? (
          taskArchived ? (
            <span className={styles.dHint} data-testid="mission-drawer-task-archived">
              子任务已归档
            </span>
          ) : (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPri}`}
              data-testid="mission-drawer-open-task"
              onClick={() =>
                onOpenStageTask({
                  chatId: stage.chatId!,
                  projectPath: stage.projectPath,
                  ...(stage.deviceId !== undefined ? { deviceId: stage.deviceId } : {}),
                  workspaceTarget,
                })
              }
            >
              {openTaskLabel}
            </button>
          )
        ) : isTimeGate ? (
          <span className={styles.dHint} data-testid="mission-drawer-time-gate-notask">
            0-Token 时间门禁（无子任务）
          </span>
        ) : (
          <span className={styles.dHint}>尚未派发</span>
        )}
      </div>
    </aside>
  )
}
