import type {
  ChatSummary,
  DeviceSummary,
  HostAgentTaskDigest,
  MissionGetResponse,
  MissionProgress,
} from '@starhive/protocol'
import { useMemo, type ReactNode } from 'react'

import type { SemanticTone } from '../components/chat/missionBoardHelpers'
import {
  getInlineStageStatusInfo,
  getMissionStageCounts,
  useInlineMissionStages,
} from '../components/hostAgent/missionInlineStages'
import type { HostTaskPrimaryStatus } from '../components/hostAgent/taskDigestStatus'
import type { UiConnection } from '../conn/UiConnection'
import { Button, StatusDot } from '../ui'
import type { MobileMissionEntry } from './MobileMissionTimeline'
import type { MobileTaskEntry } from './mobileTaskPartition'
import { LongPressSurface } from './useLongPress'
import type { MobileArchiveTarget } from './useMobileBotTaskActions'

export function mobileTaskDotTone(entry: MobileTaskEntry): 'ok' | 'warn' | 'off' {
  if (
    entry.status === 'blocked' ||
    entry.status === 'unconfirmed' ||
    entry.runningStalled ||
    entry.prClosedUnmerged ||
    entry.recycleStalled ||
    entry.prCiFailed
  ) {
    return 'warn'
  }
  if (
    entry.status === 'running' ||
    entry.status === 'subrunning' ||
    entry.status === 'auto_merging'
  ) {
    return 'ok'
  }
  return 'off'
}

export function mobileTaskPrimaryPillTone(
  status: HostTaskPrimaryStatus,
  awaitingReview: boolean,
): string {
  if (status === 'blocked' || status === 'unconfirmed') return 'warn'
  if (status === 'running' || status === 'subrunning' || status === 'auto_merging') return 'run'
  if (status === 'merged') return 'ok'
  if (awaitingReview) return 'review'
  return 'neutral'
}

/** 构造复合 Plan↔Mission 条目对应的 Mission ChatSummary 视图（供推进图与直达跳转复用）。 */
export function buildBoundMissionChat(
  planChat: ChatSummary,
  boundMission: HostAgentTaskDigest,
  fallbackProgress?: MissionProgress,
): ChatSummary {
  const progress = boundMission.missionProgress ?? fallbackProgress
  const { managedMissionId: _ignoredManagedMissionId, ...basePlan } = planChat
  const resolvedProjectPath = boundMission.projectPath || planChat.projectPath || planChat.cwd
  const ownerPlanChatId = boundMission.ownerPlanChatId ?? planChat.chatId
  return {
    ...basePlan,
    chatId: boundMission.chatId,
    title: boundMission.title,
    cwd: resolvedProjectPath,
    projectPath: resolvedProjectPath,
    taskKind: 'orchestrator',
    ownerPlanChatId,
    ...(progress !== undefined ? { missionProgress: progress } : {}),
  }
}

/** 构造移动端单卡快捷归档参数（复合卡指向绑定 Mission 并透传 archiveOwnerPlan 联动归档开关）。 */
export function buildMobileArchiveTarget(entry: MobileTaskEntry): MobileArchiveTarget {
  const { device, chat, boundMission } = entry
  if (boundMission !== undefined) {
    return {
      chatId: boundMission.chatId,
      deviceId: boundMission.deviceId ?? device.deviceId,
      kind: 'task',
      archiveOwnerPlan: (chat.pendingApprovals ?? 0) === 0,
      ownerPlanChatId: chat.chatId,
      ownerPlanDeviceId: device.deviceId,
    }
  }
  return {
    chatId: chat.chatId,
    deviceId: device.deviceId,
    ...(chat.kind !== undefined ? { kind: chat.kind } : {}),
  }
}

/** 为非嵌入独立任务视图提取所有 Mission（含 Plan↔Mission 复合条目绑定的 Mission）。 */
export function collectMobileMissionTimelineEntries(
  items: readonly MobileTaskEntry[],
  devices: readonly DeviceSummary[],
): MobileMissionEntry[] {
  const list: MobileMissionEntry[] = []
  for (const e of items) {
    if (e.boundMission !== undefined) {
      const bm = e.boundMission
      const targetDevice = devices.find(d => d.deviceId === bm.deviceId) ?? e.device
      list.push({
        device: targetDevice,
        chat: buildBoundMissionChat(e.chat, bm, e.digest.missionProgress),
      })
    } else if (e.chat.taskKind === 'orchestrator' || e.chat.missionProgress !== undefined) {
      list.push({ device: e.device, chat: e.chat })
    }
  }
  return list
}

