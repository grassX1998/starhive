import { DEFAULT_ENGINE, type ChatEngine, type ChatSummary, type DeviceSummary, type HostAgentScope, type Project } from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import { basename, relativeTime } from '../copy'
import { Button, StatusDot } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

function chatDisplayTitle(chat: ChatSummary): string {
  return chat.title?.trim() || `${chat.engine} 对话`
}

export interface MobileInboxEntry {
  device: DeviceSummary
  chat: ChatSummary
}

export interface MobileInboxViewProps {
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  /** 统一待处理收件箱（Host 待确认、入域审批、自动化提案等非 Chat 项）。 */
  attentionItems?: readonly UnifiedAttentionItem[]
  canWrite?: boolean
  now: number
  connectionPhase: string
  onOpenChat: (deviceId: string, chat: ChatSummary) => void
  onCreateChat: (deviceId: string, cwd: string, engine: ChatEngine, firstMessage: string) => Promise<void>
  onApproveJoinRequest?: (requestId: string, hostname: string) => Promise<void>
  onRejectJoinRequest?: (requestId: string, hostname: string) => Promise<void>
  onApproveProposal?: (deviceId: string, scope: HostAgentScope, proposalId: string) => Promise<void>
  onDismissProposal?: (deviceId: string, scope: HostAgentScope, proposalId: string) => Promise<void>
  onQuickApproveChat?: (deviceId: string, chat: ChatSummary, decision: 'once' | 'reject') => Promise<void>
}

type InboxFilter = 'all' | 'pending' | 'running' | 'done'

function isPendingChat(chat: ChatSummary): boolean {
  return (chat.pendingApprovals ?? 0) > 0
}

function isRunningChat(chat: ChatSummary): boolean {
  return chat.turnState === 'running'
}

/**
 * Tab 1：任务 / 动态聚合首页（Android 手机端默认首屏）：
 * - 待审批/待回答卡片自动置顶并高亮 `--warn`；
 * - 支持横向筛选胶囊（全部 / 待处理 / 运行中 / 已完成）；
 * - 右下角 56dp FAB 一键弹出「新建任务/对话」Bottom Sheet。
 */
