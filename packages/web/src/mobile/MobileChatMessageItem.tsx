import type { ReactNode } from 'react'

import {
  delegationBadgeLabel,
  delegationCategoryOf,
  formatCompactId,
  isDelegationToolItem,
  parseDelegationPayload,
} from '../components/chat/delegationTool'
import { MarkdownView } from '../components/chat/MarkdownView'
import {
  formatSendMessageRecipient,
  isSendMessageToolName,
  parseSendMessageTool,
  sendMessageBadgeLabel,
} from '../components/chat/sendMessageTool'
import { StepsToolCard } from '../components/chat/StepsToolCard'
import { isStepsToolItem } from '../components/chat/stepsTool'
import { DELEGATION_UI, SEND_MESSAGE_UI } from '../copy'
import type { ChatItem } from '../state/chatStore'

/**
 * 移动端 Task/Chat 单条消息渲染（支持 Markdown 引用块一键复制、跨 Agent 委托/消息卡片与工具折叠）。
 */
export function MobileChatMessageItem({ item }: { item: ChatItem }): ReactNode {
  if (item.kind === 'user') {
    return (
      <div
        style={{
          marginBottom: 10,
          marginLeft: 32,
          padding: '10px 12px',
          borderRadius: 12,
          background: 'var(--accent, #3b82f6)',
          color: '#fff',
          fontSize: 14,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {item.text}
      </div>
    )
  }

  if (item.kind === 'assistant') {
    return (
      <div
        className="m-md"
        data-testid="mobile-assistant-msg"
        style={{
          marginBottom: 10,
          padding: '10px 12px',
          borderRadius: 12,
          background: 'var(--bg-2, #151820)',
          border: '1px solid var(--line, rgba(255,255,255,0.08))',
          fontSize: 14,
          wordBreak: 'break-word',
          overflowWrap: 'anywhere',
        }}
      >
        <MarkdownView text={item.text} />
      </div>
    )
  }

  if (item.kind === 'tool') {
    if (isStepsToolItem(item)) {
      return <StepsToolCard item={item} compact />
    }
    if (item.toolKind === 'message' || isSendMessageToolName(item.name)) {
      const payload = parseSendMessageTool(item)
      const badge = sendMessageBadgeLabel(item.name, payload)
      const recipient =
        payload.recipient !== undefined ? formatSendMessageRecipient(payload.recipient) : undefined
      return (
        <div
          data-tool-kind="message"
          style={{
            marginBottom: 10,
            padding: '8px 10px',
            borderRadius: 10,
            border: '1px solid rgba(124, 58, 237, 0.35)',
            borderLeft: '3px solid var(--subrun, #7c3aed)',
            background: 'rgba(124, 58, 237, 0.08)',
            fontSize: 13,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
              marginBottom: payload.body ? 6 : 0,
              fontSize: 12,
            }}
          >
            <strong style={{ color: 'var(--subrun, #a78bfa)' }}>{badge}</strong>
            {recipient !== undefined ? (
              <span className="muted">
                {SEND_MESSAGE_UI.toPrefix} {recipient}
              </span>
            ) : null}
            <span className="muted" style={{ marginLeft: 'auto' }}>
              {item.status === 'failed'
                ? SEND_MESSAGE_UI.statusFailed
                : item.status === 'cancelled'
                  ? SEND_MESSAGE_UI.statusCancelled
                  : item.status === 'succeeded'
                    ? SEND_MESSAGE_UI.statusSent
                    : SEND_MESSAGE_UI.statusSending}
            </span>
          </div>
          {payload.body ? (
            <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{payload.body}</div>
          ) : item.summary ? (
            <div className="muted">{item.summary}</div>
          ) : null}
        </div>
      )
    }

    if (isDelegationToolItem(item, true)) {
      const category = delegationCategoryOf(item)
      const badge = delegationBadgeLabel(item.name, category)
      const payload = parseDelegationPayload(item.input, item.output, item.detail)
      const isFailed = item.status === 'failed'
      const isCancelled = item.status === 'cancelled'
      const isRunningTool = item.status === 'running' || item.status === 'started'
      const accent = isFailed
        ? 'var(--err, #ef4444)'
        : isCancelled
          ? 'var(--muted, #64748b)'
          : isRunningTool
            ? 'var(--run, #3b82f6)'
            : 'var(--automerge, #0f766e)'
      return (
        <details
          data-tool-id={item.toolId}
          data-tool-kind="delegation"
          open={isFailed}
          style={{
            marginBottom: 10,
            padding: '8px 10px',
            borderRadius: 10,
            border: `1px solid color-mix(in srgb, ${accent} 35%, transparent)`,
            borderLeft: `3px solid ${accent}`,
            background: `color-mix(in srgb, ${accent} 8%, transparent)`,
            fontSize: 13,
          }}
        >
          <summary
            style={{
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
              fontSize: 12,
            }}
          >
            <strong style={{ color: accent }}>{badge}</strong>
            <span>{payload.title ?? item.summary ?? item.name}</span>
            {payload.projectName !== undefined ? (
              <span className="muted">· {payload.projectName}</span>
            ) : null}
            {payload.targetChatId !== undefined ? (
              <span className="muted">#{formatCompactId(payload.targetChatId)}</span>
            ) : null}
            <span className="muted" style={{ marginLeft: 'auto' }}>
              {isFailed
                ? DELEGATION_UI.statusFailed
                : isCancelled
                  ? DELEGATION_UI.statusCancelled
                  : isRunningTool
                    ? DELEGATION_UI.statusRunning
                    : DELEGATION_UI.statusSucceeded}
            </span>
          </summary>
          {payload.instruction ? (
            <pre
              style={{
                margin: '6px 0 0',
                padding: '6px 8px',
                borderRadius: 6,
                background: 'var(--card, #fff)',
                border: '1px solid var(--line, rgba(148,163,184,0.25))',
                color: 'var(--text)',
                fontFamily: 'var(--mono, ui-monospace, monospace)',
                fontSize: 12,
                lineHeight: 1.5,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {payload.instruction}
            </pre>
          ) : null}
          {payload.prettyOutput ? (
            <pre
              style={{
                margin: '6px 0 0',
                padding: '6px 8px',
                borderRadius: 6,
                background: 'var(--card, #fff)',
                border: '1px solid var(--line, rgba(148,163,184,0.25))',
                color: isFailed ? 'var(--err, #b3362c)' : 'var(--text)',
                fontFamily: 'var(--mono, ui-monospace, monospace)',
                fontSize: 12,
                lineHeight: 1.5,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {payload.prettyOutput}
            </pre>
          ) : null}
        </details>
      )
    }

    return (
      <details
        style={{
          marginBottom: 8,
          padding: '8px 10px',
          borderRadius: 10,
          background: 'rgba(148,163,184,0.08)',
          fontSize: 12,
        }}
      >
        <summary style={{ cursor: 'pointer' }}>
          {item.name} · {item.status}
        </summary>
        {item.summary ? (
          <pre className="m-diff-pre" style={{ marginTop: 6 }}>
            {item.summary}
          </pre>
        ) : null}
      </details>
    )
  }

  if (item.kind === 'notice') {
    return (
      <div
        role={item.tone === 'error' ? 'alert' : 'status'}
        className={item.tone === 'error' ? 'mark-err small' : 'muted small'}
        style={{ marginBottom: 8, padding: '8px 10px', borderRadius: 8 }}
      >
        {item.text}
      </div>
    )
  }

  if (item.kind === 'reasoning') {
    return (
      <details style={{ marginBottom: 8, padding: '6px 10px', borderRadius: 8, fontSize: 12 }}>
        <summary className="muted" style={{ cursor: 'pointer' }}>
          思考过程{item.draft ? '（生成中…）' : ''}
        </summary>
        <div className="muted" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>
          {item.text}
        </div>
      </details>
    )
  }

  if (item.kind === 'diff') {
    return (
      <div className="muted small" style={{ marginBottom: 8, padding: '6px 10px', borderRadius: 8 }}>
        变更文件：{item.path}（+{item.added} / -{item.removed}）
      </div>
    )
  }

  return null
}
