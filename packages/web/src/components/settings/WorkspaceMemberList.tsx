import type { WorkspaceStatusResponse } from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { relativeTime } from '../../copy'
import { Button, StatusDot } from '../../ui'

type WorkspaceMember = WorkspaceStatusResponse['members'][number]
type MemberKindFilter = 'all' | 'node' | 'client'

export const COMPACT_MEMBER_COLLAPSE_THRESHOLD = 5
export const COMPACT_MEMBER_FILTER_THRESHOLD = 8

export interface WorkspaceMemberListProps {
  status: WorkspaceStatusResponse
  compact: boolean
  canManage: boolean
  isRoot: boolean
  busyKey: string | null
  now: number
  onRevoke: (deviceId: string, label: string) => void
}

function memberRoleTag(role: 'root' | 'member'): string {
  return role === 'root' ? '集群根（Root）' : '入域成员（Member）'
}

function memberKindTag(deviceKind?: 'node' | 'client'): string {
  return deviceKind === 'client' ? '桌面/移动客户端' : '计算节点'
}

function compactKindTag(deviceKind?: 'node' | 'client'): string {
  return deviceKind === 'client' ? '客户端' : '节点'
}

export function WorkspaceMemberList(props: WorkspaceMemberListProps): ReactNode {
  const { status, compact, canManage, isRoot, busyKey, now, onRevoke } = props
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null)
  const [revokedExpanded, setRevokedExpanded] = useState(false)
  const [kindFilter, setKindFilter] = useState<MemberKindFilter>('all')
  const [expandedDetailIds, setExpandedDetailIds] = useState<Record<string, boolean>>({})

  const activeMembers = useMemo(
    () => status.members.filter(m => !m.revoked),
    [status.members],
  )
  const revokedMembers = useMemo(
    () => status.members.filter(m => m.revoked),
    [status.members],
  )

  const nodeCount = useMemo(
    () => activeMembers.filter(m => m.deviceKind !== 'client').length,
    [activeMembers],
  )
  const clientCount = activeMembers.length - nodeCount

  const filteredActiveMembers = useMemo(() => {
    const base =
      kindFilter === 'all'
        ? activeMembers
        : kindFilter === 'client'
          ? activeMembers.filter(m => m.deviceKind === 'client')
          : activeMembers.filter(m => m.deviceKind !== 'client')
    return [...base].sort((a, b) => {
      if (a.deviceId === status.deviceId) return -1
      if (b.deviceId === status.deviceId) return 1
      if (a.role === 'root' && b.role !== 'root') return -1
      if (b.role === 'root' && a.role !== 'root') return 1
      return 0
    })
  }, [activeMembers, kindFilter, status.deviceId])

  const toggleDetail = (deviceId: string): void => {
    setExpandedDetailIds(prev => ({ ...prev, [deviceId]: !prev[deviceId] }))
  }

  // 默认模式（桌面端等）：保持 100% 原有展示与行为
  if (!compact) {
    return (
      <>
        <div style={{ display: 'flex', alignItems: 'center', marginTop: 18 }}>
          <b style={{ flex: 1 }}>
            工作区成员（活跃 {activeMembers.length} / 已吊销 {status.revokedCount}）
          </b>
        </div>
        <div className="grp">
          {status.members.map(member => {
            const isSelf = member.deviceId === status.deviceId
            const isPrivilegedTarget = member.role === 'root'
            const canRevoke =
              !member.revoked && !isSelf && (isPrivilegedTarget ? isRoot : canManage)
            return (
              <div className="gi" key={member.deviceId}>
                <StatusDot tone={member.revoked ? 'off' : 'ok'} />
                <div className="l">
                  {member.label}
                  {isSelf ? '（本机）' : ''} · {memberRoleTag(member.role)} ·{' '}
                  <span
                    data-testid={`member-kind-${member.deviceId}`}
                    style={{
                      fontSize: 11,
                      padding: '1px 6px',
                      borderRadius: 999,
                      border: '1px solid var(--border, rgba(128,128,128,0.3))',
                    }}
                  >
                    {memberKindTag(member.deviceKind)}
                  </span>
                  {member.revoked ? ' · 已吊销' : ''}
                  <small>
                    {member.deviceId} · 审批者 {member.approvedBy} ·{' '}
                    {relativeTime(member.approvedAt, now)}入域
                  </small>
                </div>
                {!member.revoked && !isSelf ? (
                  <Button
                    size="sm"
                    loading={busyKey === `revoke:${member.deviceId}`}
                    disabled={!canRevoke || busyKey !== null}
                    title={
                      !canRevoke
                        ? isPrivilegedTarget
                          ? '仅集群根（Root）可吊销 Root 节点'
                          : '当前无法吊销此成员'
                        : '吊销设备凭据并自动轮换受影响密钥'
                    }
                    onClick={() => onRevoke(member.deviceId, member.label)}
                  >
                    吊销
                  </Button>
                ) : null}
              </div>
            )
          })}
        </div>
      </>
    )
  }

  // compact 模式（移动端设置页）：>5 默认折叠摘要，展开紧凑行 + 已吊销二级折叠 + >8 类型筛选
  const isExpanded = userExpanded ?? status.members.length <= COMPACT_MEMBER_COLLAPSE_THRESHOLD
  const showFilter = status.members.length > COMPACT_MEMBER_FILTER_THRESHOLD

  const renderCompactRow = (member: WorkspaceMember): ReactNode => {
    const isSelf = member.deviceId === status.deviceId
    const isPrivilegedTarget = member.role === 'root'
    const canRevoke = !member.revoked && !isSelf && (isPrivilegedTarget ? isRoot : canManage)
    const detailOpen = expandedDetailIds[member.deviceId] === true
    return (
      <div
        key={member.deviceId}
        className={`m-member-row${member.revoked ? ' revoked' : ''}`}
        data-testid={`workspace-member-row-${member.deviceId}`}
      >
        <div
          role="button"
          tabIndex={0}
          className="m-member-row-main"
          aria-expanded={detailOpen}
          onClick={() => toggleDetail(member.deviceId)}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              toggleDetail(member.deviceId)
            }
          }}
        >
          <StatusDot tone={member.revoked ? 'off' : 'ok'} />
          <div className="m-member-row-info">
            <span className="m-member-row-name">
              {member.label}
              {isSelf ? '（本机）' : ''}
            </span>
            <span className="m-member-row-tags">
              <span className="m-member-pill" data-testid={`member-kind-${member.deviceId}`}>
                {compactKindTag(member.deviceKind)}
              </span>
              {member.role === 'root' ? <span className="m-member-pill root">Root</span> : null}
              {member.revoked ? <span className="m-member-pill">已吊销</span> : null}
            </span>
          </div>
          {!member.revoked && !isSelf ? (
            <div
              className="m-member-row-action"
              onClick={e => e.stopPropagation()}
              onKeyDown={e => e.stopPropagation()}
            >
              <Button
                size="sm"
                style={{ minHeight: 36 }}
                loading={busyKey === `revoke:${member.deviceId}`}
                disabled={!canRevoke || busyKey !== null}
                title={
                  !canRevoke
                    ? isPrivilegedTarget
                      ? '仅集群根（Root）可吊销 Root 节点'
                      : '当前无法吊销此成员'
                    : '吊销设备凭据并自动轮换受影响密钥'
                }
                onClick={() => onRevoke(member.deviceId, member.label)}
              >
                吊销
              </Button>
            </div>
          ) : null}
        </div>
        {detailOpen ? (
          <div
            className="m-member-row-detail"
            data-testid={`workspace-member-detail-${member.deviceId}`}
          >
            {member.deviceId} · {memberRoleTag(member.role)} · 审批者 {member.approvedBy} ·{' '}
            {relativeTime(member.approvedAt, now)}入域
          </div>
        ) : null}
      </div>
    )
  }

  const revokedLabelCount = Math.max(revokedMembers.length, status.revokedCount)

  return (
    <div style={{ marginTop: 14 }} data-testid="workspace-members-compact">
      <button
        type="button"
        className="m-collapse-bar"
        aria-expanded={isExpanded}
        data-testid="workspace-members-toggle"
        onClick={() => setUserExpanded(!isExpanded)}
      >
        <span className="m-collapse-bar-text">
          <span className="m-collapse-bar-chevron" aria-hidden="true">
            {isExpanded ? '▾' : '▸'}
          </span>
          <span>
            工作区成员 · 活跃 {activeMembers.length}（节点 {nodeCount} · 客户端 {clientCount}）
            {revokedLabelCount > 0 ? ` · 已吊销 ${revokedLabelCount}` : ''}
          </span>
        </span>
        <span className="m-collapse-bar-hint">{isExpanded ? '收起' : '展开'}</span>
      </button>

      {isExpanded ? (
        <div className="m-member-list" data-testid="workspace-members-expanded">
          {showFilter ? (
            <div
              className="m-filter-pills"
              role="tablist"
              aria-label="筛选成员类型"
              data-testid="workspace-members-filter"
            >
              {(
                [
                  ['all', `全部 (${activeMembers.length})`],
                  ['node', `计算节点 (${nodeCount})`],
                  ['client', `客户端 (${clientCount})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={kindFilter === key}
                  className={`m-filter-pill${kindFilter === key ? ' active' : ''}`}
                  data-testid={`workspace-members-filter-${key}`}
                  onClick={() => setKindFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}

          {filteredActiveMembers.length === 0 ? (
            <div className="muted small" style={{ padding: '10px 12px' }}>
              当前筛选下暂无活跃成员
            </div>
          ) : (
            <div className="m-member-group">{filteredActiveMembers.map(renderCompactRow)}</div>
          )}

          {revokedMembers.length > 0 ? (
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                className="m-collapse-bar m-collapse-bar-sub"
                aria-expanded={revokedExpanded}
                data-testid="workspace-revoked-toggle"
                onClick={() => setRevokedExpanded(prev => !prev)}
              >
                <span className="m-collapse-bar-text">
                  <span className="m-collapse-bar-chevron" aria-hidden="true">
                    {revokedExpanded ? '▾' : '▸'}
                  </span>
                  <span>已吊销成员 ({revokedMembers.length})</span>
                </span>
                <span className="m-collapse-bar-hint">{revokedExpanded ? '收起' : '展开'}</span>
              </button>
              {revokedExpanded ? (
                <div className="m-member-group" style={{ marginTop: 6 }}>
                  {revokedMembers.map(renderCompactRow)}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
