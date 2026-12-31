import type {
  ChatCatalogFeature,
  ChatEngine,
  ChatMessageAction,
} from '@starhive/protocol'
import { Fragment, memo, useEffect, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type {
  ChatAnsweredItem,
  ChatItem,
  ChatToolItem,
  ChatUserItem,
} from '../../state/chatStore'
import { DelegationToolCard, type DelegationTaskTarget } from './DelegationToolCard'
import { isDelegationToolItem } from './delegationTool'
import { DiffPreviewCard } from './DiffPreviewCard'
import type { FileAttachmentCardTarget } from './FileAttachmentCard'
import { formatTokenCount } from './formatTokens'
import { MarkdownView } from './MarkdownView'
import { ReasoningBlock, ReasoningGroup } from './ReasoningBlock'
import { SendMessageCard } from './SendMessageCard'
import { StepsToolCard } from './StepsToolCard'
import type { BlobLoader } from './ToolBlobOutput'
import { ToolCard } from './ToolCard'
import { ToolGroup } from './ToolGroup'
import { protocolToolKind, summarizeSubagentChildren, toolDetailLines } from './toolKind'
import { useReasoningDurations } from './useReasoningDurations'
import { MessageTime, UserMessage } from './UserMessage'
import { useWorkBlockExpandState } from './useWorkBlockExpandState'
import { isEmptyAssistantItem, isGroupableTool, scanWorkBlockRun, toolKindOf } from './workBlock'
import { WorkspacePromotionCard } from './WorkspacePromotionCard'
import type { InlinePromotionActions } from '../hostAgent/promotionDecisionActions'

/** 自适应刷新时钟：1 分钟内消息每秒刷新，1 小时内每 30 秒，更早每 60 秒；无时间戳消息不启动定时器。 */
function useRelativeClock(items: readonly ChatItem[]): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    let minAgeMs = Infinity
    const current = Date.now()
    for (const item of items) {
      if (item.kind !== 'user' && item.kind !== 'assistant') continue
      if (item.at === undefined || item.at === '') continue
      const parsed = Date.parse(item.at)
      if (Number.isNaN(parsed)) continue
      const ageMs = Math.max(0, current - parsed)
      if (ageMs < minAgeMs) minAgeMs = ageMs
    }
    if (!Number.isFinite(minAgeMs)) return
    const delayMs = minAgeMs < 60_000 ? 1_000 : minAgeMs < 3_600_000 ? 30_000 : 60_000
    const timer = setTimeout(() => setNow(Date.now()), delayMs)
    return () => clearTimeout(timer)
  }, [items, now])

  return now
}

