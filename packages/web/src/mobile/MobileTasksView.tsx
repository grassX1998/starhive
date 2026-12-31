import type {
  BotScopedSubtasks,
  ChatEngine,
  ChatSummary,
  DeviceSummary,
  HostAgentReplyContext,
  HostAgentTaskDigest,
  MissionGetResponse,
  Project,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { classifyApprovalRisk, RISK_LABEL } from '../components/chat/approvalRisk'
import { formatMissionBadge } from '../components/chat/missionBoardHelpers'
import {
  formatStallBadgeLabel,
  formatStallTooltip,
  isStallWarning,
} from '../components/chat/stallFormat'
import type { BatchArchiveProgress } from '../components/hostAgent/batchArchiveMerged'
import {
  formatMissionStagesToggleLabel,
  hasMissionStagesExpandable,
} from '../components/hostAgent/missionInlineStages'
import { isMissionDigest } from '../components/hostAgent/taskDigestStatus'
import {
  formatChatApprovalSummary,
  type InboxChatApprovalPreview,
} from '../components/sidebar/SidebarAttentionInbox'
import type { UiConnection } from '../conn/UiConnection'
import { relativeTime } from '../copy'
import { Button, StatusDot } from '../ui'
import {
  buildBoundMissionChat,
  collectMobileMissionTimelineEntries,
  MobileMissionCardStages,
  mobileTaskDotTone,
  mobileTaskPrimaryPillTone,
} from './MobileMissionCardStages'
import { MobileMissionTimeline, type MobileMissionEntry } from './MobileMissionTimeline'
import { MobileNewChatSheet } from './MobileNewChatSheet'
import { buildMobileChatReplyContext } from './mobileShellHelpers'
import {
  partitionMobileTasks,
  type MobileTaskEntry,
  type MobileTaskFilter,
} from './mobileTaskPartition'
import { LongPressSurface } from './useLongPress'
import type { MobileArchiveTarget } from './useMobileBotTaskActions'

function chatDisplayTitle(chat: ChatSummary): string {
  return chat.title?.trim() || `${chat.engine} 对话`
}

export interface MobileTasksViewProps {
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  /** Bot 实时状态板按 Bot 归属过滤后的任务与确认摘要（供 5 级注意力分区与 Mission 折叠）。 */
  boardSubtasks?: BotScopedSubtasks
  /** 嵌入 Bot 工作区「展示区-概览」时设为 true：隐藏顶栏与悬浮 FAB，改为内联 `+ 新建` 入口。 */
  embedded?: boolean
  /** 嵌入外层滚动容器（如展示区概览 `.m-display-scroll`）时设为 true，去除自身 `.m-scroll` 杜绝双层滚动。 */
  noScrollWrapper?: boolean
  /** 预选新建任务的目标计算节点（如 `bot.hostDeviceId`）。 */
  defaultDeviceId?: string
  connection?: UiConnection | null
  connectionOpen?: boolean
  initialMissionDataByChatId?: Readonly<Record<string, MissionGetResponse>>
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  enabledEnginesByDevice?: Readonly<Record<string, ReadonlySet<ChatEngine>>>
  canWrite?: boolean
  now: number
  archivingChatId?: string | null
  batchArchiveProgress?: BatchArchiveProgress | null
  onOpenChat: (deviceId: string, chat: ChatSummary) => void
  onOpenMission?: (deviceId: string, chat: ChatSummary) => void
  onOpenStageTask?: (chatId: string, projectPath?: string, deviceId?: string) => void
  onQuoteTask?: (replyTo: HostAgentReplyContext) => void
  onCreateChat?: (
    deviceId: string,
    cwd: string,
    engine: ChatEngine,
    firstMessage: string,
  ) => Promise<void>
  onQuickApproveChat?: (
    deviceId: string,
    chat: ChatSummary,
    decision: 'once' | 'reject',
  ) => Promise<void>
  onArchiveTask?: (target: MobileArchiveTarget) => Promise<void>
  onArchiveMergedTasks?: (targets: readonly HostAgentTaskDigest[]) => Promise<void>
  onOpenSettings?: () => void
}

/**
 * 移动端非归档任务与 Mission 聚合视图（对齐桌面端 5 级注意力分区）：
 * - 顶部：托管 Mission 纵向阶段依赖推进时间轴（`MobileMissionTimeline`）；
 * - 筛选栏：`全部 / 待处理 / 运行中 / 已完成未归档` + 顶栏「一键归档已合并 (N)」与 `+ 新建`；
 * - 列表区：严格按「待处理 / 待确认 > 运行中 > 待拍板 / 调研完成 > 进行中 / 空闲 > 已完成未归档」5 级分组渲染，
 *   支持 Mission 阶段子任务折叠、待审批内联确认与单卡快捷安全归档。
 */
export function MobileTasksView(props: MobileTasksViewProps): ReactNode {
  const [filter, setFilter] = useState<MobileTaskFilter>('all')
  const [newSheetOpen, setNewSheetOpen] = useState(false)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const [expandedMissions, setExpandedMissions] = useState<Record<string, boolean>>({})
  const canWrite = props.canWrite !== false

  const partition = useMemo(
    () =>
      partitionMobileTasks({
        devices: props.devices,
        chatsByDevice: props.chatsByDevice,
        boardSubtasks: props.boardSubtasks,
        filter,
      }),
    [filter, props.boardSubtasks, props.chatsByDevice, props.devices],
  )

  const embedded = props.embedded === true
  const noScrollWrapper = props.noScrollWrapper === true

  const missions = useMemo<MobileMissionEntry[]>(
    () => (embedded ? [] : collectMobileMissionTimelineEntries(partition.allItems, props.devices)),
    [embedded, partition.allItems, props.devices],
  )

  const stalledCount = useMemo(
    () => partition.allItems.filter(e => isStallWarning(e.chat)).length,
    [partition.allItems],
  )

  const runAction = async (key: string, fn: () => Promise<void>): Promise<void> => {
    if (busyActionId !== null) return
    setBusyActionId(key)
    try {
      await fn()
    } catch {
      // 错误由上层 Toast 提示
    } finally {
      setBusyActionId(null)
    }
  }

  const canCreate = canWrite && props.onCreateChat !== undefined
  const showBulkArchive =
    canWrite &&
    props.onArchiveMergedTasks !== undefined &&
    (partition.counts.merged > 0 || props.batchArchiveProgress != null)

  const handleOpenStageTask = (stageChatId: string, projectPath?: string, targetDevId?: string): void => {
    if (props.onOpenStageTask !== undefined) {
      props.onOpenStageTask(stageChatId, projectPath, targetDevId)
      return
    }
    const hit = partition.allItems.find(e => e.chat.chatId === stageChatId)
    if (hit !== undefined) props.onOpenChat(hit.device.deviceId, hit.chat)
  }

  const renderTaskCard = (entry: MobileTaskEntry): ReactNode => {
    const { device, chat, digest } = entry
    const urgent = (chat.pendingApprovals ?? 0) > 0
    const stalled = !urgent && isStallWarning(chat)
    const approvalPreview = urgent
      ? props.chatApprovalPreviews?.[`${device.deviceId}\u0000${chat.chatId}`]
      : undefined
    const approvalSummary =
      approvalPreview !== undefined ? formatChatApprovalSummary(approvalPreview) : ''
    const approvalRisk =
      approvalPreview !== undefined ? classifyApprovalRisk(approvalPreview) : null
    const highRiskApproval = approvalRisk === 'high'
    const canInlineApprove =
      urgent && canWrite && props.onQuickApproveChat !== undefined && device.status === 'online'
    const allowQuickOnce =
      canInlineApprove && approvalPreview?.kind === 'approval' && !highRiskApproval
    const canCardArchive =
      entry.canQuickArchive &&
      canWrite &&
      props.onArchiveTask !== undefined &&
      device.status === 'online'
    const archiveTargetId = entry.boundMission?.chatId ?? chat.chatId
    const archivingThis = props.archivingChatId === archiveTargetId
    const missionChildren = entry.missionChildren
    const missionTargetChatId =
      entry.boundMission?.chatId ?? (isMissionDigest(digest) ? chat.chatId : undefined)
    const missionTargetDeviceId = entry.boundMission?.deviceId ?? device.deviceId
    const hasStageToggle = hasMissionStagesExpandable(digest.missionProgress, missionChildren.length)
    const missionExpanded = hasStageToggle && expandedMissions[chat.chatId] === true
    const missionBadge =
      digest.missionProgress !== undefined ? formatMissionBadge(digest.missionProgress) : null
    const cardUrgent =
      urgent ||
      entry.status === 'blocked' ||
      entry.status === 'unconfirmed' ||
      entry.prClosedUnmerged ||
      entry.recycleStalled
    const cardClass = `m-card${cardUrgent ? ' urgent' : stalled ? ' stalled' : ''}`
    const quoteEntry = (target: MobileTaskEntry): (() => void) | undefined =>
      props.onQuoteTask !== undefined
        ? () =>
            props.onQuoteTask!(
              buildMobileChatReplyContext({
                chat: target.chat,
                device: target.device,
                ...(target.confirmation !== undefined ? { confirmation: target.confirmation } : {}),
                ...(target.digest.blockedSummary !== undefined
                  ? { blockedSummary: target.digest.blockedSummary }
                  : {}),
                ...(target.digest.branch !== undefined ? { branch: target.digest.branch } : {}),
              }),
            )
        : undefined
    const handleLongPressCard = quoteEntry(entry)

    return (
      <div key={`${device.deviceId}:${chat.chatId}`}>
        <LongPressSurface
          role="button"
          tabIndex={0}
          className={cardClass}
          dataTestId={`mobile-task-card-${chat.chatId}`}
          {...(handleLongPressCard !== undefined ? { onLongPress: handleLongPressCard } : {})}
          onClick={() => props.onOpenChat(device.deviceId, chat)}
          onKeyDown={e => {
            if (e.target !== e.currentTarget) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              props.onOpenChat(device.deviceId, chat)
            }
          }}
        >
          <div className="m-card-row">
            <StatusDot tone={mobileTaskDotTone(entry)} />
            <span className="m-card-title">{chatDisplayTitle(chat)}</span>
            {highRiskApproval ? (
              <span className="m-badge" data-testid={`mobile-task-high-risk-${chat.chatId}`}>
                {RISK_LABEL.high}
              </span>
            ) : null}
            {urgent ? (
              <span className="m-badge" data-testid={`mobile-task-pending-badge-${chat.chatId}`}>
                待审批 {chat.pendingApprovals}
              </span>
            ) : stalled ? (
              <span
                className="m-stall-badge"
                title={formatStallTooltip(chat, props.now)}
                data-testid={`mobile-task-stall-badge-${chat.chatId}`}
              >
                ⚡ {formatStallBadgeLabel(chat, props.now)}
              </span>
            ) : (
              <span
                className={`m-task-pill ${mobileTaskPrimaryPillTone(entry.status, entry.awaitingReview)}`}
                data-testid={`mobile-task-primary-badge-${chat.chatId}`}
              >
                {entry.primaryLabel}
              </span>
            )}
            <span className="muted" style={{ fontSize: 11, whiteSpace: 'nowrap', flexShrink: 0 }}>
              {relativeTime(chat.updatedAt, props.now)}
            </span>
          </div>

          <div className="m-card-meta">
            <span>{device.hostname}</span>
            <span>·</span>
            <span>{chat.cwd.split(/[\\/]/).filter(Boolean).pop() || chat.cwd}</span>
            <span>·</span>
            <span>{chat.engine}</span>
            {entry.boundMission !== undefined ? (
              <span
                className="m-task-pill neutral"
                data-testid={`mobile-task-composite-badge-${chat.chatId}`}
              >
                方案+监护
              </span>
            ) : null}
            {missionBadge !== null ? (
              <span
                className={`m-task-pill ${missionBadge.tone}`}
                data-testid={`mobile-task-mission-badge-${chat.chatId}`}
              >
                {missionBadge.label}
              </span>
            ) : null}
            {digest.prNumber !== undefined ? (
              <>
                <span>·</span>
                <span>
                  #{digest.prNumber}
                  {digest.prDraft === true &&
                  (digest.prState === undefined || digest.prState === 'open')
                    ? ' (draft)'
                    : digest.prState
                      ? ` (${digest.prState})`
                      : ''}
                </span>
              </>
            ) : null}
            {entry.confBadgeLabel !== null ? (
              <span className="m-task-pill warn">{entry.confBadgeLabel}</span>
            ) : null}
            {entry.ciBadge !== null ? (
              <span className={`m-task-pill ${entry.ciBadge.tone}`}>{entry.ciBadge.label}</span>
            ) : null}
            {entry.prClosedUnmerged ? (
              <span className="m-task-pill warn">PR已关闭 · 待确认回收</span>
            ) : null}
            {entry.recycleStalled ? (
              <span className="m-task-pill warn">滞留 &gt;24h</span>
            ) : null}
          </div>

          {urgent && approvalSummary !== '' ? (
            <div
              className="small muted"
              style={{
                marginTop: 4,
                fontFamily: 'var(--mono, monospace)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={approvalSummary}
              data-testid={`mobile-task-approval-summary-${chat.chatId}`}
            >
              {approvalSummary}
            </div>
          ) : digest.blockedSummary ? (
            <div className="small muted" style={{ marginTop: 4 }}>
              {digest.blockedSummary}
            </div>
          ) : entry.confirmation?.state === 'pending' && entry.confirmation.summary ? (
            <div className="small muted" style={{ marginTop: 4 }}>
              {entry.confirmation.summary}
            </div>
          ) : digest.missionProgress?.waitingReason ? (
            <div
              className="small muted"
              style={{ marginTop: 4 }}
              data-testid={`mobile-task-waiting-reason-${chat.chatId}`}
            >
              ⏳ {digest.missionProgress.waitingReason}
            </div>
          ) : null}

          {canInlineApprove || canCardArchive || hasStageToggle ? (
            <div
              className="m-inline-actions"
              onClick={e => e.stopPropagation()}
              onKeyDown={e => e.stopPropagation()}
            >
              {hasStageToggle ? (
                <Button
                  size="sm"
                  aria-expanded={missionExpanded}
                  data-testid={`mobile-task-mission-children-toggle-${chat.chatId}`}
                  onClick={() =>
                    setExpandedMissions(prev => ({ ...prev, [chat.chatId]: !missionExpanded }))
                  }
                >
                  {formatMissionStagesToggleLabel(
                    missionExpanded,
                    digest.missionProgress,
                    missionChildren.length,
                  )}
                </Button>
              ) : null}
              {canInlineApprove ? (
                <>
                  {allowQuickOnce ? (
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid={`mobile-task-approve-chat-${chat.chatId}`}
                      loading={busyActionId === `task:once:${chat.chatId}`}
                      disabled={busyActionId !== null}
                      onClick={() =>
                        void runAction(`task:once:${chat.chatId}`, () =>
                          props.onQuickApproveChat!(device.deviceId, chat, 'once'),
                        )
                      }
                    >
                      允许本次
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid={`mobile-task-open-detail-${chat.chatId}`}
                      onClick={() => props.onOpenChat(device.deviceId, chat)}
                    >
                      进入详情确认
                    </Button>
                  )}
                  {approvalPreview?.kind === 'approval' ? (
                    <Button
                      size="sm"
                      data-testid={`mobile-task-reject-chat-${chat.chatId}`}
                      loading={busyActionId === `task:reject:${chat.chatId}`}
                      disabled={busyActionId !== null}
                      onClick={() =>
                        void runAction(`task:reject:${chat.chatId}`, () =>
                          props.onQuickApproveChat!(device.deviceId, chat, 'reject'),
                        )
                      }
                    >
                      拒绝
                    </Button>
                  ) : null}
                </>
              ) : null}
              {canCardArchive ? (
                <Button
                  size="sm"
                  data-testid={`mobile-task-archive-${chat.chatId}`}
                  loading={archivingThis}
                  disabled={props.archivingChatId != null || props.batchArchiveProgress != null}
                  onClick={() =>
                    void props.onArchiveTask!({
                      chatId: archiveTargetId,
                      deviceId: entry.boundMission?.deviceId ?? device.deviceId,
                      ...(entry.boundMission !== undefined
                        ? { kind: 'task' as const }
                        : chat.kind !== undefined
                          ? { kind: chat.kind }
                          : {}),
                    })
                  }
                >
                  归档
                </Button>
              ) : null}
            </div>
          ) : null}
        </LongPressSurface>

        {missionExpanded ? (
          <MobileMissionCardStages
            cardChatId={chat.chatId}
            missionChatId={missionTargetChatId}
            missionDeviceId={missionTargetDeviceId}
            {...(digest.missionProgress !== undefined ? { missionProgress: digest.missionProgress } : {})}
            missionChildren={missionChildren}
            {...(props.connection !== undefined ? { connection: props.connection } : {})}
            {...(props.connectionOpen !== undefined ? { connectionOpen: props.connectionOpen } : {})}
            {...(missionTargetChatId !== undefined && props.initialMissionDataByChatId?.[missionTargetChatId] !== undefined
              ? { initialMissionData: props.initialMissionDataByChatId[missionTargetChatId]! }
              : {})}
            {...(entry.boundMission !== undefined ? { boundMission: entry.boundMission } : {})}
            onOpenChat={props.onOpenChat}
            onOpenStageTask={handleOpenStageTask}
            {...(missionTargetChatId !== undefined
              ? {
                  onOpenMissionBoard: () => {
                    if (entry.boundMission !== undefined) {
                      const bm = entry.boundMission
                      const bmDevId = bm.deviceId ?? device.deviceId
                      if (props.onOpenMission !== undefined) {
                        const liveMission = props.chatsByDevice[bmDevId]?.find(c => c.chatId === bm.chatId)
                        props.onOpenMission(bmDevId, liveMission ?? buildBoundMissionChat(chat, bm, digest.missionProgress))
                      } else if (props.onOpenStageTask !== undefined) {
                        props.onOpenStageTask(bm.chatId, bm.projectPath, bmDevId)
                      } else {
                        props.onOpenChat(bmDevId, buildBoundMissionChat(chat, bm, digest.missionProgress))
                      }
                    } else {
                      (props.onOpenMission ?? props.onOpenChat)(device.deviceId, chat)
                    }
                  },
                }
              : {})}
            onQuoteEntry={quoteEntry}
          />
        ) : null}
      </div>
    )
  }

  const filterOptions: ReadonlyArray<{ id: MobileTaskFilter; label: string; badge?: number }> = [
    { id: 'all', label: `全部 (${partition.counts.all})` },
    { id: 'attention', label: `待处理 (${partition.counts.attention})`, ...(partition.counts.attention > 0 ? { badge: partition.counts.attention } : {}) },
    { id: 'running', label: `运行中 (${partition.counts.running})` },
    { id: 'completed', label: `已完成未归档 (${partition.counts.completed})` },
  ]

  const taskBody = (
    <>
      {missions.length > 0 ? (
        <MobileMissionTimeline
          missions={missions}
          connection={props.connection ?? null}
          connectionOpen={props.connectionOpen === true}
          now={props.now}
          {...(props.initialMissionDataByChatId !== undefined ? { initialMissionDataByChatId: props.initialMissionDataByChatId } : {})}
          onOpenMissionChat={props.onOpenChat}
          {...(props.onQuoteTask !== undefined ? { onQuoteTask: props.onQuoteTask } : {})}
          onOpenStageTask={handleOpenStageTask}
        />
      ) : null}

      <div className={embedded ? 'm-tasks-toolbar' : undefined}>
        <div
          className="m-chips"
          role="tablist"
          aria-label="任务状态筛选"
          style={embedded ? { flex: 1, minWidth: 0, paddingBottom: 0 } : undefined}
        >
          {filterOptions.map(opt => (
            <button
              key={opt.id}
              type="button"
              className={`m-chip${filter === opt.id ? ' active' : ''}`}
              data-testid={`mobile-tasks-filter-${opt.id}`}
              onClick={() => setFilter(opt.id)}
            >
              {opt.label}
              {opt.badge !== undefined ? <span className="m-badge">{opt.badge}</span> : null}
            </button>
          ))}
        </div>
        {embedded && canCreate ? (
          <Button
            size="sm"
            variant="primary"
            data-testid="mobile-tasks-new-btn"
            onClick={() => setNewSheetOpen(true)}
          >
            + 新建
          </Button>
        ) : null}
      </div>

      {showBulkArchive ? (
        <div className="m-tasks-bulk-bar">
          <span className="muted small">有 {partition.counts.merged} 项已合并任务可安全归档</span>
          <Button
            size="sm"
            data-testid="mobile-tasks-archive-all-merged"
            loading={props.batchArchiveProgress != null}
            disabled={props.batchArchiveProgress != null || props.archivingChatId != null}
            onClick={() => void props.onArchiveMergedTasks!(partition.mergedDigests)}
          >
            {props.batchArchiveProgress != null
              ? `归档中 (${props.batchArchiveProgress.completed}/${props.batchArchiveProgress.total})…`
              : `一键归档已合并 (${partition.counts.merged})`}
          </Button>
        </div>
      ) : null}

      {partition.groups.length === 0 ? (
        <div
          className="muted small"
          style={{ textAlign: 'center', margin: noScrollWrapper ? '16px 0' : '40px 0 0' }}
        >
          {embedded
            ? '当前筛选下暂无活跃任务，点击右上角「+ 新建」快速发起新对话。'
            : '当前筛选下暂无任务，点击右下角「+」快速发起新对话。'}
        </div>
      ) : (
        partition.groups.map(group => (
          <div
            key={group.key}
            className="m-task-group"
            data-testid={`mobile-task-group-${group.key}`}
          >
            <div
              className="m-task-group-head"
              data-testid={`mobile-task-group-head-${group.key}`}
            >
              <span className={`m-task-group-dot ${group.key}`} aria-hidden="true" />
              <span>{group.label}</span>
              <span className="m-task-group-count">{group.items.length}</span>
            </div>
            {group.items.map(renderTaskCard)}
          </div>
        ))
      )}
    </>
  )

  return (
    <div
      style={
        noScrollWrapper
          ? { display: 'flex', flexDirection: 'column' }
          : { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }
      }
      data-testid="mobile-tasks-view"
    >
      {!embedded ? (
        <header className="m-appbar">
          <div className="m-appbar-title">
            <strong>任务</strong>
            <small>
              共 {partition.counts.all} 项 · {partition.counts.running} 运行中
              {partition.counts.attention > 0 ? ` · ${partition.counts.attention} 待处理` : ''}
              {stalledCount > 0 ? ` · ${stalledCount} 疑似卡死` : ''}
            </small>
          </div>
          {props.onOpenSettings !== undefined ? (
            <button
              type="button"
              className="m-icon-btn"
              aria-label="设置"
              data-testid="mobile-open-settings-btn"
              onClick={props.onOpenSettings}
            >
              ⚙️
            </button>
          ) : null}
        </header>
      ) : null}

      {noScrollWrapper ? taskBody : <div className="m-scroll">{taskBody}</div>}

      {!embedded && canCreate ? (
        <button
          type="button"
          className="m-fab"
          aria-label="新建任务或对话"
          data-testid="mobile-tasks-fab-new"
          onClick={() => setNewSheetOpen(true)}
        >
          +
        </button>
      ) : null}

      {props.onCreateChat !== undefined ? (
        <MobileNewChatSheet
          open={newSheetOpen}
          devices={props.devices}
          projects={props.projects}
          {...(props.defaultDeviceId !== undefined
            ? { defaultDeviceId: props.defaultDeviceId }
            : {})}
          {...(props.enabledEnginesByDevice !== undefined
            ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
            : {})}
          onClose={() => setNewSheetOpen(false)}
          onCreateChat={props.onCreateChat}
        />
      ) : null}
    </div>
  )
}
