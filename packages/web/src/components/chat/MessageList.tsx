import type {
  ChatAttachment,
  ChatCatalogFeature,
  ChatEngine,
  ChatMessageAction,
} from '@starhive/protocol'
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type {
  ChatAnsweredItem,
  ChatDiffItem,
  ChatItem,
  ChatToolItem,
  ChatUserItem,
} from '../../state/chatStore'
import { isExplicitBackgroundTool } from './BackgroundTasksBar'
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

function UserMessage({
  item,
  engine,
  v3,
  features,
  loadImage,
  onUserAction,
}: {
  item: ChatUserItem
  engine?: ChatEngine
  v3: boolean
  features?: ReadonlySet<ChatCatalogFeature>
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onUserAction?: (item: ChatUserItem, action: ChatMessageAction) => void
}): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmAction, setConfirmAction] = useState<'rewindFiles' | 'forkAndRewind' | null>(null)
  const menuWrapRef = useRef<HTMLDivElement>(null)
  const attachments = item.attachments ?? []
  const images = attachments.filter(attachment => attachment.kind === 'image')
  const others = attachments.filter(attachment => attachment.kind !== 'image')
  const allowedActions = filterAllowedUserActions(item.actions, features, v3)
  const hasBashWarn =
    allowedActions.includes('rewindFiles') || allowedActions.includes('forkAndRewind')

  useEffect(() => {
    if (!menuOpen) return
    const close = (event: MouseEvent): void => {
      if (menuWrapRef.current?.contains(event.target as Node) === true) return
      setMenuOpen(false)
      setConfirmAction(null)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setMenuOpen(false)
        setConfirmAction(null)
      }
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', escape)
    }
  }, [menuOpen])

  const copyText = (): void => {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(item.text).catch(() => undefined)
    }
    setMenuOpen(false)
    setConfirmAction(null)
  }

  const triggerAction = (action: ChatMessageAction): void => {
    if (action === 'rewindFiles' || action === 'forkAndRewind') {
      setConfirmAction(action)
      return
    }
    setMenuOpen(false)
    setConfirmAction(null)
    onUserAction?.(item, action)
  }

  return (
    <div className="cmsg user">
      <div className={`cacts${menuOpen ? ' open' : ''}`} ref={menuWrapRef}>
        <button
          type="button"
          className="ib"
          title={CHAT_UI.msgActions}
          aria-label={CHAT_UI.msgActions}
          aria-expanded={menuOpen}
          onClick={() => {
            setMenuOpen(open => !open)
            setConfirmAction(null)
          }}
        >
          <Icon name="more" />
        </button>
        {menuOpen ? (
          <div className="menu cmenu-msg" role="menu">
            {confirmAction !== null ? (
              <>
                <div className="foot" style={{ color: 'var(--text)', fontSize: 12 }}>
                  {confirmAction === 'forkAndRewind'
                    ? CHAT_UI.msgConfirmForkRewind
                    : CHAT_UI.msgConfirmRewind}
                </div>
                <div className="ccard-acts" style={{ padding: '4px 6px 6px' }}>
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => setConfirmAction(null)}
                  >
                    {CHAT_UI.msgConfirmCancel}
                  </button>
                  <button
                    type="button"
                    className="btn sm pri"
                    onClick={() => {
                      const act = confirmAction
                      setConfirmAction(null)
                      setMenuOpen(false)
                      onUserAction?.(item, act)
                    }}
                  >
                    {CHAT_UI.msgConfirmYes}
                  </button>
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
          </div>
        ) : null}
      </div>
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
      {item.text === '' ? null : <div className="cbubble">{item.text}</div>}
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
  showToolOutput: boolean,
): item is ChatToolItem {
  if (item === undefined || item.kind !== 'tool') return false
  // 正在运行中的命令/后台任务或带子会话下钻的卡片单独展示；其余连续命令/读/搜/写改归入分组卡。
  if (item.childRef !== undefined) return false
  if (isExplicitBackgroundTool(item)) return false
  const running = item.status === 'running' || item.status === 'started'
  if (running && showToolOutput && item.streamOutput !== undefined && item.streamOutput !== '') {
    return false
  }
  if (subagents && item.parentId !== undefined) return false
  const kind = toolKindOf(item, v3)
  if (running && kind === 'shell') return false
  return kind === 'read' || kind === 'search' || kind === 'shell' || kind === 'write'
}

/**
 * 扫描从 `start` 开始的一段连续可聚合工具（包含紧跟在写入/修改工具后的配对 file_diff）。
 * 只有包含 ≥2 条可聚合工具时才形成分组；单条写文件 + diff 保持原样单独展示。
 */
function scanToolGroupRun(
  items: readonly ChatItem[],
  start: number,
  v3: boolean,
  subagents: boolean,
  showToolOutput: boolean,
  childIds: ReadonlySet<string>,
  parentHasChild: ReadonlySet<string>,
): {
  tools: ChatToolItem[]
  diffsByToolId: Map<string, ChatDiffItem[]>
  end: number
} | null {
  const first = items[start]
  if (!isGroupableTool(first, v3, subagents, showToolOutput)) return null
  if (parentHasChild.has(first.toolId)) return null
  const tools: ChatToolItem[] = [first]
  const diffsByToolId = new Map<string, ChatDiffItem[]>()
  let lastWriteToolId: string | null = toolKindOf(first, v3) === 'write' ? first.toolId : null
  let end = start
  let pendingDiffEnd = start
  for (let next = start + 1; next < items.length; next += 1) {
    const candidate = items[next]
    if (candidate === undefined) break
    if (subagents && candidate.kind === 'tool' && childIds.has(candidate.toolId)) continue
    if (candidate.kind === 'diff' && lastWriteToolId !== null) {
      const list = diffsByToolId.get(lastWriteToolId)
      if (list === undefined) diffsByToolId.set(lastWriteToolId, [candidate])
      else list.push(candidate)
      pendingDiffEnd = next
      continue
    }
    if (!isGroupableTool(candidate, v3, subagents, showToolOutput)) break
    if (parentHasChild.has(candidate.toolId)) break
    tools.push(candidate)
    lastWriteToolId = toolKindOf(candidate, v3) === 'write' ? candidate.toolId : null
    end = next
    pendingDiffEnd = next
  }
  if (tools.length < 2) return null
  // 把紧跟在最后一条写/改工具之后的配对 diff 也收进同一个分组末尾。
  end = Math.max(end, pendingDiffEnd)
  return { tools, diffsByToolId, end }
}

/**
 * 计算消息流中每个视觉块的起始索引（连续可聚合工具调用合并为 1 块，子代理嵌套项跟随父卡片）。
 * 供 ChatView 做按视觉块的尾部窗口化与向上渐进加载，避免把同一个工具分组拆成两半。
 */
export function computeVisualBlockStarts(
  items: readonly ChatItem[],
  v3: boolean,
  subagents: boolean,
  showToolOutput: boolean,
): number[] {
  const toolItems = items.filter((item): item is ChatToolItem => item.kind === 'tool')
  const toolIds = new Set(toolItems.map(item => item.toolId))
  const parentHasChild = new Set<string>()
  const childIds = new Set<string>()
  if (subagents) {
    for (const item of toolItems) {
      if (item.parentId === undefined || !toolIds.has(item.parentId)) continue
      childIds.add(item.toolId)
      parentHasChild.add(item.parentId)
    }
  }
  const starts: number[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    if (subagents && item.kind === 'tool' && childIds.has(item.toolId)) continue
    starts.push(index)
    const run = scanToolGroupRun(
      items,
      index,
      v3,
      subagents,
      showToolOutput,
      childIds,
      parentHasChild,
    )
    if (run !== null) {
      index = run.end
    }
  }
  return starts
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
  engine,
  revertedMessageId,
  initialDimmed = false,
  onOpenDiff,
  onUserAction,
  onOpenChildSession,
  loadImage,
  loadBlob,
  v3 = false,
  features,
}: {
  items: readonly ChatItem[]
  engine?: ChatEngine
  /** chat.v3 第三批：OpenCode 已暂存回退的目标消息 ID；该条及之后的消息变暗。 */
  revertedMessageId?: string
  /** 窗口化截取时，若回退目标位于未展开的更早记录中，本窗口从开头即处于变暗态。 */
  initialDimmed?: boolean
  onOpenDiff?: (path: string) => void
  onUserAction?: (item: ChatUserItem, action: ChatMessageAction) => void
  onOpenChildSession?: (childRef: string, summary: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  loadBlob?: BlobLoader
  v3?: boolean
  /** catalog.features；v3 状态事件按能力逐项显示。 */
  features?: ReadonlySet<ChatCatalogFeature>
}): ReactNode {
  const durations = useReasoningDurations(items)
  const subagents = features?.has('subagents') === true
  const showToolOutput = features?.has('toolOutput') === true
  const showChildHistory = features?.has('childHistory') === true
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
        {...(showChildHistory && onOpenChildSession !== undefined
          ? { onOpenChildSession }
          : {})}
        v3={v3}
      />
    )
  }

  function renderItem(item: ChatItem): ReactNode {
    switch (item.kind) {
      case 'user':
        return (
          <UserMessage
            item={item}
            {...(engine === undefined ? {} : { engine })}
            v3={v3}
            {...(features === undefined ? {} : { features })}
            loadImage={loadImage}
            {...(onUserAction === undefined ? {} : { onUserAction })}
          />
        )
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
            {item.code !== undefined ? CHAT_UI[item.code] : item.text}
          </div>
        )
      case 'compaction':
        return features?.has('compaction') === true ? <CompactionDivider item={item} /> : null
      case 'answered':
        return <AnsweredRecord item={item} />
    }
  }

  const rendered: ReactNode[] = []
  const parentHasChild = new Set(childrenByParent.keys())
  let dimmed = initialDimmed
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    if (revertedMessageId !== undefined && item.kind === 'user' && item.id === revertedMessageId) {
      dimmed = true
    }
    if (subagents && item.kind === 'tool' && childIds.has(item.toolId)) continue
    const run = scanToolGroupRun(
      items,
      index,
      v3,
      subagents,
      showToolOutput,
      childIds,
      parentHasChild,
    )
    if (run !== null) {
      const groupNode = (
        <ToolGroup
          key={`group-${item.id}`}
          items={run.tools}
          diffsByToolId={run.diffsByToolId}
          v3={v3}
          showToolOutput={showToolOutput}
          {...(loadBlob === undefined ? {} : { loadBlob })}
          {...(onOpenDiff === undefined ? {} : { onOpenDiff })}
        />
      )
      rendered.push(
        dimmed ? (
          <div key={`dim-group-${item.id}`} className="cmsg dim">
            {groupNode}
          </div>
        ) : (
          groupNode
        ),
      )
      index = run.end
      continue
    }
    const node = renderItem(item)
    rendered.push(
      dimmed ? (
        <div key={item.id} className="cmsg dim">
          {node}
        </div>
      ) : (
        <Fragment key={item.id}>{node}</Fragment>
      ),
    )
  }

  return (
    <div className="cmessages" role="log" aria-live="polite">
      {rendered}
    </div>
  )
}
