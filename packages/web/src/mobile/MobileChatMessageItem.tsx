import type { ChatAttachment } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import {
  delegationBadgeLabel,
  delegationCategoryOf,
  formatCompactId,
  isDelegationToolItem,
  parseDelegationPayload,
} from '../components/chat/delegationTool'
import { FileAttachmentCard, type FileAttachmentCardTarget } from '../components/chat/FileAttachmentCard'
import { MarkdownView } from '../components/chat/MarkdownView'
import {
  formatSendMessageRecipient,
  isSendMessageToolName,
  parseSendMessageTool,
  sendMessageBadgeLabel,
} from '../components/chat/sendMessageTool'
import { StepsToolCard } from '../components/chat/StepsToolCard'
import { isStepsToolItem } from '../components/chat/stepsTool'
import { CHAT_UI, DELEGATION_UI, SEND_MESSAGE_UI } from '../copy'
import { Icon } from '../icons'
import { OverlayPortal, isTopOverlayLayer, usePreviewOverlayContainer } from '../layout'
import type { ChatItem } from '../state/chatStore'
import { useMobileBackHandler } from './mobileBackStack'

/** 移动端 Task 图片全屏预览 Lightbox（支持点击背景、按钮与 Esc 关闭）。 */
export function MobileChatLightbox({
  lightbox,
  onClose,
}: {
  lightbox: { url: string; path: string } | null
  onClose: () => void
}): ReactNode {
  const lightboxRef = useRef<HTMLDivElement>(null)
  const scopedOverlayContainer = usePreviewOverlayContainer()

  useMobileBackHandler(lightbox !== null, onClose)

  useEffect(() => {
    if (lightbox === null) return
    const onKey = (e: KeyboardEvent): void => {
      if (
        e.key !== 'Escape' ||
        e.isComposing ||
        e.defaultPrevented ||
        !isTopOverlayLayer(lightboxRef.current)
      ) {
        return
      }
      e.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightbox, onClose])

  if (lightbox === null) return null
  return (
    <OverlayPortal container={scopedOverlayContainer}>
      <div
        ref={lightboxRef}
        className="m-lightbox-overlay"
        role="dialog"
        aria-modal="true"
        aria-label="图片预览"
        data-testid="mobile-chat-lightbox"
        data-overlay-layer="true"
        onClick={onClose}
      >
        <div className="m-lightbox-box" onClick={e => e.stopPropagation()}>
          <div className="m-lightbox-bar">
            <span className="m-lightbox-path">{lightbox.path}</span>
            <button
              type="button"
              className="btn sm"
              data-testid="mobile-chat-lightbox-close"
              onClick={onClose}
            >
              关闭
            </button>
          </div>
          <img src={lightbox.url} alt={lightbox.path} className="m-lightbox-img" />
        </div>
      </div>
    </OverlayPortal>
  )
}

function MobileUserImage({
  attachment,
  loadImage,
  onPreview,
}: {
  attachment: ChatAttachment
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onPreview?: (url: string, path: string) => void
}): ReactNode {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const name = attachment.path.split('/').pop() ?? attachment.path

  useEffect(() => {
    if (loadImage === undefined) return
    let alive = true
    setFailed(false)
    loadImage(attachment.path, attachment.mimeType ?? 'image/png').then(
      next => {
        if (alive) setUrl(next)
      },
      () => {
        if (alive) setFailed(true)
      },
    )
    return () => {
      alive = false
    }
  }, [attachment.path, attachment.mimeType, loadImage])

  if (url === null) {
    return (
      <span
        className={`cimage${failed ? ' error' : ' uploading'}`}
        title={failed ? `${CHAT_UI.imageLoadFailed}：${attachment.path}` : attachment.path}
      >
        <Icon name="image" />
      </span>
    )
  }

  return (
    <button
      type="button"
      className="cimage clickable"
      title={`预览原图：${attachment.path}`}
      onClick={() => onPreview?.(url, attachment.path)}
    >
      <img src={url} alt={name} />
    </button>
  )
}

export const MOBILE_USER_PROMPT_COLLAPSE_CHARS = 260
export const MOBILE_USER_PROMPT_COLLAPSE_LINES = 6

/** 判断移动端用户消息是否属于长 Prompt（超过 260 字或超过 6 行时默认折叠）。 */
export function isLongUserPrompt(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length > MOBILE_USER_PROMPT_COLLAPSE_CHARS) return true
  return trimmed.split(/\r?\n/).length > MOBILE_USER_PROMPT_COLLAPSE_LINES
}

