import type { ChatAttachment, ChatCatalogFeature } from '@starhive/protocol'
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatItem, ChatAnsweredItem, ChatToolItem } from '../../state/chatStore'
import { DiffPreviewCard } from './DiffPreviewCard'
import { formatTokenCount } from './formatTokens'
import { MarkdownView } from './MarkdownView'
import { ReasoningBlock } from './ReasoningBlock'
import type { BlobLoader } from './ToolBlobOutput'
import { ToolCard } from './ToolCard'
import { ToolGroup } from './ToolGroup'
import { inferToolKind, protocolToolKind, toolDetailLines, type ToolCardKind } from './toolKind'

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

function toolKindOf(item: ChatToolItem, v3: boolean): ToolCardKind {
  return (v3 ? protocolToolKind(item.toolKind) : undefined) ?? inferToolKind(item.name, item.summary)
}

function isGroupableTool(
  item: ChatItem | undefined,
  v3: boolean,
  subagents: boolean,
): item is ChatToolItem {
  if (item === undefined || item.kind !== 'tool') return false
  // 带完整输出、实时输出或子调用的卡片必须单独展示，不能折叠进读/搜分组。
  if (item.outputRef !== undefined || item.streamOutput !== undefined) return false
  if (subagents && item.parentId !== undefined) return false
  const kind = toolKindOf(item, v3)
  return kind === 'read' || kind === 'search'
}

function CompactionDivider({ item }: { item: Extract<ChatItem, { kind: 'compaction' }> }): ReactNode {
  const text =
    item.phase === 'failed'
      ? CHAT_UI.compactionFailed
      : item.phase === 'started'
        ? CHAT_UI.compactionStarted
        : CHAT_UI.compactionDone(item.trigger)
  return (
    <div className={`ccompact${item.phase === 'failed' ? ' failed' : ''}`} role="status">
      {item.phase === 'started' ? (
        <span className="spin" aria-hidden="true" />
      ) : item.phase === 'failed' ? (
        <Icon name="warn" />
      ) : (
        <Icon name="layers" />
      )}
      <span>{text}</span>
      {item.preTokens === undefined ? null : (
        <span className="ccompact-pre">{formatTokenCount(item.preTokens)} tokens</span>
      )}
    </div>
  )
}

/** chat.v3：问题处理后的记录；可展开查看题目与有界答案摘要。 */
function AnsweredRecord({ item }: { item: ChatAnsweredItem }): ReactNode {
  const [open, setOpen] = useState(false)
  const title =
    item.status === 'answered'
      ? CHAT_UI.answeredTitle(item.questions.length)
      : item.status === 'cancelled'
        ? CHAT_UI.questionCancelled
        : CHAT_UI.questionExpired
  return (
    <div className="crecord">
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <Icon name="check" className="ok" />
        <span className="grow">{title}</span>
        {item.summary === undefined ? null : <Icon name="chev" className={`chev${open ? ' open' : ''}`} />}
      </button>
      {open ? (
        <dl>
          {item.questions.map((question, index) => (
            <Fragment key={`${question.question}-${index}`}>
              <dt>{question.header ?? CHAT_UI.questionFallbackTitle(index + 1)}</dt>
              <dd>{question.question}</dd>
            </Fragment>
          ))}
          {item.summary === undefined ? null : (
            <>
              <dt>{CHAT_UI.answeredSummary}</dt>
              <dd>{item.summary}</dd>
            </>
          )}
        </dl>
      ) : null}
    </div>
  )
}

/** 消息流：用户卡片、助手 Markdown、思考、按类型的工具卡、子代理树、压缩线与提示条。 */
export function MessageList({
  items,
  onOpenDiff,
  loadImage,
  loadBlob,
  v3 = false,
  features,
}: {
  items: readonly ChatItem[]
  onOpenDiff?: (path: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  loadBlob?: BlobLoader
  v3?: boolean
  /** catalog.features；v3 状态事件按能力逐项显示。 */
  features?: ReadonlySet<ChatCatalogFeature>
}): ReactNode {
  const durations = useReasoningDurations(items)
  const subagents = features?.has('subagents') === true
  const showToolOutput = features?.has('toolOutput') === true
  const toolItems = items.filter((item): item is ChatToolItem => item.kind === 'tool')
  const toolIds = new Set(toolItems.map(item => item.toolId))
  const childrenByParent = new Map<string, ChatToolItem[]>()
  const childIds = new Set<string>()
  if (subagents) {
    for (const item of toolItems) {
      if (item.parentId === undefined || !toolIds.has(item.parentId)) continue
      childIds.add(item.toolId)
      const list = childrenByParent.get(item.parentId)
      if (list === undefined) childrenByParent.set(item.parentId, [item])
      else list.push(item)
    }
  }

  function displayTool(item: ChatToolItem): ChatToolItem {
    if (!showToolOutput || item.streamOutput === undefined) return item
    return { ...item, output: `${item.output ?? ''}${item.streamOutput}` }
  }

  function renderToolTree(source: ChatToolItem): ReactNode {
    const item = displayTool(source)
    const children = childrenByParent.get(item.toolId) ?? []
    const nested =
      children.length === 0 ? undefined : (
        <>
          {children.map(child => (
            <Fragment key={child.id}>{renderToolTree(child)}</Fragment>
          ))}
        </>
      )
    return (
      <ToolCard
        item={item}
        kind={v3 ? protocolToolKind(item.toolKind) : undefined}
        {...(v3 && item.detail !== undefined
          ? { detail: toolDetailLines(item.toolKind, item.detail) }
          : {})}
        {...(v3 && item.durationMs !== undefined ? { durationMs: item.durationMs } : {})}
        {...(nested === undefined ? {} : { children: nested })}
        {...(loadBlob === undefined ? {} : { loadBlob })}
        v3={v3}
      />
    )
  }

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
        const duration = (features?.has('reasoningEnd') === true ? item.durationMs : undefined) ?? durations[item.id]
        return (
          <ReasoningBlock
            text={item.text}
            draft={item.draft}
            {...(duration === undefined ? {} : { durationMs: duration })}
          />
        )
      }
      case 'tool':
        return renderToolTree(item)
      case 'diff':
        return <DiffPreviewCard item={item} onOpen={onOpenDiff} />
      case 'notice':
        return (
          <div className={`cnotice ${item.tone}`} role="status">
            {item.text}
          </div>
        )
      case 'compaction':
        return features?.has('compaction') === true ? <CompactionDivider item={item} /> : null
      case 'answered':
        return <AnsweredRecord item={item} />
    }
  }

  const rendered: ReactNode[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    if (subagents && item.kind === 'tool' && childIds.has(item.toolId)) continue
    if (isGroupableTool(item, v3, subagents) && (childrenByParent.get(item.toolId)?.length ?? 0) === 0) {
      const run: ChatToolItem[] = [item]
      let end = index
      for (let next = index + 1; next < items.length; next += 1) {
        const candidate = items[next]
        if (!isGroupableTool(candidate, v3, subagents)) break
        if (subagents && childIds.has(candidate.toolId)) continue
        if ((childrenByParent.get(candidate.toolId)?.length ?? 0) > 0) break
        run.push(candidate)
        end = next
      }
      if (run.length > 1) {
        rendered.push(<ToolGroup key={`group-${item.id}`} items={run} v3={v3} />)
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
