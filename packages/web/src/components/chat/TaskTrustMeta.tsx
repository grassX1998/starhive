import type {
  ChatSummary,
  FlowTrustTier,
  TaskFindingMeta,
  TaskFindingSeverity,
} from '@starhive/protocol'
import { useMemo, type CSSProperties, type ReactNode } from 'react'

const GITHUB_ISSUE_REF_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/

export function trustTierBadgeInfo(tier: FlowTrustTier | undefined): {
  label: string
  shortLabel: string
  tone: 'ok' | 'neutral' | 'warn'
} | null {
  switch (tier) {
    case 'T0':
      return { label: 'T0 维护者', shortLabel: 'T0', tone: 'ok' }
    case 'T1':
      return { label: 'T1 贡献者', shortLabel: 'T1', tone: 'neutral' }
    case 'T2':
      return { label: 'T2 外部贡献者 · 已降级人工审批', shortLabel: 'T2 外部', tone: 'warn' }
    default:
      return null
  }
}

export function findingSeverityBadge(severity: TaskFindingSeverity): {
  label: string
  tone: 'err' | 'warn' | 'neutral'
} {
  switch (severity) {
    case 'critical':
      return { label: '紧急', tone: 'err' }
    case 'high':
      return { label: '高危', tone: 'err' }
    case 'medium':
      return { label: '中', tone: 'warn' }
    case 'low':
      return { label: '低', tone: 'neutral' }
  }
}

export function resolveTaskExternalIssueLink(
  chat: Pick<ChatSummary, 'stagingDrafts' | 'findingMeta'>,
): { ref: string; url: string } | null {
  const candidates: string[] = []
  for (const draft of chat.stagingDrafts ?? []) {
    if (draft.platform === 'github') candidates.push(draft.targetRef)
  }
  for (const ref of chat.findingMeta?.evidenceRefs ?? []) {
    candidates.push(ref.replace(/^github:/i, '').replace(/^issue:/i, ''))
  }
  for (const raw of candidates) {
    const match = GITHUB_ISSUE_REF_RE.exec(raw.trim())
    if (match) {
      const ownerRepo = match[1]!
      const num = match[2]!
      return {
        ref: `${ownerRepo}#${num}`,
        url: `https://github.com/${ownerRepo}/issues/${num}`,
      }
    }
  }
  return null
}

export function taskReviewPillStyle(tone: 'ok' | 'warn' | 'err' | 'neutral'): CSSProperties {
  const base: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    padding: '1px 7px',
    borderRadius: 999,
    fontSize: 11,
    fontWeight: 500,
    lineHeight: 1.5,
    border: '1px solid var(--line, rgba(255,255,255,0.14))',
  }
  if (tone === 'warn') {
    return {
      ...base,
      borderColor: 'color-mix(in srgb, var(--warn, #e5a93c) 55%, transparent)',
      background: 'color-mix(in srgb, var(--warn, #e5a93c) 14%, transparent)',
      color: 'var(--warn, #e5a93c)',
    }
  }
  if (tone === 'err') {
    return {
      ...base,
      borderColor: 'color-mix(in srgb, var(--err, #e5534b) 55%, transparent)',
      background: 'color-mix(in srgb, var(--err, #e5534b) 14%, transparent)',
      color: 'var(--err, #e5534b)',
    }
  }
  if (tone === 'ok') {
    return {
      ...base,
      borderColor: 'color-mix(in srgb, var(--ok, #3fb950) 50%, transparent)',
      background: 'color-mix(in srgb, var(--ok, #3fb950) 14%, transparent)',
      color: 'var(--ok, #3fb950)',
    }
  }
  return base
}

export interface TaskTrustMetaProps {
  chat: Pick<
    ChatSummary,
    'chatId' | 'trustTier' | 'taintSources' | 'stagingDrafts' | 'findingMeta'
  >
  compact?: boolean
}