function MobileUserBubble({ text }: { text: string }): ReactNode {
  const collapsible = isLongUserPrompt(text)
  const [expanded, setExpanded] = useState(false)
  const collapsed = collapsible && !expanded

  return (
    <div
      className={`m-chat-user-bubble${collapsed ? ' is-collapsed' : ''}`}
      data-testid="mobile-user-bubble"
    >
      <div
        className={`m-chat-user-text${collapsed ? ' is-collapsed' : ''}`}
        data-testid="mobile-user-bubble-text"
      >
        {text}
      </div>
      {collapsible ? (
        <button
          type="button"
          className="m-chat-user-toggle"
          data-testid="mobile-user-bubble-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          {expanded ? '收起' : '展开全部'}
        </button>
      ) : null}
    </div>
  )
}

export interface MobileChatMessageItemProps {
  item: ChatItem
  deviceId?: string
  baseDir?: string
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onPreviewImage?: (url: string, path: string) => void
  onOpenFile?: (path: string, line?: number) => void
  onDownloadAttachment?: (target: FileAttachmentCardTarget) => Promise<void> | void
}

/**
 * 移动端 Task/Chat 单条消息渲染（支持用户图片缩略图与全屏预览、通用文件卡片安全下载、Markdown 图片与引用块一键复制、跨 Agent 委托/消息卡片与工具折叠）。
 */
export function MobileChatMessageItem({
  item,
  deviceId,
  baseDir,
  loadImage,
  onPreviewImage,
  onOpenFile,
  onDownloadAttachment,
}: MobileChatMessageItemProps): ReactNode {
  if (item.kind === 'user') {
    const imgs = (item.attachments ?? []).filter(a => a.kind === 'image')
    const files = (item.attachments ?? []).filter(a => a.kind === 'attachment')
    const hasText = item.text.trim().length > 0
    return (
      <div className="cmsg user m-chat-user" data-testid="mobile-user-msg">
        {imgs.length > 0 ? (
          <div className="cimages">
            {imgs.map((att, idx) => (
              <MobileUserImage
                key={`${att.path}-${idx}`}
                attachment={att}
                {...(loadImage !== undefined ? { loadImage } : {})}
                {...(onPreviewImage !== undefined ? { onPreview: onPreviewImage } : {})}
              />
            ))}
          </div>
        ) : null}
        {files.length > 0 ? (
          <div className="cfiles">
            {files.map((att, idx) => (
              <FileAttachmentCard
                key={`${att.path}-${idx}`}
                name={att.name ?? att.path.split('/').pop() ?? att.path}
                path={att.path}
                {...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {})}
                {...(att.mimeType !== undefined ? { mimeType: att.mimeType } : {})}
                compact
                {...(onOpenFile !== undefined ? { onOpenFile: p => onOpenFile(p) } : {})}
                {...(onDownloadAttachment !== undefined ? { onDownload: onDownloadAttachment } : {})}
              />
            ))}
          </div>
        ) : null}
        {hasText ? <MobileUserBubble text={item.text} /> : null}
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
          background: 'var(--card, #151820)',
          color: 'var(--text, #eef1f6)',
          border: '1px solid var(--line, rgba(255,255,255,0.08))',
          fontSize: 14,
          wordBreak: 'break-word',
          overflowWrap: 'anywhere',
        }}
      >
        <MarkdownView
          text={item.text}
          preferPreviewImage
          {...(baseDir !== undefined ? { baseDir } : {})}
          {...(deviceId !== undefined ? { imageCacheScope: deviceId } : {})}
          {...(loadImage !== undefined ? { loadImage } : {})}
          {...(onPreviewImage !== undefined ? { onPreviewImage } : {})}
          {...(onOpenFile !== undefined ? { onOpenFile } : {})}
        />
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
