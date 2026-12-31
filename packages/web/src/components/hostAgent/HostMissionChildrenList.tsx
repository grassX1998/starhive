import type {
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
  MissionGetResponse,
  MissionProgress,
} from '@starhive/protocol'
import { useMemo, type ReactNode } from 'react'

import { basename } from '../../copy'
import { CopyTaskIdButton } from '../CopyTaskIdButton'
import { getStagePrTag, type SemanticTone } from '../chat/missionBoardHelpers'
import { formatStallBadgeLabel, formatStallTooltip } from '../chat/stallFormat'
import styles from './HostWorkspace.module.css'
import {
  getInlineStageStatusInfo,
  useInlineMissionStages,
} from './missionInlineStages'
import {
  isTaskRunningStalled,
  primaryBadgeLabel,
  secondaryCiBadgeOf,
  taskPrimaryStatus,
  type HostTaskPrimaryStatus,
  type SecondaryCiTone,
} from './taskDigestStatus'

export interface HostMissionChildrenListProps {
  missionChatId: string
  /** 复合 Plan↔Mission 条目绑定的实际 Mission chatId（默认等于 missionChatId）。 */
  missionTargetChatId?: string
  missionDeviceId?: string
  missionProgress?: MissionProgress
  childrenTasks: readonly HostAgentTaskDigest[]
  activeCanvasId: string
  confirmationByChat: ReadonlyMap<string, HostAgentTaskConfirmation>
  decisionKeyByChat: ReadonlyMap<string, string>
  initialMissionData?: MissionGetResponse
  loadMission?: (missionChatId: string, targetDeviceId?: string) => Promise<MissionGetResponse>
  onPreviewTask: (chatId: string) => void
  onFocusDecision: (decisionKey: string) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
}

function childPrimaryClass(t: HostAgentTaskDigest, status: HostTaskPrimaryStatus): string {
  switch (status) {
    case 'blocked':
      return t.blockedKind === 'approval'
        ? `${styles.pill} ${styles.pillErr}`
        : `${styles.pill} ${styles.pillWarn}`
    case 'running':
      return `${styles.pill} ${styles.pillRun}`
    case 'subrunning':
      return `${styles.pill} ${styles.pillSubRun}`
    case 'auto_merging':
      return `${styles.pill} ${styles.pillAutoMerge}`
    case 'unconfirmed':
      return `${styles.pill} ${styles.pillWarn}`
    case 'merged':
      return `${styles.pill} ${styles.pillOk}`
    default:
      return styles.pill ?? ''
  }
}

function stageTonePillClass(tone: SemanticTone): string {
  switch (tone) {
    case 'ok':
      return `${styles.pill} ${styles.pillOk}`
    case 'run':
      return `${styles.pill} ${styles.pillRun}`
    case 'warn':
      return `${styles.pill} ${styles.pillWarn}`
    case 'err':
      return `${styles.pill} ${styles.pillErr}`
    default:
      return styles.pill ?? ''
  }
}

function childCiClass(tone: SecondaryCiTone): string {
  switch (tone) {
    case 'err':
      return `${styles.pill} ${styles.pillErr}`
    case 'run':
      return `${styles.pill} ${styles.pillRun}`
    case 'ok':
      return `${styles.pill} ${styles.pillOk}`
    default:
      return styles.pill ?? ''
  }
}

/**
 * Mission 卡片内联展开的全量阶段 / 活跃子任务列表：
 * - 传入 `loadMission` 或 `initialMissionData` 时，展开按需加载并按拓扑序展示全部阶段（已完成 / 执行中 / 等待触发 / 待派发）；
 * - 匹配到活跃子任务的阶段叠加阻塞/审批/卡死与预览能力，未拉取或拉取失败时平滑回退到活跃 `childrenTasks`。
 */
