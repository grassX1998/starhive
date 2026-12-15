import type { DeviceSummary, HostProposal, ProposalApplyAction } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import type { ToastTone } from '../../state/appState'
import { Button, IconButton } from '../../ui'
import { MarkdownView } from '../chat/MarkdownView'

export interface SessionReviewViewProps {
  devices: readonly DeviceSummary[]
  connection: UiConnection | null
  canWrite: boolean
  sidebarVisible: boolean
  onShowSidebar: () => void
  onToast: (message: string, actionLabel?: string, action?: () => void, tone?: ToastTone) => void
}

interface DeviceProposalEntry {
  deviceId: string
  hostname: string
  proposal: HostProposal
}

type StatusFilter = 'pending' | 'dispatched' | 'rejected' | 'all'
type ActionFilter = 'all' | ProposalApplyAction

function effectiveAction(p: HostProposal): ProposalApplyAction {
  return p.applyAction ?? 'dispatch_task'
}

function actionLabel(action: ProposalApplyAction): string {
  if (action === 'append_memory') return '写入记忆'
  if (action === 'upsert_flow') return '创建流程'
  return '派发任务'
}

function applyButtonLabel(action: ProposalApplyAction): string {
  if (action === 'append_memory') return '一键采纳到记忆'
  if (action === 'upsert_flow') return '一键创建流程'
  return '一键派发任务'
}

function statusLabel(status: HostProposal['status']): { label: string; color: string } {
  if (status === 'dispatched') return { label: '已采纳', color: 'var(--ok, #16a34a)' }
  if (status === 'rejected') return { label: '已忽略', color: 'var(--muted, #94a3b8)' }
  if (status === 'approved') return { label: '执行中', color: 'var(--pri, #6366f1)' }
  return { label: '待处理', color: 'var(--pri, #6366f1)' }
}

/**
 * 全局静默「复盘与进化」视图：
 * - 统一聚合各在线设备的 ProposalStore 提案（支持 append_memory / upsert_flow / dispatch_task 一键动作）；
 * - 零红点、零弹窗打扰，用户按需进入审阅与采纳。
 */
