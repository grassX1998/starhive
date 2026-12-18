import type { ChatEngine, ChatSummary, DeviceSummary, Project } from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { relativeTime } from '../copy'
import { Button, StatusDot } from '../ui'
import { MobileNewChatSheet } from './MobileNewChatSheet'

function chatDisplayTitle(chat: ChatSummary): string {
  return chat.title?.trim() || `${chat.engine} 对话`
}

type TaskFilter = 'all' | 'pending' | 'running' | 'done'

export interface MobileTasksViewProps {
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  canWrite?: boolean
  now: number
  onOpenChat: (deviceId: string, chat: ChatSummary) => void
  onCreateChat: (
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
 * Tab 3：任务列表视图（Stage 1 承接全部任务/对话筛选与快审，Stage 3 顶部接入 Mission 纵向推进图）。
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
      const pa = (a.chat.pendingApprovals ?? 0) > 0 ? 2 : a.chat.turnState === 'running' ? 1 : 0
      const pb = (b.chat.pendingApprovals ?? 0) > 0 ? 2 : b.chat.turnState === 'running' ? 1 : 0
      if (pa !== pb) return pb - pa
      return Date.parse(b.chat.updatedAt) - Date.parse(a.chat.updatedAt)
    })
  }, [props.chatsByDevice, props.devices])

  const pendingCount = entries.filter(e => (e.chat.pendingApprovals ?? 0) > 0).length
  const runningCount = entries.filter(e => e.chat.turnState === 'running').length

  const filtered = entries.filter(e => {
    const isPending = (e.chat.pendingApprovals ?? 0) > 0
    const isRunning = e.chat.turnState === 'running'
    if (filter === 'pending') return isPending
    if (filter === 'running') return isRunning
    if (filter === 'done') return !isPending && !isRunning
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

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-tasks-view"
    >
      <header className="m-appbar">
        <div className="m-appbar-title">
          <strong>任务</strong>
          <small>
            共 {entries.length} 项 · {runningCount} 运行中
            {pendingCount > 0 ? ` · ${pendingCount} 待审批` : ''}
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

      <div className="m-scroll">
        <div className="m-chips" role="tablist" aria-label="任务状态筛选">
          <button
            type="button"
            className={`m-chip${filter === 'all' ? ' active' : ''}`}
            onClick={() => setFilter('all')}
          >
            全部 ({entries.length})
          </button>
          <button
            type="button"
            className={`m-chip${filter === 'pending' ? ' active' : ''}`}
            onClick={() => setFilter('pending')}
          >
            待审批 {pendingCount > 0 ? <span className="m-badge">{pendingCount}</span> : null}
          </button>
          <button
            type="button"
            className={`m-chip${filter === 'running' ? ' active' : ''}`}
            onClick={() => setFilter('running')}
          >
            运行中 ({runningCount})
          </button>
          <button
            type="button"
            className={`m-chip${filter === 'done' ? ' active' : ''}`}
            onClick={() => setFilter('done')}
          >
            已完成
          </button>
        </div>

        {filtered.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 40 }}>
            当前筛选下暂无任务，点击右下角「+」快速发起新对话。
          </div>
        ) : (
          filtered.map(({ device, chat }) => {
            const urgent = (chat.pendingApprovals ?? 0) > 0
            const running = chat.turnState === 'running'
            const canInlineApprove =
              urgent && canWrite && props.onQuickApproveChat !== undefined && device.status === 'online'
            return (
              <div
                key={`${device.deviceId}:${chat.chatId}`}
                role="button"
                tabIndex={0}
                className={`m-card${urgent ? ' urgent' : ''}`}
                onClick={() => props.onOpenChat(device.deviceId, chat)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    props.onOpenChat(device.deviceId, chat)
                  }
                }}
              >
                <div className="m-card-row">
                  <StatusDot tone={urgent ? 'warn' : running ? 'ok' : 'off'} />
                  <span className="m-card-title">{chatDisplayTitle(chat)}</span>
                  <span className="muted" style={{ fontSize: 11 }}>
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
                {canInlineApprove ? (
                  <div
                    className="m-inline-actions"
                    onClick={e => e.stopPropagation()}
                    onKeyDown={e => e.stopPropagation()}
                  >
                    <Button
                      variant="primary"
                      size="sm"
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
                    <Button
                      size="sm"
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
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>

      <button
        type="button"
        className="m-fab"
        aria-label="新建任务或对话"
        data-testid="mobile-tasks-fab-new"
        onClick={() => setNewSheetOpen(true)}
      >
        +
      </button>

      <MobileNewChatSheet
        open={newSheetOpen}
        devices={props.devices}
        projects={props.projects}
        onClose={() => setNewSheetOpen(false)}
        onCreateChat={props.onCreateChat}
      />
    </div>
  )
}
