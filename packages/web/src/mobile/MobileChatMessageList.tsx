import type { ChatCatalogFeature } from '@starhive/protocol'
import { Fragment, memo, useMemo, type ReactNode, type RefObject } from 'react'

import { isDelegationToolItem } from '../components/chat/delegationTool'
import { DiffPreviewCard } from '../components/chat/DiffPreviewCard'
import type { FileAttachmentCardTarget } from '../components/chat/FileAttachmentCard'
import { ReasoningBlock, ReasoningGroup } from '../components/chat/ReasoningBlock'
import { StepsToolCard } from '../components/chat/StepsToolCard'
import type { BlobLoader } from '../components/chat/ToolBlobOutput'
import { ToolCard } from '../components/chat/ToolCard'
import { ToolGroup } from '../components/chat/ToolGroup'
import { protocolToolKind, summarizeSubagentChildren, toolDetailLines } from '../components/chat/toolKind'
import { useReasoningDurations } from '../components/chat/useReasoningDurations'
import { useWorkBlockExpandState } from '../components/chat/useWorkBlockExpandState'
import { isEmptyAssistantItem, isGroupableTool, scanWorkBlockRun, toolKindOf, type WorkBlockRun } from '../components/chat/workBlock'
import { useMessageListWindow } from '../lib/messageListWindow'
import type { ChatItem, ChatToolItem } from '../state/chatStore'
import { MobileChatMessageItem } from './MobileChatMessageItem'

type MobileTopBlock =
  | { kind: 'run'; id: string; run: WorkBlockRun }
  | { kind: 'item'; id: string; item: ChatItem }

export interface MobileChatMessageListProps {
  items: readonly ChatItem[]
  deviceId?: string
  /** 当前会话 ID（用于切换会话时重置列表窗口）。 */
  chatId?: string
  /** 当前会话/项目工作目录（用于缩短路径与 Markdown 相对图片）。 */
  cwd?: string
  /** 当前设备 home 目录（项目外路径缩短为 `~/`）。 */
  deviceHome?: string
  v3?: boolean
  features?: ReadonlySet<ChatCatalogFeature>
  hasMore?: boolean
  loadingOlder?: boolean
  olderSentinelRef?: RefObject<HTMLDivElement>
  onTriggerLoadOlder?: () => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  loadBlob?: BlobLoader
  onPreviewImage?: (url: string, path: string) => void
  onOpenFile?: (path: string, line?: number) => void
  onDownloadAttachment?: (target: FileAttachmentCardTarget) => Promise<void> | void
  onOpenDiff?: (path: string) => void
}

/**
 * 移动端任务对话页消息流薄编排层：
 * - 复用桌面端 `scanWorkBlockRun`、`ReasoningGroup`、`ToolGroup`、`ToolCard`、`DiffPreviewCard`；
 * - 保留移动端 `user`（图片 Lightbox）、`assistant`（`.m-md`）、`notice`、`message`/`delegation` 卡片契约；
 * - 跨渲染保活单条工具升组与思考块展开态，避免流式更新闪烁与意外合拢。
 */
