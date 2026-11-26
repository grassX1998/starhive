import type { ChatAttachment, ChatCatalogFeature, ChatEngine, ChatMessageAction } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI, formatDateTime, formatMessageRelativeTime } from '../../copy'
import { Icon } from '../../icons'
import { FloatingMenu, type FloatingRectAnchor } from '../../layout'
import type { ChatUserItem } from '../../state/chatStore'
import { Button, IconButton } from '../../ui'

function attachmentName(path: string): string {
  return path.split('/').pop() ?? path
}

/** 用户消息里的图片缩略图：按设备路径懒加载；优先交给右侧展示区预览，无展示区时退回新窗口查看。 */
function MessageImage({
  attachment,
  loadImage,
  onOpenFile,
}: {
  attachment: ChatAttachment
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onOpenFile?: (path: string, line?: number) => void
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
  if (onOpenFile !== undefined) {
    return (
      <button
        type="button"
        className="cimage clickable"
        title={attachment.path}
        onClick={() => onOpenFile(attachment.path)}
      >
        <img src={url} alt={name} />
      </button>
    )
  }
  return (
    <a className="cimage" href={url} target="_blank" rel="noreferrer" title={attachment.path}>
      <img src={url} alt={name} />
    </a>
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
  onUserAction,
}: UserMessageProps): ReactNode {
  const [menuAnchor, setMenuAnchor] = useState<FloatingRectAnchor | null>(null)
  const [confirmAction, setConfirmAction] = useState<'rewindFiles' | 'forkAndRewind' | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuOpen = menuAnchor !== null

  const attachments = item.attachments ?? []
  const images = attachments.filter(attachment => attachment.kind === 'image')
  const others = attachments.filter(attachment => attachment.kind !== 'image')
  const allowedActions = filterAllowedUserActions(item.actions, features, v3)
  const hasBashWarn =
    allowedActions.includes('rewindFiles') || allowedActions.includes('forkAndRewind')

  const closeMenu = (): void => {
    setMenuAnchor(null)
    setConfirmAction(null)
  }

  const copyText = (): void => {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(item.text).catch(() => undefined)
    }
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
