import { useState, type ReactNode } from 'react'

import { CHAT_UI, SEND_MESSAGE_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatToolItem } from '../../state/chatStore'
import { MarkdownView } from './MarkdownView'
import {
  formatSendMessageRecipient,
  parseSendMessageTool,
  sendMessageBadgeLabel,
  sendMessageDeliveryLabel,
} from './sendMessageTool'
import { ToolBlobOutput, type BlobLoader } from './ToolBlobOutput'
import { useLazyBlob } from './useLazyBlob'

const BODY_COLLAPSE_CHARS = 420
const BODY_COLLAPSE_LINES = 8

export interface SendMessageCardProps {
  item: ChatToolItem
  /** 协议提供耗时后使用；没有数据时不显示。 */
  durationMs?: number
  /** 极少数场景下可能存在的嵌套子工具。 */
  children?: ReactNode
  loadBlob?: BlobLoader
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onOpenFile?: (path: string, line?: number) => void
  v3?: boolean
  /** 若该消息工具关联了子会话（如 Codex collab/sendInput），保留只读下钻入口。 */
  onOpenChildSession?: (childRef: string, summary: string) => void
}

function messageStatusLabel(status: ChatToolItem['status'], durationMs?: number): string {
  const base =
    status === 'failed'
      ? SEND_MESSAGE_UI.statusFailed
      : status === 'cancelled'
        ? SEND_MESSAGE_UI.statusCancelled
        : status === 'succeeded'
          ? SEND_MESSAGE_UI.statusSent
          : SEND_MESSAGE_UI.statusSending
  if (durationMs === undefined) return base
  return `${base} · ${CHAT_UI.toolSeconds(Math.max(1, Math.round(durationMs / 1000)))}`
}

function statusTone(status: ChatToolItem['status']): 'ok' | 'err' | 'run' {
  if (status === 'failed') return 'err'
  if (status === 'running' || status === 'started') return 'run'
  return 'ok'
}

function isLongBody(text: string): boolean {
  if (text.length > BODY_COLLAPSE_CHARS) return true
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      lines += 1
      if (lines > BODY_COLLAPSE_LINES) return true
    }
  }
  return false
}

function progressPercent(received: number, total: number): number {
  return total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0
}

function formatPrettyInput(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return raw
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return raw
  }
}

/**
 * Agent 间发送消息工具（send_message / SendMessage / task_message / send_to_subtask 等）的独立卡片：
 * 不与读写/搜索/命令等普通工具混在 ToolGroup 中，直接清晰呈现接收者、摘要、投递策略与消息正文。
 */