export const MobileChatMessageList = memo(function MobileChatMessageList({
  items,
  deviceId,
  chatId,
  cwd,
  deviceHome,
  v3 = false,
  features,
  hasMore = false,
  loadingOlder = false,
  olderSentinelRef,
  onTriggerLoadOlder,
  loadImage,
  loadBlob,
  onPreviewImage,
  onOpenFile,
  onDownloadAttachment,
  onOpenDiff,
}: MobileChatMessageListProps): ReactNode {
  const durations = useReasoningDurations(items)
  const expandState = useWorkBlockExpandState()
  const subagents = features?.has('subagents') === true
  const showToolOutput = features?.has('toolOutput') === true

  const { childrenByParent, childIds, parentHasChild } = useMemo(() => {
    const toolItems = items.filter((item): item is ChatToolItem => item.kind === 'tool')
    const toolIds = new Set(toolItems.map(item => item.toolId))
    const nextChildrenByParent = new Map<string, ChatToolItem[]>()
    const nextChildIds = new Set<string>()
    if (subagents) {
      for (const item of toolItems) {
        if (item.parentId === undefined) continue
        nextChildIds.add(item.toolId)
        if (!toolIds.has(item.parentId)) continue
        const list = nextChildrenByParent.get(item.parentId)
        if (list === undefined) nextChildrenByParent.set(item.parentId, [item])
        else list.push(item)
      }
    }
    return {
      childrenByParent: nextChildrenByParent,
      childIds: nextChildIds,
      parentHasChild: new Set(nextChildrenByParent.keys()),
    }
  }, [items, subagents])

  const topBlocks = useMemo<readonly MobileTopBlock[]>(() => {
    const blocks: MobileTopBlock[] = []
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      if (item === undefined || isEmptyAssistantItem(item)) continue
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
        blocks.push({ kind: 'run', id: item.id, run })
        index = run.end
        continue
      }
      blocks.push({ kind: 'item', id: item.id, item })
    }
    return blocks
  }, [items, v3, subagents, showToolOutput, childIds, parentHasChild])

  const sessionKey = `${deviceId ?? ''}\0${chatId ?? ''}\0${cwd ?? ''}`
  const blockKeys = useMemo(() => topBlocks.map(block => block.id), [topBlocks])
  const { windowSlice, expandMore } = useMessageListWindow({ sessionKey, blockKeys })
  const visibleBlocks =
    windowSlice.startIndex > 0 ? topBlocks.slice(windowSlice.startIndex) : topBlocks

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
              {...(loadBlob === undefined ? {} : { loadBlob })}
              {...(onOpenDiff === undefined ? {} : { onOpenDiff })}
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
    const kind = toolKindOf(item, v3)
    if (kind === 'steps') {
      return (
        <StepsToolCard
          item={item}
          compact
          {...(loadBlob === undefined ? {} : { loadBlob })}
          v3={v3}
        />
      )
    }
    if (kind === 'message' || isDelegationToolItem(item, v3)) {
      return (
        <MobileChatMessageItem
          item={item}
          {...(deviceId === undefined ? {} : { deviceId })}
          {...(cwd === undefined ? {} : { baseDir: cwd })}
          {...(loadImage === undefined ? {} : { loadImage })}
          {...(onPreviewImage === undefined ? {} : { onPreviewImage })}
          {...(onOpenFile === undefined ? {} : { onOpenFile })}
        />
      )
    }

    const children = childrenByParent.get(item.toolId) ?? []
    const nested = children.length === 0 ? undefined : renderNestedTools(children)
    const detailStepCount =
      item.detail !== undefined && 'stepCount' in item.detail ? (item.detail.stepCount ?? 0) : 0
    const childStats =
      children.length === 0 && detailStepCount === 0
        ? undefined
        : summarizeSubagentChildren(children, item.detail)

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
        defaultOpen={expandState.isToolExpanded(item.id)}
        onOpenChange={open => expandState.setToolExpanded(item.id, open)}
        v3={v3}
      />
    )
  }

  function renderStandaloneItem(item: ChatItem): ReactNode {
    switch (item.kind) {
      case 'reasoning': {
        const duration =
          (features?.has('reasoningEnd') === true ? item.durationMs : undefined) ??
          durations[item.id]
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
            {...(onOpenDiff === undefined ? {} : { onOpen: onOpenDiff })}
            {...(loadBlob === undefined ? {} : { loadBlob })}
          />
        )
      default:
        return (
          <MobileChatMessageItem
            item={item}
            {...(deviceId === undefined ? {} : { deviceId })}
            {...(cwd === undefined ? {} : { baseDir: cwd })}
            {...(loadImage === undefined ? {} : { loadImage })}
            {...(onPreviewImage === undefined ? {} : { onPreviewImage })}
            {...(onOpenFile === undefined ? {} : { onOpenFile })}
            {...(onDownloadAttachment === undefined ? {} : { onDownloadAttachment })}
          />
        )
    }
  }

  const rendered: ReactNode[] = visibleBlocks.map((block, visibleIdx) => {
    const isHistoryItem = visibleIdx < visibleBlocks.length - 2
    if (block.kind === 'run') {
      const { run } = block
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
            defaultOpen={expandState.getReasoningDefaultOpen(block.id)}
            onOpenChange={open => expandState.setReasoningOpen(block.id, open)}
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
                {...(onOpenDiff === undefined ? {} : { onOpen: onOpenDiff })}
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
            {...(loadBlob === undefined ? {} : { loadBlob })}
            {...(onOpenDiff === undefined ? {} : { onOpenDiff })}
            defaultOpen={expandState.getToolGroupDefaultOpen(block.id, run.tools)}
            initialExpandedIds={expandState.getInitialExpandedToolIds(run.tools)}
            onOpenChange={open => expandState.setToolGroupOpen(block.id, open)}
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
      const body = (
        <>
          {stacked}
          {run.standaloneTools.map(standalone => (
            <Fragment key={standalone.id}>{renderToolTree(standalone)}</Fragment>
          ))}
        </>
      )
      return isHistoryItem ? (
        <div key={block.id} className="m-cv-item">
          {body}
        </div>
      ) : (
        <Fragment key={block.id}>{body}</Fragment>
      )
    }

    const body = renderStandaloneItem(block.item)
    return isHistoryItem ? (
      <div key={block.id} className="m-cv-item">
        {body}
      </div>
    ) : (
      <Fragment key={block.id}>{body}</Fragment>
    )
  })

  return (
    <div className="m-chat-list">
      {hasMore && windowSlice.hiddenCount === 0 ? (
        <div ref={olderSentinelRef} className="m-window-expand-bar">
          <button
            type="button"
            className="m-chip"
            data-testid="mobile-chat-load-older"
            disabled={loadingOlder}
            onClick={onTriggerLoadOlder}
          >
            {loadingOlder ? '正在加载更早历史…' : '向上滚动或点击加载更早历史'}
          </button>
        </div>
      ) : null}
      {windowSlice.hiddenCount > 0 ? (
        <div className="m-window-expand-bar">
          <button
            type="button"
            className="m-chip"
            data-testid="mobile-chat-window-expand"
            onClick={expandMore}
          >
            展开更早 {windowSlice.hiddenCount} 条消息
          </button>
        </div>
      ) : null}
      {rendered}
    </div>
  )
})
