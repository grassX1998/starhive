import type { ChatAttachment, ChatCatalogFeature, ChatEngine, ChatMessageAction } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI, formatDateTime, formatMessageRelativeTime } from '../../copy'
import { Icon } from '../../icons'
import { FloatingMenu, OverlayPortal, type FloatingRectAnchor } from '../../layout'
import { copyTextToClipboard } from '../../lib/clipboard'
import type { ChatUserItem } from '../../state/chatStore'
import { Button, IconButton } from '../../ui'
import { FileAttachmentCard, type FileAttachmentCardTarget } from './FileAttachmentCard'

function attachmentName(path: string): string {
  return path.split('/').pop() ?? path
}

/** 用户消息里的图片缩略图：按设备路径懒加载；优先交给右侧展示区预览，无展示区时走受控 Lightbox（绝不使用 `<a href={blobUrl} target="_blank">` 防 XSS）。 */
function MessageImage({
  attachment,
  loadImage,
  onOpenFile,
  onPreviewLightbox,
}: {
  attachment: ChatAttachment
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onOpenFile?: (path: string, line?: number) => void
  onPreviewLightbox: (url: string, path: string) => void
}): ReactNode {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const name = attachmentName(attachment.path)

  useEffect(() => {
    if (loadImage === undefined) return
    let cancelled = false
    setFailed(false)
    loadImage(attachment.path, attachment.mimeType ?? 'image/png').then(
      next => {
        if (!cancelled) setUrl(next)
      },
      () => {
        if (!cancelled) setFailed(true)
      },
    )
    return () => {
      cancelled = true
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
      title={attachment.path}
      onClick={() => {
        if (onOpenFile !== undefined) onOpenFile(attachment.path)
        else onPreviewLightbox(url, attachment.path)
      }}
    >
      <img src={url} alt={name} />
    </button>
  )
}

function filterAllowedUserActions(
  actions: readonly ChatMessageAction[] | undefined,
  features: ReadonlySet<ChatCatalogFeature> | undefined,
  v3: boolean,
): ChatMessageAction[] {
  if (!v3 || actions === undefined || features === undefined) return []
  return actions.filter(action => {
    switch (action) {
      case 'fork':
        return features.has('fork')
      case 'rewindFiles':
        return features.has('rewindFiles')
      case 'forkAndRewind':
        return features.has('fork') && features.has('rewindFiles')
      case 'revert':
        return features.has('revert')
    }
  })
}

/** 消息上次更新的相对时间标签；悬停展示精确本地日期时间。 */
export function MessageTime({ at, now }: { at?: string; now: number }): ReactNode {
  const label = formatMessageRelativeTime(at, now)
  if (label === null || at === undefined) return null
  return (
    <time className="cmsg-time" dateTime={at} title={CHAT_UI.msgUpdatedAt(formatDateTime(at))}>
      {label}
    </time>
  )
}

export interface UserMessageProps {
  item: ChatUserItem
  engine?: ChatEngine
  v3: boolean
  features?: ReadonlySet<ChatCatalogFeature>
  now?: number
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onOpenFile?: (path: string, line?: number) => void
  onDownloadAttachment?: (target: FileAttachmentCardTarget) => Promise<void> | void
  onUserAction?: (item: ChatUserItem, action: ChatMessageAction) => void
}

export function UserMessage({
  item,
  engine,
  v3,
  features,
  now,
  loadImage,
  onOpenFile,
  onDownloadAttachment,
  onUserAction,
}: UserMessageProps): ReactNode {
  const [menuAnchor, setMenuAnchor] = useState<FloatingRectAnchor | null>(null)
  const [confirmAction, setConfirmAction] = useState<'rewindFiles' | 'forkAndRewind' | null>(null)
  const [lightbox, setLightbox] = useState<{ url: string; path: string } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuOpen = menuAnchor !== null

  const attachments = item.attachments ?? []
  const images = attachments.filter(attachment => attachment.kind === 'image')
  const uploadedFiles = attachments.filter(attachment => attachment.kind === 'attachment')
  const others = attachments.filter(
    attachment => attachment.kind !== 'image' && attachment.kind !== 'attachment',
  )
  const allowedActions = filterAllowedUserActions(item.actions, features, v3)
  const hasBashWarn =
    allowedActions.includes('rewindFiles') || allowedActions.includes('forkAndRewind')

  const closeMenu = (): void => {
    setMenuAnchor(null)
    setConfirmAction(null)
  }

  const copyText = (): void => {
    void copyTextToClipboard(item.text)
    closeMenu()
  }

  const triggerAction = (action: ChatMessageAction): void => {
    if (action === 'rewindFiles' || action === 'forkAndRewind') {
      setConfirmAction(action)
      return
    }
    closeMenu()
    onUserAction?.(item, action)
  }

  return (
    <div className="cmsg user">
      <div className={`cacts${menuOpen ? ' open' : ''}`}>
        <IconButton
          ref={triggerRef}
          label={CHAT_UI.msgActions}
          active={menuOpen}
          aria-expanded={menuOpen}
          onClick={event => {
            if (menuOpen) {
              closeMenu()
              return
            }
            const rect = event.currentTarget.getBoundingClientRect()
            setConfirmAction(null)
            setMenuAnchor({
              left: rect.left,
              top: rect.top,
              right: rect.right,
              bottom: rect.bottom,
            })
          }}
        >
          <Icon name="more" />
        </IconButton>
        <FloatingMenu
          open={menuOpen}
          anchor={menuAnchor}
          anchorEl={triggerRef.current}
          placement="bottom-start"
          width={268}
          estimatedHeight={200}
          label={CHAT_UI.msgActions}
          className="cmenu-msg"
          onClose={closeMenu}
        >
          {confirmAction !== null ? (
            <>
              <div className="foot" style={{ color: 'var(--text)', fontSize: 12 }}>
                {confirmAction === 'forkAndRewind'
                  ? CHAT_UI.msgConfirmForkRewind
                  : CHAT_UI.msgConfirmRewind}
              </div>
              <div className="ccard-acts" style={{ padding: '4px 6px 6px' }}>
                <span className="grow" />
                <Button size="sm" onClick={() => setConfirmAction(null)}>
                  {CHAT_UI.msgConfirmCancel}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    const act = confirmAction
                    closeMenu()
                    onUserAction?.(item, act)
                  }}
                >
                  {CHAT_UI.msgConfirmYes}
                </Button>
              </div>
            </>
          ) : (
            <>
              <button type="button" role="menuitem" className="mi" onClick={copyText}>
                <b>{CHAT_UI.msgCopy}</b>
              </button>
              {allowedActions.length > 0 && onUserAction !== undefined ? (
                <>
                  <div className="msep" />
                  {allowedActions.includes('fork') ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="mi"
                      onClick={() => triggerAction('fork')}
                    >
                      <b>{CHAT_UI.msgFork}</b>
                      <span>
                        {engine === 'opencode' ? CHAT_UI.msgForkOcDesc : CHAT_UI.msgForkDesc}
                      </span>
                    </button>
                  ) : null}
                  {allowedActions.includes('rewindFiles') ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="mi"
                      onClick={() => triggerAction('rewindFiles')}
                    >
                      <b>{CHAT_UI.msgRewindFiles}</b>
                      <span>{CHAT_UI.msgRewindFilesDesc}</span>
                    </button>
                  ) : null}
                  {allowedActions.includes('forkAndRewind') ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="mi"
                      onClick={() => triggerAction('forkAndRewind')}
                    >
                      <b>{CHAT_UI.msgForkAndRewind}</b>
                      <span>{CHAT_UI.msgForkAndRewindDesc}</span>
                    </button>
                  ) : null}
                  {allowedActions.includes('revert') ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="mi"
                      onClick={() => triggerAction('revert')}
                    >
                      <b>{CHAT_UI.msgRevert}</b>
                      <span>{CHAT_UI.msgRevertDesc}</span>
                    </button>
                  ) : null}
                  {hasBashWarn ? <div className="foot">{CHAT_UI.msgBashWarn}</div> : null}
                </>
              ) : null}
            </>
          )}
        </FloatingMenu>
      </div>
      {images.length === 0 ? null : (
        <div className="cimages">
          {images.map((attachment, index) => (
            <MessageImage
              key={`${attachment.path}-${index}`}
              attachment={attachment}
              loadImage={loadImage}
              {...(onOpenFile === undefined ? {} : { onOpenFile })}
              onPreviewLightbox={(url, path) => setLightbox({ url, path })}
            />
          ))}
        </div>
      )}
      {uploadedFiles.length === 0 ? null : (
        <div className="cfiles">
          {uploadedFiles.map((attachment, index) => (
            <FileAttachmentCard
              key={`${attachment.path}-${index}`}
              name={attachment.name ?? attachmentName(attachment.path)}
              path={attachment.path}
              {...(attachment.sizeBytes !== undefined ? { sizeBytes: attachment.sizeBytes } : {})}
              {...(attachment.mimeType !== undefined ? { mimeType: attachment.mimeType } : {})}
              {...(onOpenFile !== undefined ? { onOpenFile: p => onOpenFile(p) } : {})}
              {...(onDownloadAttachment !== undefined ? { onDownload: onDownloadAttachment } : {})}
            />
          ))}
        </div>
      )}
      {others.length === 0 ? null : (
        <div className="cchips">
          {others.map((attachment, index) => (
            <span className="cchip" key={`${attachment.path}-${index}`} title={attachment.path}>
              {attachment.kind === 'selection' && attachment.startLine !== undefined
                ? CHAT_UI.selectionAttachment(
                    attachmentName(attachment.path),
                    attachment.startLine,
                    attachment.endLine ?? attachment.startLine,
                  )
                : attachmentName(attachment.path)}
            </span>
          ))}
        </div>
      )}
      {lightbox !== null ? (
        <OverlayPortal>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="图片预览"
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 90,
              background: 'rgba(0,0,0,0.68)',
              display: 'grid',
              placeItems: 'center',
              padding: 24,
            }}
            onClick={() => setLightbox(null)}
          >
            <div
              style={{
                maxWidth: 'min(90vw, 960px)',
                maxHeight: '88vh',
                background: 'var(--card)',
                borderRadius: 10,
                padding: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
              onClick={event => event.stopPropagation()}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {lightbox.path}
                </span>
                <Button size="sm" onClick={() => setLightbox(null)}>
                  关闭
                </Button>
              </div>
              <img
                src={lightbox.url}
                alt={attachmentName(lightbox.path)}
                style={{ maxWidth: '100%', maxHeight: '76vh', objectFit: 'contain' }}
              />
            </div>
          </div>
        </OverlayPortal>
      ) : null}
      {item.text === '' ? null : item.text.startsWith('[Starhive 自动托管') ? (
        <div className="cbubble autopilot">
          <div className="cmsg-autopilot-tag">
            <Icon name="refresh" />
            <span>{item.text.split('\n', 1)[0]?.replace(/^\[|\]$/g, '') ?? 'Starhive 自动托管'}</span>
          </div>
          <div className="cmsg-autopilot-body">
            {item.text.slice(item.text.indexOf('\n') + 1).trim()}
          </div>
        </div>
      ) : (
        <div className="cbubble">{item.text}</div>
      )}
      <MessageTime at={item.at} now={now ?? Date.now()} />
    </div>
  )
}