export function SessionReviewView(props: SessionReviewViewProps): ReactNode {
  const { devices, connection, canWrite, onToast } = props
  const [entries, setEntries] = useState<DeviceProposalEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('pending')
  const [actionFilter, setActionFilter] = useState<ActionFilter>('all')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const onlineDevices = useMemo(
    () => devices.filter(d => d.status === 'online'),
    [devices],
  )

  const refresh = useCallback(async (): Promise<void> => {
    if (connection === null || onlineDevices.length === 0) {
      setEntries([])
      return
    }
    setLoading(true)
    try {
      const results = await Promise.all(
        onlineDevices.map(async device => {
          try {
            const res = await connection.hostAgent.listProposals(device.deviceId, { kind: 'device' })
            return res.proposals.map(proposal => ({
              deviceId: device.deviceId,
              hostname: device.hostname,
              proposal,
            }))
          } catch {
            return []
          }
        }),
      )
      const merged = results
        .flat()
        .sort((a, b) => Date.parse(b.proposal.updatedAt) - Date.parse(a.proposal.updatedAt))
      setEntries(merged)
    } finally {
      setLoading(false)
    }
  }, [connection, onlineDevices])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (connection === null) return
    return connection.subscribe((ev: ConnectionEvent) => {
      if (ev.type !== 'host-agent-event' || ev.event.type !== 'proposals_changed') return
      const dev = onlineDevices.find(d => d.deviceId === ev.deviceId)
      if (dev === undefined) return
      const incoming = ev.event.proposals
      setEntries(prev => {
        const others = prev.filter(item => item.deviceId !== ev.deviceId)
        const next = incoming.map((proposal: HostProposal) => ({
          deviceId: ev.deviceId,
          hostname: dev.hostname,
          proposal,
        }))
        return [...others, ...next].sort(
          (a, b) => Date.parse(b.proposal.updatedAt) - Date.parse(a.proposal.updatedAt),
        )
      })
    })
  }, [connection, onlineDevices])

  const counts = useMemo(() => {
    let pending = 0
    let adopted = 0
    let rejected = 0
    for (const item of entries) {
      if (item.proposal.status === 'pending') pending += 1
      else if (item.proposal.status === 'dispatched') adopted += 1
      else if (item.proposal.status === 'rejected') rejected += 1
    }
    return { pending, adopted, rejected, total: entries.length }
  }, [entries])

  const visible = useMemo(
    () =>
      entries.filter(({ proposal }) => {
        if (statusFilter !== 'all' && proposal.status !== statusFilter) return false
        if (actionFilter !== 'all' && effectiveAction(proposal) !== actionFilter) return false
        return true
      }),
    [actionFilter, entries, statusFilter],
  )

  const handleApply = async (entry: DeviceProposalEntry): Promise<void> => {
    if (connection === null) return
    const key = `${entry.deviceId}:${entry.proposal.id}`
    const action = effectiveAction(entry.proposal)
    setBusyKey(key)
    try {
      await connection.hostAgent.approveProposal(entry.deviceId, {
        scope: { kind: 'device' },
        proposalId: entry.proposal.id,
      })
      const msg =
        action === 'append_memory'
          ? `已采纳并写入 memory.md：${entry.proposal.title}`
          : action === 'upsert_flow'
            ? `已采纳并创建流程：${entry.proposal.title}`
            : `已采纳并派发任务：${entry.proposal.title}`
      onToast(msg, undefined, undefined, 'success')
      await refresh()
    } catch (error) {
      onToast(
        error instanceof Error ? error.message : '采纳复盘建议失败',
        undefined,
        undefined,
        'error',
      )
    } finally {
      setBusyKey(null)
    }
  }

  const handleDismiss = async (entry: DeviceProposalEntry): Promise<void> => {
    if (connection === null) return
    const key = `${entry.deviceId}:${entry.proposal.id}`
    setBusyKey(key)
    try {
      await connection.hostAgent.rejectProposal(entry.deviceId, {
        scope: { kind: 'device' },
        proposalId: entry.proposal.id,
        dismissPermanently: true,
      })
      onToast(`已永久忽略：${entry.proposal.title}`)
      await refresh()
    } catch (error) {
      onToast(
        error instanceof Error ? error.message : '忽略复盘建议失败',
        undefined,
        undefined,
        'error',
      )
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div
      data-testid="session-review-view"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        overflow: 'hidden',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '12px 20px',
          borderBottom: '1px solid var(--border-subtle, rgba(127,127,127,0.16))',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          {!props.sidebarVisible ? (
            <IconButton label="展开侧栏" onClick={props.onShowSidebar}>
              <Icon name="side" />
            </IconButton>
          ) : null}
          <div>
            <div style={{ fontSize: 15, fontWeight: 600 }}>复盘与进化</div>
            <div style={{ fontSize: 12, opacity: 0.7 }}>
              静默沉淀空闲复盘、Flow 异常与 Task 归档建议，无红点打扰，按需一键采纳
            </div>
          </div>
        </div>
        <Button onClick={() => void refresh()} disabled={loading} data-testid="evolution-refresh-btn">
          <Icon name="refresh" />
          {loading ? '刷新中…' : '刷新'}
        </Button>
      </header>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          padding: '10px 20px',
          borderBottom: '1px solid var(--border-subtle, rgba(127,127,127,0.12))',
        }}
      >
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {(
            [
              { id: 'pending', label: `待处理 (${counts.pending})` },
              { id: 'dispatched', label: `已采纳 (${counts.adopted})` },
              { id: 'rejected', label: `已忽略 (${counts.rejected})` },
              { id: 'all', label: `全部 (${counts.total})` },
            ] as const
          ).map(tab => (
            <Button
              key={tab.id}
              variant={statusFilter === tab.id ? 'primary' : 'default'}
              onClick={() => setStatusFilter(tab.id)}
              data-testid={`evolution-filter-${tab.id}`}
            >
              {tab.label}
            </Button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {(
            [
              { id: 'all', label: '全部动作' },
              { id: 'append_memory', label: '写入记忆' },
              { id: 'upsert_flow', label: '创建流程' },
              { id: 'dispatch_task', label: '派发任务' },
            ] as const
          ).map(item => (
            <button
              key={item.id}
              type="button"
              className="hq-pill neutral"
              style={{
                cursor: 'pointer',
                border:
                  actionFilter === item.id
                    ? '1px solid var(--pri, #6366f1)'
                    : '1px solid transparent',
                fontWeight: actionFilter === item.id ? 600 : 400,
              }}
              onClick={() => setActionFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: '16px 20px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        {visible.length === 0 ? (
          <div
            data-testid="evolution-empty"
            style={{
              padding: '28px 20px',
              borderRadius: 10,
              border: '1px dashed var(--border-subtle, rgba(127,127,127,0.2))',
              textAlign: 'center',
              fontSize: 13,
              opacity: 0.72,
            }}
          >
            {statusFilter === 'pending'
              ? '暂无待处理复盘建议。空闲窗口与 Task 归档时会在后台静默分析高信号异常并沉淀至此，绝不以红点打扰。'
              : '当前筛选条件下没有复盘建议记录。'}
          </div>
        ) : (
          visible.map(entry => {
            const { proposal } = entry
            const key = `${entry.deviceId}:${proposal.id}`
            const action = effectiveAction(proposal)
            const st = statusLabel(proposal.status)
            const isExpanded = expandedId === key
            const isBusy = busyKey === key
            const isPending = proposal.status === 'pending'

            return (
              <div
                key={key}
                data-testid={`evolution-card-${proposal.id}`}
                data-status={proposal.status}
                data-action={action}
                style={{
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.18))',
                  borderRadius: 10,
                  padding: '12px 14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  opacity: isPending ? 1 : 0.78,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{proposal.title}</div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
                      <span className="hq-pill neutral" style={{ color: st.color }}>
                        {st.label}
                      </span>
                      <span className="hq-pill neutral">{actionLabel(action)}</span>
                      <span className="hq-pill neutral">
                        {proposal.severity} · {proposal.category}
                      </span>
                      <span className="hq-pill neutral">{entry.hostname}</span>
                      {(proposal.occurrenceCount ?? 1) > 1 ? (
                        <span className="hq-pill neutral">×{proposal.occurrenceCount}</span>
                      ) : null}
                      {proposal.scope.kind === 'project' ? (
                        <span className="hq-pill neutral">{proposal.scope.projectPath}</span>
                      ) : null}
                    </div>
                  </div>
                  <Button onClick={() => setExpandedId(isExpanded ? null : key)}>
                    {isExpanded ? '收起详情' : '详情'}
                  </Button>
                </div>

                <div style={{ fontSize: 12, opacity: 0.85 }}>{proposal.summary}</div>

                {action === 'append_memory' ? (
                  <div
                    data-testid={`evolution-memory-preview-${proposal.id}`}
                    style={{
                      fontFamily: 'var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
                      fontSize: 11,
                      lineHeight: 1.5,
                      borderRadius: 6,
                      border: '1px solid var(--border-subtle, rgba(127,127,127,0.16))',
                      background: 'rgba(34, 197, 94, 0.08)',
                      color: 'var(--ok, #4ade80)',
                      padding: '6px 10px',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {proposal.proposedPlan
                      .split('\n')
                      .filter(line => line.trim().length > 0)
                      .map(line => `+ ${line}`)
                      .join('\n')}
                  </div>
                ) : action === 'upsert_flow' && proposal.draftFlow !== undefined ? (
                  <div style={{ fontSize: 12, opacity: 0.85 }}>
                    草案 Flow：<strong>{proposal.draftFlow.name}</strong> ·{' '}
                    {proposal.draftFlow.steps.length} 个步骤
                  </div>
                ) : null}

                {proposal.evidenceRefs !== undefined && proposal.evidenceRefs.length > 0 ? (
                  <div style={{ fontSize: 11, opacity: 0.65 }}>
                    证据引用：{proposal.evidenceRefs.slice(0, 4).join(' · ')}
                  </div>
                ) : null}

                {isExpanded ? (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      paddingTop: 6,
                      borderTop: '1px dashed var(--border-subtle, rgba(127,127,127,0.14))',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.72, marginBottom: 4 }}>
                        诊断上下文
                      </div>
                      <MarkdownView text={proposal.context} />
                    </div>
                    <div>
                      <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.72, marginBottom: 4 }}>
                        建议方案
                      </div>
                      <MarkdownView text={proposal.proposedPlan} />
                    </div>
                  </div>
                ) : null}

                {isPending ? (
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 }}>
                    <Button
                      disabled={!canWrite || isBusy}
                      onClick={() => void handleDismiss(entry)}
                      data-testid={`evolution-dismiss-${proposal.id}`}
                    >
                      忽略
                    </Button>
                    <Button
                      variant="primary"
                      disabled={!canWrite || isBusy}
                      onClick={() => void handleApply(entry)}
                      data-testid={`evolution-apply-${proposal.id}`}
                    >
                      {isBusy ? '处理中…' : applyButtonLabel(action)}
                    </Button>
                  </div>
                ) : proposal.dispatchedTaskChatId ? (
                  <div style={{ fontSize: 11, opacity: 0.72 }}>
                    已派发任务：{proposal.dispatchedTaskChatId}
                  </div>
                ) : proposal.adoptedAt ? (
                  <div style={{ fontSize: 11, color: 'var(--ok, #16a34a)' }}>
                    已采纳生效（{new Date(proposal.adoptedAt).toLocaleString()}）
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