/** 展示 Plan Task 的信任等级（T0/T1/T2）、外部 Issue 链接与反 Prompt 注入安全提示。 */
export function TaskTrustMeta({ chat, compact }: TaskTrustMetaProps): ReactNode {
  const tierInfo = trustTierBadgeInfo(chat.trustTier)
  const issueLink = useMemo(() => resolveTaskExternalIssueLink(chat), [chat])
  const taintSources = chat.taintSources ?? []
  const isUntrusted = chat.trustTier === 'T2' || taintSources.length > 0

  if (!tierInfo && !issueLink && !isUntrusted) {
    return null
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', minWidth: 0 }}>
        {tierInfo ? (
          <span
            data-testid={`task-trust-badge-${chat.chatId}`}
            style={taskReviewPillStyle(tierInfo.tone)}
          >
            {compact ? tierInfo.shortLabel : tierInfo.label}
          </span>
        ) : null}
        {issueLink ? (
          <a
            href={issueLink.url}
            target="_blank"
            rel="noopener noreferrer"
            data-testid={`task-issue-link-${chat.chatId}`}
            style={{
              ...taskReviewPillStyle('neutral'),
              textDecoration: 'none',
              color: 'inherit',
              maxWidth: '100%',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
            onClick={e => e.stopPropagation()}
          >
            GitHub {issueLink.ref} ↗
          </a>
        ) : null}
      </div>

      {!compact && isUntrusted ? (
        <div
          data-testid="task-anti-injection-notice"
          role="note"
          style={{
            border: '1px solid color-mix(in srgb, var(--warn, #e5a93c) 45%, transparent)',
            background: 'color-mix(in srgb, var(--warn, #e5a93c) 10%, transparent)',
            borderRadius: 8,
            padding: '7px 10px',
            fontSize: 12,
            lineHeight: 1.5,
            wordBreak: 'break-word',
          }}
        >
          <strong>反 Prompt 注入安全提示：</strong>
          该 Plan Task 包含外部不可信输入
          {taintSources.length > 0 ? `（${taintSources.join('、')}）` : ''}
          ，已由 Broker 强制锁定只读 Plan 与人工审阅。执行升维或外发草稿前请仔细核验方案内容。
        </div>
      ) : null}
    </div>
  )
}

export function TaskFindingMetaSummary({ meta }: { meta: TaskFindingMeta }): ReactNode {
  const sev = findingSeverityBadge(meta.severity)
  const affectedFiles = meta.affectedFiles ?? []
  const evidenceRefs = meta.evidenceRefs ?? []
  return (
    <div
      data-testid="task-finding-meta"
      style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
        <span style={taskReviewPillStyle(sev.tone)}>巡检发现 · {sev.label}</span>
        <span style={taskReviewPillStyle('neutral')}>{meta.category}</span>
        {meta.occurrenceCount > 1 ? (
          <span style={taskReviewPillStyle('warn')}>累计发现 ×{meta.occurrenceCount}</span>
        ) : null}
        {meta.adoptedAt !== undefined ? (
          <span style={taskReviewPillStyle('ok')}>已采纳</span>
        ) : null}
        <code style={{ fontSize: 11, opacity: 0.72 }} title="去重指纹">
          {meta.fingerprint}
        </code>
      </div>
      {affectedFiles.length > 0 ? (
        <div style={{ fontSize: 11, opacity: 0.8 }}>
          涉及文件：{affectedFiles.slice(0, 5).join('、')}
          {affectedFiles.length > 5 ? ` 等 ${affectedFiles.length} 个` : ''}
        </div>
      ) : null}
      {evidenceRefs.length > 0 ? (
        <div style={{ fontSize: 11, opacity: 0.8 }}>
          证据引用：{evidenceRefs.slice(0, 5).join('、')}
          {evidenceRefs.length > 5 ? ` 等 ${evidenceRefs.length} 条` : ''}
        </div>
      ) : null}
    </div>
  )
}

export interface TaskFindingArchiveSectionProps {
  fingerprint: string
  checked: boolean
  reason: string
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
  onReasonChange: (reason: string) => void
}

/** 归档携带 findingMeta.fingerprint 的任务时展示的永久忽略指纹勾选区。 */
export function TaskFindingArchiveSection({
  fingerprint,
  checked,
  reason,
  disabled,
  onCheckedChange,
  onReasonChange,
}: TaskFindingArchiveSectionProps): ReactNode {
  return (
    <div data-testid="archive-dismiss-finding-section" style={{ marginTop: 10 }}>
      <label className="task-arch-confirm">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          data-testid="archive-dismiss-finding-checkbox"
          onChange={event => onCheckedChange(event.target.checked)}
        />
        <span>
          不再提醒同类巡检/遥测问题（永久忽略指纹 <code>{fingerprint}</code>）
        </span>
      </label>
      {checked ? (
        <input
          type="text"
          className="input"
          style={{ width: '100%', boxSizing: 'border-box', marginTop: 6 }}
          value={reason}
          disabled={disabled}
          placeholder="可选：说明忽略或驳回原因…"
          data-testid="archive-dismiss-finding-reason"
          onChange={event => onReasonChange(event.target.value)}
        />
      ) : null}
    </div>
  )
}