export function MobileInboxView(props: MobileInboxViewProps): ReactNode {
  const [filter, setFilter] = useState<InboxFilter>('all')
  const [newSheetOpen, setNewSheetOpen] = useState(false)
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('')
  const [selectedCwd, setSelectedCwd] = useState<string>('')
  const [selectedEngine, setSelectedEngine] = useState<ChatEngine>(DEFAULT_ENGINE)
  const [firstPrompt, setFirstPrompt] = useState('')
  const [creating, setCreating] = useState(false)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set())
  const canWrite = props.canWrite !== false

  const runInlineAction = async (key: string, fn: () => Promise<void>, hideId?: string): Promise<void> => {
    if (busyActionId !== null) return
    setBusyActionId(key)
    try {
      await fn()
      if (hideId !== undefined) {
        setDismissedIds(prev => new Set(prev).add(hideId))
      }
    } catch {
      // 错误由上层 Toast 提示
    } finally {
      setBusyActionId(null)
    }
  }

  const entries = useMemo(() => {
    const devMap = new Map(props.devices.map(d => [d.deviceId, d]))
    const list: MobileInboxEntry[] = []
    for (const [deviceId, chats] of Object.entries(props.chatsByDevice)) {
      const device = devMap.get(deviceId)
      if (!device) continue
      for (const chat of chats) {
        if (chat.archived) continue
        list.push({ device, chat })
      }
    }
    return list.sort((a, b) => {
      const pa = isPendingChat(a.chat) ? 2 : isRunningChat(a.chat) ? 1 : 0
      const pb = isPendingChat(b.chat) ? 2 : isRunningChat(b.chat) ? 1 : 0
      if (pa !== pb) return pb - pa
      return Date.parse(b.chat.updatedAt) - Date.parse(a.chat.updatedAt)
    })
  }, [props.chatsByDevice, props.devices])

  const extraAttention = useMemo(
    () => (props.attentionItems ?? []).filter(item => item.kind !== 'chat' && !dismissedIds.has(item.id)),
    [dismissedIds, props.attentionItems],
  )

  const pendingCount = entries.filter(e => isPendingChat(e.chat)).length + extraAttention.length
  const runningCount = entries.filter(e => isRunningChat(e.chat)).length

  const filtered = entries.filter(e => {
    if (filter === 'pending') return isPendingChat(e.chat)
    if (filter === 'running') return isRunningChat(e.chat)
    if (filter === 'done') return !isPendingChat(e.chat) && !isRunningChat(e.chat)
    return true
  })
  const showExtraAttention = (filter === 'all' || filter === 'pending') && extraAttention.length > 0

  const onlineDevices = props.devices.filter(d => d.status === 'online')
  const activeDevId = onlineDevices.some(d => d.deviceId === selectedDeviceId)
    ? selectedDeviceId
    : (onlineDevices[0]?.deviceId ?? '')
  const activeDevice = onlineDevices.find(d => d.deviceId === activeDevId)
  const deviceProjects = props.projects.filter(p => p.deviceId === activeDevId)
  const activeCwd = selectedCwd || deviceProjects[0]?.path || activeDevice?.home || '~'

  const handleSubmitNew = async (): Promise<void> => {
    if (!activeDevId || creating) return
    setCreating(true)
    try {
      await props.onCreateChat(activeDevId, activeCwd, selectedEngine, firstPrompt.trim())
      setFirstPrompt('')
      setNewSheetOpen(false)
    } catch {
      // 错误已由上层 Toast 提示，保持弹窗开启便于重试。
    } finally {
      setCreating(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="mobile-inbox-view">
      <header className="m-appbar">
        <div className="m-appbar-title">
          <strong>任务与动态</strong>
          <small>
            {onlineDevices.length} 台在线节点 · {pendingCount > 0 ? `${pendingCount} 项待处理` : '无阻塞审批'}
          </small>
        </div>
        <StatusDot tone={props.connectionPhase === 'open' ? 'ok' : 'warn'} />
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
            待处理 {pendingCount > 0 ? <span className="m-badge">{pendingCount}</span> : null}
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

        {showExtraAttention ? (
          <div data-testid="mobile-unified-attention">
            {extraAttention.map(entry => {
              if (entry.kind === 'host_attention') {
                const total =
                  entry.attention.pendingDecisionsCount + entry.attention.unconfirmedTasksCount
                return (
                  <div
                    key={entry.id}
                    className="m-card urgent"
                    data-testid={`mobile-attention-host-${entry.attention.id}`}
                  >
                    <div className="m-card-row">
                      <StatusDot tone="warn" />
                      <span className="m-card-title">{entry.attention.label}</span>
                      <span className="m-badge">{total}</span>
                    </div>
                    <div className="m-card-meta">
                      <span>{entry.attention.sourceKind === 'bot' ? '场景助手' : 'Host Agent'}</span>
                      <span>·</span>
                      <span>{entry.attention.pendingDecisionsCount} 项待拍板</span>
                      {entry.attention.unconfirmedTasksCount > 0 ? (
                        <>
                          <span>·</span>
                          <span>{entry.attention.unconfirmedTasksCount} 项待确认</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                )
              }
              if (entry.kind === 'join_request') {
                const req = entry.request
                return (
                  <div
                    key={entry.id}
                    className="m-card urgent"
                    data-testid={`mobile-attention-join-${req.requestId}`}
                  >
                    <div className="m-card-row">
                      <StatusDot tone="warn" />
                      <span className="m-card-title">入域审批 · {req.hostname}</span>
                      <code style={{ fontSize: 11 }}>{req.sasCode}</code>
                    </div>
                    <div className="m-card-meta">
                      <span>
                        {req.os}/{req.arch}
                      </span>
                      <span>·</span>
                      <span>核对 6 位确认码后可原地审批</span>
                    </div>
                    {canWrite && (props.onApproveJoinRequest !== undefined || props.onRejectJoinRequest !== undefined) ? (
                      <div className="m-inline-actions">
                        {props.onApproveJoinRequest !== undefined ? (
                          <Button
                            variant="primary"
                            size="sm"
                            data-testid={`mobile-inline-approve-join-${req.requestId}`}
                            loading={busyActionId === `join:ok:${req.requestId}`}
                            disabled={busyActionId !== null}
                            onClick={() =>
                              void runInlineAction(
                                `join:ok:${req.requestId}`,
                                () => props.onApproveJoinRequest!(req.requestId, req.hostname),
                                entry.id,
                              )
                            }
                          >
                            批准入域
                          </Button>
                        ) : null}
                        {props.onRejectJoinRequest !== undefined ? (
                          <Button
                            size="sm"
                            data-testid={`mobile-inline-reject-join-${req.requestId}`}
                            loading={busyActionId === `join:no:${req.requestId}`}
                            disabled={busyActionId !== null}
                            onClick={() =>
                              void runInlineAction(
                                `join:no:${req.requestId}`,
                                () => props.onRejectJoinRequest!(req.requestId, req.hostname),
                                entry.id,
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
              }
              if (entry.kind === 'proposal') {
                const prop = entry.proposal
                const scopeLabel =
                  prop.projectPath !== undefined
                    ? `${basename(prop.projectPath)}@${prop.hostname}`
                    : prop.hostname
                return (
                  <div
                    key={entry.id}
                    className="m-card urgent"
                    data-testid={`mobile-attention-proposal-${prop.id}`}
                  >
                    <div className="m-card-row">
                      <StatusDot tone="warn" />
                      <span className="m-card-title">{prop.proposal.title}</span>
                      <span className="muted" style={{ fontSize: 11 }}>
                        提案·{prop.proposal.severity}
                      </span>
                    </div>
                    <div className="m-card-meta">
                      <span>{scopeLabel}</span>
                      <span>·</span>
                      <span>{prop.proposal.category}</span>
                    </div>
                    {canWrite && (props.onApproveProposal !== undefined || props.onDismissProposal !== undefined) ? (
                      <div className="m-inline-actions">
                        {props.onApproveProposal !== undefined ? (
                          <Button
                            variant="primary"
                            size="sm"
                            data-testid={`mobile-inline-approve-proposal-${prop.id}`}
                            loading={busyActionId === `prop:ok:${prop.id}`}
                            disabled={busyActionId !== null}
                            onClick={() =>
                              void runInlineAction(
                                `prop:ok:${prop.id}`,
                                () => props.onApproveProposal!(prop.deviceId, prop.scope, prop.proposal.id),
                                entry.id,
                              )
                            }
                          >
                            批准执行
                          </Button>
                        ) : null}
                        {props.onDismissProposal !== undefined ? (
                          <Button
                            size="sm"
                            data-testid={`mobile-inline-dismiss-proposal-${prop.id}`}
                            loading={busyActionId === `prop:no:${prop.id}`}
                            disabled={busyActionId !== null}
                            onClick={() =>
                              void runInlineAction(
                                `prop:no:${prop.id}`,
                                () => props.onDismissProposal!(prop.deviceId, prop.scope, prop.proposal.id),
                                entry.id,
                              )
                            }
                          >
                            忽略
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )
              }
              return null
            })}
          </div>
        ) : null}

        {filtered.length === 0 && !showExtraAttention ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 40 }}>
            当前筛选下暂无任务，点击右下角「+」快速发起新对话。
          </div>
        ) : (
          filtered.map(({ device, chat }) => {
            const urgent = isPendingChat(chat)
            const running = isRunningChat(chat)
            const canInlineChatApprove =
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
                {urgent ? (
                  <div className="m-urgent-banner">
                    等待审批 ({chat.pendingApprovals}) · {canInlineChatApprove ? '可原地快审或点击查看详情' : '点击立即处理'}
                  </div>
                ) : null}
                {canInlineChatApprove ? (
                  <div
                    className="m-inline-actions"
                    onClick={e => e.stopPropagation()}
                    onKeyDown={e => e.stopPropagation()}
                  >
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid={`mobile-inline-approve-chat-${chat.chatId}`}
                      loading={busyActionId === `chat:once:${chat.chatId}`}
                      disabled={busyActionId !== null}
                      onClick={() =>
                        void runInlineAction(`chat:once:${chat.chatId}`, () =>
                          props.onQuickApproveChat!(device.deviceId, chat, 'once'),
                        )
                      }
                    >
                      允许本次
                    </Button>
                    <Button
                      size="sm"
                      data-testid={`mobile-inline-reject-chat-${chat.chatId}`}
                      loading={busyActionId === `chat:reject:${chat.chatId}`}
                      disabled={busyActionId !== null}
                      onClick={() =>
                        void runInlineAction(`chat:reject:${chat.chatId}`, () =>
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
        data-testid="mobile-fab-new"
        onClick={() => setNewSheetOpen(true)}
      >
        +
      </button>

      <MobileBottomSheet
        open={newSheetOpen}
        title="新建任务 / 对话"
        onClose={() => setNewSheetOpen(false)}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <label>
            <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
              目标计算节点
            </span>
            <select
              aria-label="选择设备"
              value={activeDevId}
              onChange={e => {
                setSelectedDeviceId(e.target.value)
                setSelectedCwd('')
              }}
              style={{ width: '100%', minHeight: 40 }}
            >
              {onlineDevices.map(d => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.hostname} ({d.os}/{d.arch})
                </option>
              ))}
            </select>
          </label>

          <label>
            <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
              项目路径
            </span>
            {deviceProjects.length > 0 ? (
              <select
                aria-label="选择项目"
                value={activeCwd}
                onChange={e => setSelectedCwd(e.target.value)}
                style={{ width: '100%', minHeight: 40 }}
              >
                {deviceProjects.map(p => (
                  <option key={p.path} value={p.path}>
                    {p.path}
                  </option>
                ))}
              </select>
            ) : (
              <input
                aria-label="工作目录"
                type="text"
                value={activeCwd}
                onChange={e => setSelectedCwd(e.target.value)}
                style={{ width: '100%', minHeight: 40 }}
              />
            )}
          </label>

          <label>
            <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
              Agent 引擎
            </span>
            <select
              aria-label="选择引擎"
              value={selectedEngine}
              onChange={e => setSelectedEngine(e.target.value as ChatEngine)}
              style={{ width: '100%', minHeight: 40 }}
            >
              <option value="agy">Antigravity (AGY)</option>
              <option value="claude">Claude Code</option>
              <option value="codex">Codex</option>
              <option value="opencode">OpenCode</option>
            </select>
          </label>

          <label>
            <span className="small muted" style={{ display: 'block', marginBottom: 4 }}>
              首条指令（可选）
            </span>
            <textarea
              aria-label="首条指令"
              rows={3}
              value={firstPrompt}
              onChange={e => setFirstPrompt(e.target.value)}
              placeholder="描述要执行的任务…"
              style={{ width: '100%' }}
            />
          </label>

          <Button
            variant="primary"
            style={{ minHeight: 44 }}
            loading={creating}
            disabled={!activeDevId}
            onClick={() => void handleSubmitNew()}
          >
            创建并进入对话
          </Button>
        </div>
      </MobileBottomSheet>
    </div>
  )
}