/**
 * 计算消息流中每个视觉块的起始索引（同一段工作过程的多轮思考与工具调用合并为 1 块，子代理嵌套项跟随父卡片）。
 * 供 ChatView 做按视觉块的尾部窗口化与向上渐进加载，避免把同一个聚合工作块拆成两半。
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
      if (item.parentId === undefined) continue
      childIds.add(item.toolId)
      if (toolIds.has(item.parentId)) parentHasChild.add(item.parentId)
    }
  }
  const starts: number[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined || isEmptyAssistantItem(item)) continue
    if (subagents && item.kind === 'tool' && childIds.has(item.toolId)) continue
    starts.push(index)
    const run = scanWorkBlockRun(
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

function formatPromotedDeliveryLabel(
  deliveryMode: Extract<ChatItem, { kind: 'workspace_promoted' }>['deliveryMode'],
  effectiveDeliveryMode?: Extract<ChatItem, { kind: 'workspace_promoted' }>['effectiveDeliveryMode'],
): string {
  if (deliveryMode === 'local-merge') return '已启用本地合并交付'
  if (deliveryMode === 'none') return '无远端 PR 交付'
  switch (effectiveDeliveryMode) {
    case 'autopilot':
      return '已启用 PR 自动托管'
    case 'prompt':
      return '已启用 PR 收尾确认'
    case 'manual':
      return '已启用手动 PR 交付'
    default:
      return '已启用 PR 交付'
  }
}

function WorkspacePromotedMilestone({
  item,
}: {
  item: Extract<ChatItem, { kind: 'workspace_promoted' }>
}): ReactNode {
  const title = item.toMode === 'copy' ? '已晋升为隔离副本工作区' : '已晋升为隔离 Worktree'
  const deliveryLabel = formatPromotedDeliveryLabel(item.deliveryMode, item.effectiveDeliveryMode)
  const cwdTail = item.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join('/') || item.cwd
  return (
    <div
      className="cworkspace-milestone"
      role="status"
      data-testid="workspace-promoted-milestone"
      data-to-mode={item.toMode}
    >
      <div className="cworkspace-milestone-card">
        <div className="cworkspace-milestone-head">
          <Icon name={item.toMode === 'copy' ? 'layers' : 'branch'} />
          <strong>{title}</strong>
          <span className="cworkspace-milestone-pill ok">{deliveryLabel}</span>
          {item.carriedUncommitted === true ? (
            <span className="cworkspace-milestone-pill warn">已迁移未提交改动</span>
          ) : null}
        </div>
        <div className="cworkspace-milestone-meta">
          {item.branch !== undefined ? (
            <span className="cworkspace-milestone-item">
              分支 <code>{item.branch}</code>
              {item.baseBranch !== undefined ? <> · 基准 <code>{item.baseBranch}</code></> : null}
            </span>
          ) : null}
          <span className="cworkspace-milestone-item" title={item.cwd}>
            工作区 <code>{cwdTail}</code>
          </span>
        </div>
      </div>
    </div>
  )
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
export const MessageList = memo(function MessageList({
  items,
  engine,
  cwd,
  deviceHome,
  imageCacheScope,
  revertedMessageId,
  initialDimmed = false,
  onOpenDiff,
  onOpenFile,
  onDownloadAttachment,
  onUserAction,
  onOpenChildSession,
  onOpenTask,
  onOpenProject,
  loadImage,
  loadBlob,
  focusTarget,
  promotionActions,
  v3 = false,
  features,
}: {
  items: readonly ChatItem[]
  engine?: ChatEngine
  /** 当前会话/项目工作目录（用于缩短工具卡中的绝对路径）。 */
  cwd?: string
  /** 当前设备 home 目录（项目外路径缩短为 `~/`）。 */
  deviceHome?: string
  /** 图片缓存隔离作用域（通常为 deviceId）。 */
  imageCacheScope?: string
  /** chat.v3 第三批：OpenCode 已暂存回退的目标消息 ID；该条及之后的消息变暗。 */
  revertedMessageId?: string
  /** 窗口化截取时，若回退目标位于未展开的更早记录中，本窗口从开头即处于变暗态。 */
  initialDimmed?: boolean
  onOpenDiff?: (path: string) => void
  onOpenFile?: (path: string, line?: number) => void
  onDownloadAttachment?: (target: FileAttachmentCardTarget) => Promise<void> | void
  onUserAction?: (item: ChatUserItem, action: ChatMessageAction) => void
  onOpenChildSession?: (childRef: string, summary: string) => void
  onOpenTask?: (target: DelegationTaskTarget) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  loadBlob?: BlobLoader
  /** 后台任务「定位」目标；命中折叠组内工具时自动展开。 */
  focusTarget?: { toolId: string; seq: number }
  promotionActions?: InlinePromotionActions
  v3?: boolean
  /** catalog.features；v3 状态事件按能力逐项显示。 */
  features?: ReadonlySet<ChatCatalogFeature>
}): ReactNode {
  const durations = useReasoningDurations(items)
  const expandState = useWorkBlockExpandState()
  const now = useRelativeClock(items)
  const subagents = features?.has('subagents') === true
  const showToolOutput = features?.has('toolOutput') === true
  const showChildHistory = features?.has('childHistory') === true
  const toolItems = items.filter((item): item is ChatToolItem => item.kind === 'tool')
  const toolIds = new Set(toolItems.map(item => item.toolId))
  const childrenByParent = new Map<string, ChatToolItem[]>()
  const childIds = new Set<string>()
  if (subagents) {
    for (const item of toolItems) {
      if (item.parentId === undefined) continue
      childIds.add(item.toolId)
      if (!toolIds.has(item.parentId)) continue
      const list = childrenByParent.get(item.parentId)
      if (list === undefined) childrenByParent.set(item.parentId, [item])
      else list.push(item)
    }
  }

  function displayTool(item: ChatToolItem): ChatToolItem {
    if (!showToolOutput || item.streamOutput === undefined) return item
    return { ...item, output: `${item.output ?? ''}${item.streamOutput}` }
  }

  function renderNestedTools(children: readonly ChatToolItem[]): ReactNode {
    const canGroup = (candidate: ChatToolItem): boolean =>
      isGroupableTool(candidate, v3, false, showToolOutput) &&
      !childrenByParent.has(candidate.toolId)
    const nodes: ReactNode[] = []
    let index = 0
    while (index < children.length) {
      const child = children[index]!
      if (canGroup(child)) {
        const group: ChatToolItem[] = [child]
        let cursor = index + 1
        while (cursor < children.length && canGroup(children[cursor]!)) {
          group.push(children[cursor]!)
          cursor += 1
        }
        if (group.length >= 2) {
          const nestedKey = `nested-${child.id}`
          nodes.push(
            <ToolGroup
              key={child.id}
              items={group}
              {...(cwd === undefined ? {} : { cwd })}
              {...(deviceHome === undefined ? {} : { deviceHome })}
              v3={v3}
              showToolOutput={showToolOutput}
              {...(focusTarget === undefined ? {} : { focusTarget })}
              {...(loadBlob === undefined ? {} : { loadBlob })}
              {...(onOpenDiff === undefined ? {} : { onOpenDiff })}
              {...(onOpenFile === undefined ? {} : { onOpenFile })}
              defaultOpen={expandState.getToolGroupDefaultOpen(nestedKey, group)}
              initialExpandedIds={expandState.getInitialExpandedToolIds(group)}
              onOpenChange={open => expandState.setToolGroupOpen(nestedKey, open)}
              onToggleItem={expandState.setToolExpanded}
            />,
          )
          index = cursor
          continue
        }
      }
      nodes.push(<Fragment key={child.id}>{renderToolTree(child)}</Fragment>)
      index += 1
    }
    return <>{nodes}</>
  }

  function renderToolTree(source: ChatToolItem): ReactNode {
    const item = displayTool(source)
    const children = childrenByParent.get(item.toolId) ?? []
    const nested = children.length === 0 ? undefined : renderNestedTools(children)
    if (toolKindOf(item, v3) === 'steps') {
      return (
        <StepsToolCard
          item={item}
          {...(loadBlob === undefined ? {} : { loadBlob })}
          v3={v3}
        />
      )
    }
    if (toolKindOf(item, v3) === 'message') {
      return (
        <SendMessageCard
          item={item}
          {...(v3 && item.durationMs !== undefined ? { durationMs: item.durationMs } : {})}
          {...(nested === undefined ? {} : { children: nested })}
          {...(loadBlob === undefined ? {} : { loadBlob })}
          {...(loadImage === undefined ? {} : { loadImage })}
          {...(onOpenFile === undefined ? {} : { onOpenFile })}
          {...(showChildHistory && onOpenChildSession !== undefined
            ? { onOpenChildSession }
            : {})}
          v3={v3}
        />
      )
    }
    const detailStepCount =
      item.detail !== undefined && 'stepCount' in item.detail ? (item.detail.stepCount ?? 0) : 0
    const childStats =
      children.length === 0 && detailStepCount === 0
        ? undefined
        : summarizeSubagentChildren(children, item.detail)
    if (isDelegationToolItem(item, v3)) {
      return (
        <DelegationToolCard
          item={item}
          {...(v3 && item.durationMs !== undefined ? { durationMs: item.durationMs } : {})}
          {...(nested === undefined ? {} : { children: nested })}
          {...(childStats === undefined ? {} : { childStats })}
          {...(loadBlob === undefined ? {} : { loadBlob })}
          {...(loadImage === undefined ? {} : { loadImage })}
          {...(onOpenFile === undefined ? {} : { onOpenFile })}
          {...(showChildHistory && onOpenChildSession !== undefined
            ? { onOpenChildSession }
            : {})}
          {...(onOpenTask === undefined ? {} : { onOpenTask })}
          {...(onOpenProject === undefined ? {} : { onOpenProject })}
          v3={v3}
        />
      )
    }
    return (
      <ToolCard
        item={item}
        {...(cwd === undefined ? {} : { cwd })}
        {...(deviceHome === undefined ? {} : { deviceHome })}
        kind={v3 ? protocolToolKind(item.toolKind) : undefined}
        {...(v3 && item.detail !== undefined
          ? { detail: toolDetailLines(item.toolKind, item.detail) }
          : {})}
        {...(v3 && item.durationMs !== undefined ? { durationMs: item.durationMs } : {})}
        {...(nested === undefined ? {} : { children: nested })}
        {...(childStats === undefined ? {} : { childStats })}
        {...(loadBlob === undefined ? {} : { loadBlob })}
        {...(showChildHistory && onOpenChildSession !== undefined
          ? { onOpenChildSession }
          : {})}
        {...(onOpenTask === undefined ? {} : { onOpenTask })}
        {...(onOpenProject === undefined ? {} : { onOpenProject })}
        defaultOpen={expandState.isToolExpanded(item.id)}
        onOpenChange={open => expandState.setToolExpanded(item.id, open)}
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
            now={now}
            loadImage={loadImage}
            {...(onOpenFile === undefined ? {} : { onOpenFile })}
            {...(onDownloadAttachment === undefined ? {} : { onDownloadAttachment })}
            {...(onUserAction === undefined ? {} : { onUserAction })}
          />
        )
      case 'assistant':
        if (!item.draft && item.text.trim() === '') return null
        return (
          <div className={`cmsg assistant${item.draft ? ' draft' : ''}`}>
            <MarkdownView
              text={item.text}
              {...(cwd === undefined ? {} : { baseDir: cwd })}
              {...(onOpenFile === undefined ? {} : { onOpenFile })}
              {...(loadImage === undefined ? {} : { loadImage })}
              {...(imageCacheScope === undefined ? {} : { imageCacheScope })}
            />
            <MessageTime at={item.at} now={now} />
          </div>
        )
      case 'reasoning': {
        const duration = (features?.has('reasoningEnd') === true ? item.durationMs : undefined) ?? durations[item.id]
        return (
          <ReasoningBlock
            text={item.text}
            {...(item.textRef === undefined ? {} : { textRef: item.textRef })}
            draft={item.draft}
            {...(duration === undefined ? {} : { durationMs: duration })}
            {...(loadBlob === undefined ? {} : { loadBlob })}
            defaultOpen={expandState.getReasoningDefaultOpen(item.id)}
            onOpenChange={open => expandState.setReasoningOpen(item.id, open)}
          />
        )
      }
      case 'tool':
        return renderToolTree(item)
      case 'diff':
        return (
          <DiffPreviewCard
            item={item}
            onOpen={onOpenDiff}
            {...(loadBlob === undefined ? {} : { loadBlob })}
          />
        )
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
      case 'workspace_promoted':
        return <WorkspacePromotedMilestone item={item} />
      case 'workspace_promotion_req':
        return (
          <WorkspacePromotionCard
            item={item}
            {...(promotionActions === undefined ? {} : { actions: promotionActions })}
          />
        )
    }
  }

  const rendered: ReactNode[] = []
  const parentHasChild = new Set(childrenByParent.keys())
  let dimmed = initialDimmed
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined || isEmptyAssistantItem(item)) continue
    if (revertedMessageId !== undefined && item.kind === 'user' && item.id === revertedMessageId) {
      dimmed = true
    }
    if (subagents && item.kind === 'tool' && childIds.has(item.toolId)) continue
    const run = scanWorkBlockRun(
      items,
      index,
      v3,
      subagents,
      showToolOutput,
      childIds,
      parentHasChild,
    )
    if (run !== null) {
      const reasoningNode =
        run.reasonings.length === 0 ? null : (
          <ReasoningGroup
            entries={run.reasonings.map(entry => {
              const duration =
                (features?.has('reasoningEnd') === true ? entry.durationMs : undefined) ??
                durations[entry.id]
              return {
                id: entry.id,
                text: entry.text,
                ...(entry.textRef === undefined ? {} : { textRef: entry.textRef }),
                draft: entry.draft,
                ...(duration === undefined ? {} : { durationMs: duration }),
              }
            })}
            {...(loadBlob === undefined ? {} : { loadBlob })}
            defaultOpen={expandState.getReasoningDefaultOpen(item.id)}
            onOpenChange={open => expandState.setReasoningOpen(item.id, open)}
          />
        )
      const singleTool = run.tools.length === 1 ? run.tools[0] : undefined
      const singleToolDiffs =
        singleTool === undefined ? [] : (run.diffsByToolId.get(singleTool.toolId) ?? [])
      const toolsNode =
        run.tools.length === 0 ? null : singleTool !== undefined ? (
          <>
            {renderToolTree(singleTool)}
            {singleToolDiffs.map(diff => (
              <DiffPreviewCard
                key={diff.id}
                item={diff}
                onOpen={onOpenDiff}
                {...(loadBlob === undefined ? {} : { loadBlob })}
              />
            ))}
          </>
        ) : (
          <ToolGroup
            items={run.tools}
            diffsByToolId={run.diffsByToolId}
            {...(cwd === undefined ? {} : { cwd })}
            {...(deviceHome === undefined ? {} : { deviceHome })}
            v3={v3}
            showToolOutput={showToolOutput}
            {...(focusTarget === undefined ? {} : { focusTarget })}
            {...(loadBlob === undefined ? {} : { loadBlob })}
            {...(onOpenDiff === undefined ? {} : { onOpenDiff })}
            {...(onOpenFile === undefined ? {} : { onOpenFile })}
            defaultOpen={expandState.getToolGroupDefaultOpen(item.id, run.tools)}
            initialExpandedIds={expandState.getInitialExpandedToolIds(run.tools)}
            onOpenChange={open => expandState.setToolGroupOpen(item.id, open)}
            onToggleItem={expandState.setToolExpanded}
          />
        )
      const stacked =
        reasoningNode !== null && toolsNode !== null ? (
          <div className="cwork">
            {reasoningNode}
            {toolsNode}
          </div>
        ) : (
          <>
            {reasoningNode}
            {toolsNode}
          </>
        )
      const workNode = (
        <Fragment key={item.id}>
          {stacked}
          {run.standaloneTools.map(standalone => (
            <Fragment key={standalone.id}>{renderToolTree(standalone)}</Fragment>
          ))}
        </Fragment>
      )
      rendered.push(
        dimmed ? (
          <div key={item.id} className="cmsg dim">
            {workNode}
          </div>
        ) : (
          workNode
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
})
