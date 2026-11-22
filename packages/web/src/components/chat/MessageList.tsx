import type { ChatAttachment } from '@starhive/protocol'
import { Fragment, useEffect, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatItem } from '../../state/chatStore'
import { DiffPreviewCard } from './DiffPreviewCard'
import { MarkdownView } from './MarkdownView'
import { ToolCard } from './ToolCard'

function attachmentName(path: string): string {
  return path.split('/').pop() ?? path
}

/** 用户消息里的图片缩略图：按设备路径懒加载；点击在新窗口查看原图。 */
function MessageImage({
  attachment,
  loadImage,
}: {
  attachment: ChatAttachment
  loadImage?: (path: string, mimeType: string) => Promise<string>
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
    <a className="cimage" href={url} target="_blank" rel="noreferrer" title={attachment.path}>
      <img src={url} alt={name} />
    </a>
  )
}

function UserMessage({
  text,
  attachments,
  loadImage,
}: {
  text: string
  attachments: readonly ChatAttachment[]
  loadImage?: (path: string, mimeType: string) => Promise<string>
}): ReactNode {
  const images = attachments.filter(attachment => attachment.kind === 'image')
  const others = attachments.filter(attachment => attachment.kind !== 'image')
  return (
    <div className="cmsg user">
      {images.length === 0 ? null : (
        <div className="cimages">
          {images.map((attachment, index) => (
            <MessageImage key={`${attachment.path}-${index}`} attachment={attachment} loadImage={loadImage} />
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
      {text === '' ? null : <div className="cbubble">{text}</div>}
    </div>
  )
}

/** 消息流：用户卡片、助手 Markdown、工具卡、Diff 卡与提示条。 */
export function MessageList({
  items,
  onOpenDiff,
  loadImage,
}: {
  items: readonly ChatItem[]
  onOpenDiff?: (path: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
}): ReactNode {
  return (
    <div className="cmessages" role="log" aria-live="polite">
      {items.map(item => (
        <Fragment key={item.id}>
          {item.kind === 'user' ? (
            <UserMessage text={item.text} attachments={item.attachments ?? []} loadImage={loadImage} />
          ) : null}
          {item.kind === 'assistant' ? (
            <div className={`cmsg assistant${item.draft ? ' draft' : ''}`}>
              <MarkdownView text={item.text} />
            </div>
          ) : null}
          {item.kind === 'reasoning' ? (
            <details className="creason">
              <summary>{item.draft ? CHAT_UI.thinking : CHAT_UI.reasoning}</summary>
              <div className="creason-body">{item.text}</div>
            </details>
          ) : null}
          {item.kind === 'tool' ? <ToolCard item={item} /> : null}
          {item.kind === 'diff' ? <DiffPreviewCard item={item} onOpen={onOpenDiff} /> : null}
          {item.kind === 'notice' ? (
            <div className={`cnotice ${item.tone}`} role="status">
              {item.text}
            </div>
          ) : null}
        </Fragment>
      ))}
    </div>
  )
}
