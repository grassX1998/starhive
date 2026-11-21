import { Fragment, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import type { ChatItem } from '../../state/chatStore'
import { DiffPreviewCard } from './DiffPreviewCard'
import { MarkdownView } from './MarkdownView'
import { ToolCard } from './ToolCard'

function attachmentName(path: string): string {
  return path.split('/').pop() ?? path
}

/** 消息流：用户卡片、助手 Markdown、工具卡、Diff 卡与提示条。 */
export function MessageList({
  items,
  onOpenDiff,
}: {
  items: readonly ChatItem[]
  onOpenDiff?: (path: string) => void
}): ReactNode {
  return (
    <div className="cmessages" role="log" aria-live="polite">
      {items.map(item => (
        <Fragment key={item.id}>
          {item.kind === 'user' ? (
            <div className="cmsg user">
              {item.attachments === undefined || item.attachments.length === 0 ? null : (
                <div className="cchips">
                  {item.attachments.map((attachment, index) => (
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
              <div className="cbubble">{item.text}</div>
            </div>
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