export function HostMissionChildrenList(props: HostMissionChildrenListProps): ReactNode {
  const {
    missionChatId,
    missionTargetChatId,
    missionDeviceId,
    missionProgress,
    childrenTasks,
    activeCanvasId,
    confirmationByChat,
    decisionKeyByChat,
    initialMissionData,
    loadMission,
  } = props

  const { orderedStages, loading, error } = useInlineMissionStages({
    missionChatId: missionTargetChatId ?? missionChatId,
    deviceId: missionDeviceId,
    ...(missionProgress !== undefined ? { progress: missionProgress } : {}),
    ...(initialMissionData !== undefined ? { initialData: initialMissionData } : {}),
    ...(loadMission !== undefined ? { loadMission } : {}),
  })

  const childByChatId = useMemo(
    () => new Map(childrenTasks.map(c => [c.chatId, c])),
    [childrenTasks],
  )
  const childByStageId = useMemo(() => {
    const map = new Map<string, HostAgentTaskDigest>()
    for (const c of childrenTasks) {
      const sid = c.orchestrator?.milestoneId
      if (sid && !map.has(sid)) map.set(sid, c)
    }
    return map
  }, [childrenTasks])

  const renderActiveChildRow = (
    child: HostAgentTaskDigest,
    stagePrefix?: string,
    stageTestId?: string,
  ): ReactNode => {
    const conf = confirmationByChat.get(child.chatId)
    const hasPendingConf = conf?.state === 'pending'
    const status = taskPrimaryStatus(child, hasPendingConf)
    const primaryLabel = primaryBadgeLabel(child, status, conf)
    const ciBadge = secondaryCiBadgeOf(child)
    const decKey = decisionKeyByChat.get(child.chatId)
    const selected = activeCanvasId === `task:${child.chatId}`
    return (
      <div
        key={stageTestId ?? child.chatId}
        role="button"
        tabIndex={0}
        aria-pressed={selected}
        data-testid={stageTestId ?? `host-control-mission-child-${child.chatId}`}
        className={`${styles.taskRow} ${styles.taskRowInteractive} ${
          status === 'blocked' || hasPendingConf ? styles.taskRowUrgent : ''
        } ${selected ? styles.taskRowSel : ''}`}
        style={{ padding: '6px 8px' }}
        onClick={() => props.onPreviewTask(child.chatId)}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            props.onPreviewTask(child.chatId)
          }
        }}
      >
        <div className={styles.rowTop}>
          <span className={styles.rowTitle} title={child.title}>
            {stagePrefix ?? (child.orchestrator?.milestoneId ? `[${child.orchestrator.milestoneId}] ` : '')}
            {child.title}
          </span>
          <span className={childPrimaryClass(child, status)}>{primaryLabel}</span>
        </div>
        <div className={styles.rowMeta}>
          <span className={styles.pill}>{basename(child.projectPath)}</span>
          <CopyTaskIdButton taskId={child.chatId} />
          {child.branch ? (
            <span className={styles.branchTag} title={child.branch}>
              {child.branch}
            </span>
          ) : null}
          {child.prNumber !== undefined ? <span>#{child.prNumber}</span> : null}
          {ciBadge !== null ? (
            <span className={childCiClass(ciBadge.tone)}>{ciBadge.label}</span>
          ) : null}
          {isTaskRunningStalled(child) ? (
            <span
              data-testid={`host-control-task-running-stalled-${child.chatId}`}
              className={`${styles.pill} ${child.stallLevel === 'critical' ? styles.pillErr : styles.pillWarn}`}
              title={formatStallTooltip(child)}
            >
              {formatStallBadgeLabel(child)}
            </span>
          ) : null}
          <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 4 }}>
            {decKey !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs} ${styles.btnWarn}`}
                onClick={event => {
                  event.stopPropagation()
                  props.onFocusDecision(decKey)
                }}
              >
                去拍板
              </button>
            ) : null}
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
              onClick={event => {
                event.stopPropagation()
                if (child.deviceId !== undefined) {
                  props.onEnterTask(child.chatId, child.projectPath, child.deviceId)
                } else {
                  props.onEnterTask(child.chatId, child.projectPath)
                }
              }}
            >
              进会话 ↗
            </button>
          </span>
        </div>
      </div>
    )
  }

  return (
    <div
      data-testid={`host-mission-children-${missionChatId}`}
      style={{
        margin: '0 0 6px 14px',
        paddingLeft: 10,
        borderLeft: '2px solid var(--border-subtle, rgba(127,127,127,0.22))',
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      }}
    >
      {loading && orderedStages.length === 0 ? (
        <div
          className={styles.cardHint}
          style={{ padding: '4px 6px' }}
          data-testid={`host-mission-stages-loading-${missionChatId}`}
        >
          正在加载全部阶段…
        </div>
      ) : null}

      {orderedStages.length > 0 ? (
        orderedStages.map((stage, idx) => {
          const matchedChild =
            (stage.chatId ? childByChatId.get(stage.chatId) : undefined) ??
            childByStageId.get(stage.id)
          if (matchedChild !== undefined) {
            return renderActiveChildRow(
              matchedChild,
              `#${idx + 1} `,
              `host-mission-stage-${stage.id}`,
            )
          }
          const statusInfo = getInlineStageStatusInfo(stage)
          const prTag = getStagePrTag(stage)
          const targetDeviceId = stage.deviceId ?? missionDeviceId
          const hasChat = stage.chatId !== undefined && stage.chatId.length > 0
          return (
            <div
              key={stage.id}
              data-testid={`host-mission-stage-${stage.id}`}
              className={styles.taskRow}
              style={{ padding: '5px 8px', opacity: hasChat ? 0.94 : 0.78 }}
            >
              <div className={styles.rowTop}>
                <span className={styles.rowTitle} title={stage.title}>
                  #{idx + 1} {stage.title}
                </span>
                <span className={stageTonePillClass(statusInfo.tone)}>{statusInfo.label}</span>
              </div>
              {statusInfo.hint !== null || prTag.kind === 'pr' || hasChat ? (
                <div className={styles.rowMeta}>
                  {statusInfo.hint !== null ? (
                    <span title={statusInfo.hint}>
                      {stage.kind === 'time_gate' && stage.status === 'running' ? '⏳ ' : ''}
                      {statusInfo.hint}
                    </span>
                  ) : null}
                  {prTag.kind === 'pr' ? <span>PR {prTag.text}</span> : null}
                  {hasChat ? (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                      style={{ marginLeft: 'auto' }}
                      onClick={event => {
                        event.stopPropagation()
                        if (targetDeviceId !== undefined) {
                          props.onEnterTask(stage.chatId!, stage.projectPath, targetDeviceId)
                        } else {
                          props.onEnterTask(stage.chatId!, stage.projectPath)
                        }
                      }}
                    >
                      进会话 ↗
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        })
      ) : (
        <>
          {error !== null ? (
            <div
              className={styles.cardHint}
              style={{ padding: '2px 6px' }}
              data-testid={`host-mission-stages-error-${missionChatId}`}
            >
              阶段明细加载失败（{error}）{childrenTasks.length > 0 ? '，已展示当前活跃子任务' : ''}
            </div>
          ) : null}
          {childrenTasks.length > 0 ? (
            childrenTasks.map(child => renderActiveChildRow(child))
          ) : !loading && error === null ? (
            <div className={styles.cardHint} style={{ padding: '4px 6px' }}>
              当前暂无活跃阶段子任务。
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