export function SendMessageCard({
  item,
  durationMs,
  children,
  loadBlob,
  loadImage,
  onOpenFile,
  v3 = false,
  onOpenChildSession,
}: SendMessageCardProps): ReactNode {
  const [bodyExpanded, setBodyExpanded] = useState(false)
  const [metaOpen, setMetaOpen] = useState(item.status === 'failed')

  const hasInputRef = v3 && item.input === undefined && item.inputRef !== undefined
  const lazyInput = useLazyBlob(hasInputRef ? item.inputRef : undefined, loadBlob, false)
  const loadedInput = lazyInput.status.state === 'ready' ? lazyInput.status.text : undefined
  const rawInput = item.input ?? loadedInput
  const payload = parseSendMessageTool(item, loadedInput)

  const badge = sendMessageBadgeLabel(item.name, payload)
  const deliveryLabel = sendMessageDeliveryLabel(payload.delivery)
  const recipientDisplay =
    payload.recipient !== undefined ? formatSendMessageRecipient(payload.recipient) : undefined
  const body = payload.body
  const collapsibleBody = body !== undefined && isLongBody(body)
  const tone = statusTone(item.status)
  const isActive = item.status === 'running' || item.status === 'started'
  const hasOutputRef = v3 && item.outputRef !== undefined
  const hasMeta =
    item.output !== undefined ||
    hasOutputRef ||
    rawInput !== undefined ||
    children !== undefined

  const subjectLine =
    payload.summary ?? (body === undefined && recipientDisplay === undefined ? item.summary : undefined)
  const prettyRawInput = rawInput !== undefined ? formatPrettyInput(rawInput) : undefined

  return (
    <div
      className={`cmsg-tool tone-${tone}${metaOpen ? ' meta-open' : ''}`}
      data-tool-id={item.toolId}
      data-tool-kind="message"
    >
      <div className="cmsg-tool-head">
        <div className="cmsg-tool-head-main">
          <span className={`cmsg-tool-ico spin-${tone}`} aria-hidden="true">
            <Icon name={isActive ? 'refresh' : item.status === 'failed' ? 'x' : 'send'} />
          </span>
          <span className="cmsg-tool-badge">{badge}</span>
          {recipientDisplay !== undefined ? (
            <span className="cmsg-tool-to" title={payload.recipient}>
              <span className="cmsg-tool-to-prefix">{SEND_MESSAGE_UI.toPrefix}</span>
              <span className="cmsg-tool-to-name">{recipientDisplay}</span>
            </span>
          ) : null}
          {deliveryLabel !== undefined ? (
            <span className="cmsg-tool-chip">{deliveryLabel}</span>
          ) : null}
        </div>
        <div className="cmsg-tool-head-aside">
          <span className={`cmsg-tool-status${item.status === 'failed' ? ' err' : ''}`}>
            {messageStatusLabel(item.status, durationMs)}
          </span>
          {hasMeta ? (
            <button
              type="button"
              className="cmsg-tool-meta-btn"
              aria-expanded={metaOpen}
              onClick={() => setMetaOpen(value => !value)}
            >
              <span>{metaOpen ? SEND_MESSAGE_UI.hideMeta : SEND_MESSAGE_UI.showMeta}</span>
              <Icon name="chev" className={metaOpen ? 'chev open' : 'chev'} />
            </button>
          ) : null}
        </div>
      </div>

      {body !== undefined ? (
        <div className={`cmsg-tool-body${collapsibleBody && !bodyExpanded ? ' clamped' : ''}`}>
          {subjectLine !== undefined ? (
            <div className="cmsg-tool-subject" title={subjectLine}>
              {subjectLine}
            </div>
          ) : null}
          <div className="cmsg-tool-content">
            <MarkdownView
              text={body}
              {...(onOpenFile === undefined ? {} : { onOpenFile })}
              {...(loadImage === undefined ? {} : { loadImage })}
            />
          </div>
          {collapsibleBody ? (
            <div className="cmsg-tool-fade">
              <button
                type="button"
                className="cmsg-tool-toggle"
                onClick={() => setBodyExpanded(value => !value)}
              >
                {bodyExpanded ? SEND_MESSAGE_UI.collapseBody : SEND_MESSAGE_UI.expandBody}
              </button>
            </div>
          ) : null}
        </div>
      ) : hasInputRef ? (
        <div className="cmsg-tool-body">
          {subjectLine !== undefined ? (
            <div className="cmsg-tool-subject">{subjectLine}</div>
          ) : item.summary.trim() !== '' ? (
            <div className="cmsg-tool-fallback">{item.summary}</div>
          ) : null}
          <div className="ctool-blob">
            {lazyInput.status.state === 'loading' ? (
              <>
                <span className="spin" aria-hidden="true" />
                <span className="grow">
                  {CHAT_UI.toolOutputLoading(
                    progressPercent(lazyInput.status.received, lazyInput.status.total),
                  )}
                </span>
                <button type="button" className="btn sm" onClick={lazyInput.cancel}>
                  {CHAT_UI.toolOutputCancel}
                </button>
              </>
            ) : lazyInput.status.state === 'error' ? (
              <>
                <Icon name="alert" />
                <span className="grow">{SEND_MESSAGE_UI.loadBodyFailed}</span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={loadBlob === undefined}
                  onClick={lazyInput.start}
                >
                  {CHAT_UI.toolOutputRetry}
                </button>
              </>
            ) : (
              <>
                <Icon name="send" />
                <span className="grow">{SEND_MESSAGE_UI.loadBody}</span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={loadBlob === undefined}
                  onClick={lazyInput.start}
                >
                  {SEND_MESSAGE_UI.loadBody}
                </button>
              </>
            )}
          </div>
        </div>
      ) : subjectLine !== undefined || item.summary.trim() !== '' ? (
        <div className="cmsg-tool-body">
          <div className="cmsg-tool-fallback">{subjectLine ?? item.summary}</div>
        </div>
      ) : null}

      {v3 && item.childRef !== undefined && onOpenChildSession !== undefined ? (
        <div className={`cchild${isActive ? ' active' : ''}`}>
          <Icon name="agent" />
          <span className="grow cchild-status" title={item.summary}>
            {recipientDisplay !== undefined
              ? `${SEND_MESSAGE_UI.toPrefix} ${recipientDisplay}`
              : item.summary}
          </span>
          <button
            type="button"
            className="btn sm"
            onClick={() => onOpenChildSession(item.childRef!, item.summary)}
          >
            {CHAT_UI.childEnter}
            <Icon name="chev" />
          </button>
        </div>
      ) : null}

      {metaOpen && hasMeta ? (
        <div className="cmsg-tool-meta">
          {item.output !== undefined ? (
            <div className="ctool-sec">
              <div className="ctool-label">
                {item.status === 'failed'
                  ? SEND_MESSAGE_UI.errorLabel
                  : SEND_MESSAGE_UI.replyLabel}
              </div>
              <pre>{item.output}</pre>
            </div>
          ) : null}
          {hasOutputRef && item.outputRef !== undefined ? (
            <ToolBlobOutput
              blobRef={item.outputRef}
              autoLoad
              {...(loadBlob === undefined ? {} : { load: loadBlob })}
            />
          ) : null}
          {prettyRawInput !== undefined ? (
            <div className="ctool-sec">
              <div className="ctool-label">{SEND_MESSAGE_UI.rawParamsLabel}</div>
              <pre>{prettyRawInput}</pre>
            </div>
          ) : null}
          {children === undefined ? null : <div className="ctool-children">{children}</div>}
        </div>
      ) : null}
    </div>
  )
}
