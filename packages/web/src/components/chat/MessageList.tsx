import type { ChatAttachment } from '@starhive/protocol'
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatItem, ChatToolItem } from '../../state/chatStore'
import { DiffPreviewCard } from './DiffPreviewCard'
import { MarkdownView } from './MarkdownView'
import { ReasoningBlock } from './ReasoningBlock'
import { ToolCard } from './ToolCard'
import { ToolGroup } from './ToolGroup'
import { inferToolKind } from './toolKind'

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

type ReasoningTiming = { start: number; last: number; trusted: boolean; length: number; ended: boolean }

/**
 * 协议还没有 reasoning_end：用首次看到（或首个增量）到最后一个增量/结束的时间估算。
 * 从历史里一次性载入的思考块没有可观测的增量，不显示秒数。
 */
function useReasoningDurations(items: readonly ChatItem[]): Record<string, number> {
  const timings = useRef(new Map<string, ReasoningTiming>())
  const [durations, setDurations] = useState<Record<string, number>>({})

  useEffect(() => {
    const now = Date.now()
    const tracked = timings.current
    const seen = new Set<string>()
    for (const item of items) {
      if (item.kind !== 'reasoning') continue
      seen.add(item.id)
      const timing = tracked.get(item.id)
      if (timing === undefined) {
        tracked.set(item.id, {
          start: now,
          last: now,
          trusted: item.draft,
          length: item.text.length,
          ended: !item.draft,
        })
        continue
      }
      if (item.text.length !== timing.length) {
        timing.length = item.text.length
        timing.last = now
        timing.trusted = true
      }
      if (!item.draft && !timing.ended) {
        timing.ended = true
        timing.last = now
      }
    }
    for (const id of tracked.keys()) {
      if (!seen.has(id)) tracked.delete(id)
    }
    setDurations(previous => {
      const next: Record<string, number> = {}
      let changed = false
      for (const [id, timing] of tracked) {
        if (timing.trusted) next[id] = Math.max(0, timing.last - timing.start)
        if (previous[id] !== next[id]) changed = true
      }
      if (Object.keys(previous).length !== Object.keys(next).length) changed = true
      return changed ? next : previous
    })
  }, [items])

  return durations
}

function isGroupableTool(item: ChatItem | undefined): item is ChatToolItem {
  if (item === undefined || item.kind !== 'tool') return false
  const kind = inferToolKind(item.name, item.summary)
  return kind === 'read' || kind === 'search'
}

/** 消息流：用户卡片、助手 Markdown、思考、按类型的工具卡、Diff 卡与提示条。 */
export function MessageList({
  items,
  onOpenDiff,
  loadImage,
}: {
  items: readonly ChatItem[]
  onOpenDiff?: (path: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
}): ReactNode {
  const durations = useReasoningDurations(items)

  function renderItem(item: ChatItem): ReactNode {
    switch (item.kind) {
      case 'user':
        return <UserMessage text={item.text} attachments={item.attachments ?? []} loadImage={loadImage} />
      case 'assistant':
        return (
          <div className={`cmsg assistant${item.draft ? ' draft' : ''}`}>
            <MarkdownView text={item.text} />
          </div>
        )
      case 'reasoning': {
        const duration = durations[item.id]
        return (
          <ReasoningBlock
            text={item.text}
            draft={item.draft}
            {...(duration === undefined ? {} : { durationMs: duration })}
          />
        )
      }
      case 'tool':
        return <ToolCard item={item} />
      case 'diff':
        return <DiffPreviewCard item={item} onOpen={onOpenDiff} />
      case 'notice':
        return (
          <div className={`cnotice ${item.tone}`} role="status">
            {item.text}
          </div>
        )
    }
  }

  const rendered: ReactNode[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    if (isGroupableTool(item)) {
      const run: ChatToolItem[] = [item]
      let end = index
      for (let next = index + 1; next < items.length; next += 1) {
        const candidate = items[next]
        if (!isGroupableTool(candidate)) break
        run.push(candidate)
        end = next
      }
      if (run.length > 1) {
        rendered.push(<ToolGroup key={`group-${item.id}`} items={run} />)
        index = end
        continue
      }
    }
    rendered.push(<Fragment key={item.id}>{renderItem(item)}</Fragment>)
  }

  return (
    <div className="cmessages" role="log" aria-live="polite">
      {rendered}
    </div>
  )
}