export interface MobileMissionCardStagesProps {
  cardChatId: string
  missionChatId: string | undefined
  missionDeviceId: string
  missionProgress?: MissionProgress
  missionChildren: readonly MobileTaskEntry[]
  connection?: UiConnection | null
  connectionOpen?: boolean
  initialMissionData?: MissionGetResponse
  boundMission?: HostAgentTaskDigest
  onOpenChat: (deviceId: string, chat: ChatSummary) => void
  onOpenStageTask?: (chatId: string, projectPath?: string, deviceId?: string) => void
  onOpenMissionBoard?: () => void
  onQuoteEntry?: (entry: MobileTaskEntry) => (() => void) | undefined
}

function chatDisplayTitle(chat: ChatSummary): string {
  return chat.title?.trim() || `${chat.engine} 对话`
}

function stagePillToneClass(tone: SemanticTone): string {
  if (tone === 'ok' || tone === 'run' || tone === 'warn' || tone === 'err') return tone
  return 'neutral'
}

/**
 * 移动端 Mission / 复合 Plan+Mission 卡片内联展开的全量阶段列表：
 * - 展开时按需调用 `scm.missionGet` 拉取全量阶段（优先使用 `initialMissionData`）；
 * - 按拓扑序展示已完成 / 执行中 / 等待触发（time_gate）/ 待派发等全部阶段；
 * - 对已创建子任务的阶段（匹配活跃 `missionChildren` 或持有 `stage.chatId`）支持一键点击进入；
 * - 无 `connection` 或拉取失败时平滑回退到活跃 `missionChildren` 列表，绝不白屏。
 */
