import type {
  ChatEngine,
  ChatSummary,
  DeviceSummary,
  MissionGetResponse,
  Project,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { classifyApprovalRisk, RISK_LABEL } from '../components/chat/approvalRisk'
import {
  formatStallBadgeLabel,
  formatStallTooltip,
  isStallWarning,
} from '../components/chat/stallFormat'
import {
  formatChatApprovalSummary,
  type InboxChatApprovalPreview,
} from '../components/sidebar/SidebarAttentionInbox'
import type { UiConnection } from '../conn/UiConnection'
import { relativeTime } from '../copy'
import { Button, StatusDot } from '../ui'
import { MobileMissionTimeline, type MobileMissionEntry } from './MobileMissionTimeline'
import { MobileNewChatSheet } from './MobileNewChatSheet'

function chatDisplayTitle(chat: ChatSummary): string {
  return chat.title?.trim() || `${chat.engine} 对话`
}

function isMissionSummary(chat: ChatSummary): boolean {
  return chat.taskKind === 'orchestrator' || chat.missionProgress !== undefined
}

type TaskFilter = 'all' | 'active' | 'done'

export interface MobileTasksViewProps {
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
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
  onOpenChat: (deviceId: string, chat: ChatSummary) => void
  onOpenStageTask?: (chatId: string, projectPath?: string, deviceId?: string) => void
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
  onOpenSettings?: () => void
}

/**
 * Tab 3：任务与 Mission 聚合视图：
 * - 顶部：托管 Mission 纵向阶段依赖推进时间轴（`MobileMissionTimeline`）；
 * - 下方：任务列表支持状态筛选（全部 / 活跃 / 已完成），自动高亮待审批与疑似卡死任务。
 */
export function MobileTasksView(props: MobileTasksViewProps): ReactNode {
  const [filter, setFilter] = useState<TaskFilter>('all')
  const [newSheetOpen, setNewSheetOpen] = useState(false)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const canWrite = props.canWrite !== false

  const entries = useMemo(() => {
    const devMap = new Map(props.devices.map(d => [d.deviceId, d]))
    const list: { device: DeviceSummary; chat: ChatSummary }[] = []
    for (const [deviceId, chats] of Object.entries(props.chatsByDevice)) {
      const device = devMap.get(deviceId)
      if (!device) continue
      for (const chat of chats) {
        if (chat.archived) continue
        list.push({ device, chat })
      }
    }
    return list.sort((a, b) => {
      const rank = (c: ChatSummary): number => {
        if ((c.pendingApprovals ?? 0) > 0) return 3
        if (isStallWarning(c)) return 2
        if (c.turnState === 'running') return 1
        return 0
      }
      const ra = rank(a.chat)
      const rb = rank(b.chat)
      if (ra !== rb) return rb - ra
      return Date.parse(b.chat.updatedAt) - Date.parse(a.chat.updatedAt)
    })
  }, [props.chatsByDevice, props.devices])

  const missions = useMemo<MobileMissionEntry[]>(
    () => entries.filter(e => isMissionSummary(e.chat)),
    [entries],
  )

  const pendingCount = entries.filter(e => (e.chat.pendingApprovals ?? 0) > 0).length
  const stalledCount = entries.filter(e => isStallWarning(e.chat)).length
  const activeCount = entries.filter(
    e => (e.chat.pendingApprovals ?? 0) > 0 || e.chat.turnState === 'running',
  ).length
  const doneCount = entries.length - activeCount

  const filtered = entries.filter(e => {
    const isActive = (e.chat.pendingApprovals ?? 0) > 0 || e.chat.turnState === 'running'
    if (filter === 'active') return isActive
    if (filter === 'done') return !isActive
    return true
  })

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

  const embedded = props.embedded === true
  const noScrollWrapper = props.noScrollWrapper === true
  const canCreate = canWrite && props.onCreateChat !== undefined

  const taskBody = (
    <>
      {missions.length > 0 ? (
        <MobileMissionTimeline
          missions={missions}
          connection={props.connection ?? null}
          connectionOpen={props.connectionOpen === true}
          now={props.now}
          {...(props.initialMissionDataByChatId !== undefined
            ? { initialMissionDataByChatId: props.initialMissionDataByChatId }
            : {})}
          onOpenMissionChat={props.onOpenChat}
          onOpenStageTask={(chatId, projectPath, deviceId) => {
            if (props.onOpenStageTask !== undefined) {
              props.onOpenStageTask(chatId, projectPath, deviceId)
              return
            }
            const hit = entries.find(e => e.chat.chatId === chatId)
            if (hit !== undefined) {
              props.onOpenChat(hit.device.deviceId, hit.chat)
            }
          }}
        />
      ) : null}

      <div className={embedded ? 'm-tasks-toolbar' : undefined}>
        <div
          className="m-chips"
          role="tablist"
          aria-label="任务状态筛选"
          style={embedded ? { flex: 1, minWidth: 0, paddingBottom: 0 } : undefined}
        >
          <button
            type="button"
            className={`m-chip${filter === 'all' ? ' active' : ''}`}
            data-testid="mobile-tasks-filter-all"
            onClick={() => setFilter('all')}
          >
            全部 ({entries.length})
          </button>
          <button
            type="button"
            className={`m-chip${filter === 'active' ? ' active' : ''}`}
            data-testid="mobile-tasks-filter-active"
            onClick={() => setFilter('active')}
          >
            活跃 ({activeCount})
            {pendingCount > 0 ? <span className="m-badge">{pendingCount}</span> : null}
          </button>
          <button
            type="button"
            className={`m-chip${filter === 'done' ? ' active' : ''}`}
            data-testid="mobile-tasks-filter-done"
            onClick={() => setFilter('done')}
          >
            已完成 ({doneCount})
          </button>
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

      {filtered.length === 0 ? (
        <div
          className="muted small"
          style={{ textAlign: 'center', margin: noScrollWrapper ? '16px 0' : '40px 0 0' }}
        >
          {embedded
            ? '当前筛选下暂无归属任务，点击右上角「+ 新建」快速发起新对话。'
            : '当前筛选下暂无任务，点击右下角「+」快速发起新对话。'}
        </div>
      ) : (
        filtered.map(({ device, chat }) => {
          const urgent = (chat.pendingApprovals ?? 0) > 0
          const stalled = !urgent && isStallWarning(chat)
          const running = chat.turnState === 'running'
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
            canInlineApprove &&
            approvalPreview?.kind === 'approval' &&
            !highRiskApproval
          const cardClass = `m-card${urgent ? ' urgent' : stalled ? ' stalled' : ''}`
          return (
            <div
              key={`${device.deviceId}:${chat.chatId}`}
              role="button"
              tabIndex={0}
              className={cardClass}
              data-testid={`mobile-task-card-${chat.chatId}`}
              onClick={() => props.onOpenChat(device.deviceId, chat)}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  props.onOpenChat(device.deviceId, chat)
                }
              }}
            >
              <div className="m-card-row">
                <StatusDot tone={urgent || stalled ? 'warn' : running ? 'ok' : 'off'} />
                <span className="m-card-title">{chatDisplayTitle(chat)}</span>
                {highRiskApproval ? (
                  <span
                    className="m-badge"
                    data-testid={`mobile-task-high-risk-${chat.chatId}`}
                  >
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
                ) : null}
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
              ) : null}
              {canInlineApprove ? (
                <div
                  className="m-inline-actions"
                  onClick={e => e.stopPropagation()}
                  onKeyDown={e => e.stopPropagation()}
                >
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
                </div>
              ) : null}
            </div>
          )
        })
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
              共 {entries.length} 项 · {activeCount} 活跃
              {pendingCount > 0 ? ` · ${pendingCount} 待审批` : ''}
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