export function MobileMissionCardStages(props: MobileMissionCardStagesProps): ReactNode {
  const {
    cardChatId,
    missionChatId,
    missionDeviceId,
    missionProgress,
    missionChildren,
    connection,
    connectionOpen,
    initialMissionData,
    boundMission,
    onOpenChat,
    onOpenStageTask,
    onOpenMissionBoard,
    onQuoteEntry,
  } = props

  const loadMission = useMemo(
    () =>
      connection !== undefined &&
      connection !== null &&
      connectionOpen !== false &&
      typeof connection.scm?.missionGet === 'function'
        ? (chatId: string, devId?: string) =>
            connection.scm.missionGet(devId ?? missionDeviceId, chatId)
        : undefined,
    [connection, connectionOpen, missionDeviceId],
  )

  const { data, orderedStages, loading, error } = useInlineMissionStages({
    missionChatId,
    deviceId: missionDeviceId,
    ...(missionProgress !== undefined ? { progress: missionProgress } : {}),
    ...(initialMissionData !== undefined ? { initialData: initialMissionData } : {}),
    ...(loadMission !== undefined ? { loadMission } : {}),
  })

  const childByChatId = useMemo(
    () => new Map(missionChildren.map(c => [c.chat.chatId, c])),
    [missionChildren],
  )
  const childByStageId = useMemo(() => {
    const map = new Map<string, MobileTaskEntry>()
    for (const c of missionChildren) {
      const sid = c.digest.orchestrator?.milestoneId
      if (sid && !map.has(sid)) map.set(sid, c)
    }
    return map
  }, [missionChildren])

  const effectiveProgress = data?.progress ?? missionProgress
  const counts = getMissionStageCounts(effectiveProgress)
  const totalCount = counts.total > 0 ? counts.total : orderedStages.length

  const renderFallbackChild = (child: MobileTaskEntry): ReactNode => {
    const handleLongPressChild = onQuoteEntry?.(child)
    return (
      <LongPressSurface
        as="button"
        key={`${child.device.deviceId}:${child.chat.chatId}`}
        type="button"
        className="m-task-child-row"
        dataTestId={`mobile-task-child-${child.chat.chatId}`}
        {...(handleLongPressChild !== undefined ? { onLongPress: handleLongPressChild } : {})}
        onClick={() => onOpenChat(child.device.deviceId, child.chat)}
      >
        <StatusDot tone={mobileTaskDotTone(child)} />
        <span className="m-task-child-title">{chatDisplayTitle(child.chat)}</span>
        <span className={`m-task-pill ${mobileTaskPrimaryPillTone(child.status, child.awaitingReview)}`}>
          {child.primaryLabel}
        </span>
      </LongPressSurface>
    )
  }

  return (
    <div
      className="m-task-children"
      data-testid={`mobile-task-mission-children-${cardChatId}`}
    >
      {boundMission !== undefined || totalCount > 0 ? (
        <div className="m-task-stages-head">
          <span className="muted small">
            {totalCount > 0 ? `全部阶段 (${counts.done}/${totalCount})` : '阶段进度'}
          </span>
          {onOpenMissionBoard !== undefined ? (
            <Button
              size="sm"
              data-testid={`mobile-task-open-mission-${cardChatId}`}
              onClick={onOpenMissionBoard}
            >
              查看推进图 ↗
            </Button>
          ) : null}
        </div>
      ) : null}

      {loading && orderedStages.length === 0 ? (
        <div
          className="muted small"
          style={{ padding: '4px 2px' }}
          data-testid={`mobile-task-stages-loading-${cardChatId}`}
        >
          正在加载全部阶段…
        </div>
      ) : null}

      {orderedStages.length > 0 ? (
        orderedStages.map((stage, idx) => {
          const matchedChild =
            (stage.chatId ? childByChatId.get(stage.chatId) : undefined) ??
            childByStageId.get(stage.id)
          const statusInfo = getInlineStageStatusInfo(stage)
          const childUrgent =
            matchedChild !== undefined &&
            ((matchedChild.chat.pendingApprovals ?? 0) > 0 ||
              matchedChild.status === 'blocked' ||
              matchedChild.status === 'unconfirmed')
          const badgeLabel =
            matchedChild !== undefined && (matchedChild.chat.pendingApprovals ?? 0) > 0
              ? `待审批 ${matchedChild.chat.pendingApprovals}`
              : childUrgent && matchedChild !== undefined
                ? matchedChild.primaryLabel
                : statusInfo.label
          const badgeTone = childUrgent
            ? 'warn'
            : stagePillToneClass(statusInfo.tone)
          const subHint =
            matchedChild?.digest.blockedSummary ??
            statusInfo.hint ??
            (stage.status === 'failed' || stage.status === 'paused' ? stage.errorReason : null)
          const canOpen =
            matchedChild !== undefined ||
            (stage.chatId !== undefined && stage.chatId.length > 0 && onOpenStageTask !== undefined)
          const handleOpen = (): void => {
            if (matchedChild !== undefined) {
              onOpenChat(matchedChild.device.deviceId, matchedChild.chat)
              return
            }
            if (stage.chatId !== undefined && stage.chatId.length > 0 && onOpenStageTask !== undefined) {
              onOpenStageTask(stage.chatId, stage.projectPath, stage.deviceId ?? missionDeviceId)
            }
          }
          const handleLongPress =
            matchedChild !== undefined ? onQuoteEntry?.(matchedChild) : undefined

          const content = (
            <>
              <div className="m-task-stage-main">
                <span className={`m-task-stage-idx ${badgeTone}`} aria-hidden="true">
                  {idx + 1}
                </span>
                <span className="m-task-child-title" title={stage.title}>
                  {stage.title}
                </span>
                <span className={`m-task-pill ${badgeTone}`}>{badgeLabel}</span>
              </div>
              {subHint ? (
                <div className="m-task-stage-hint" title={subHint}>
                  {stage.kind === 'time_gate' && stage.status === 'running' ? '⏳ ' : ''}
                  {subHint}
                </div>
              ) : null}
            </>
          )

          if (canOpen) {
            return (
              <LongPressSurface
                as="button"
                key={stage.id}
                type="button"
                className={`m-task-child-row m-task-stage-row${childUrgent ? ' urgent' : ''}`}
                dataTestId={`mobile-task-stage-${stage.id}`}
                {...(handleLongPress !== undefined ? { onLongPress: handleLongPress } : {})}
                onClick={handleOpen}
              >
                {content}
              </LongPressSurface>
            )
          }

          return (
            <div
              key={stage.id}
              className="m-task-child-row m-task-stage-row readonly"
              data-testid={`mobile-task-stage-${stage.id}`}
            >
              {content}
            </div>
          )
        })
      ) : (
        <>
          {error !== null ? (
            <div
              className="small muted"
              style={{ padding: '2px 2px 4px' }}
              data-testid={`mobile-task-stages-error-${cardChatId}`}
            >
              阶段明细加载失败（{error}）{missionChildren.length > 0 ? '，已展示当前活跃子任务' : ''}
            </div>
          ) : null}
          {missionChildren.length > 0 ? (
            missionChildren.map(renderFallbackChild)
          ) : !loading && error === null ? (
            <div className="small muted" style={{ padding: '4px 2px' }}>
              当前暂无活跃阶段子任务。
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
