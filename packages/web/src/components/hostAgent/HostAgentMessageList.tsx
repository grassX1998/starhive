import type {
  ChatAttachment, HostAgentStopKind, HostAgentTaskDigest, HostAgentTaskRef,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'

import { basename, CHAT_UI } from '../../copy'
import { useVisibleRelativeClock } from '../../hooks/useVisibleInterval'
import { Icon } from '../../icons'
import { OverlayPortal, isTopOverlayLayer, usePreviewOverlayContainer } from '../../layout'
import { copyTextToClipboard } from '../../lib/clipboard'
import { useMessageListWindow } from '../../lib/messageListWindow'
import { FileAttachmentCard, type FileAttachmentCardTarget } from '../chat/FileAttachmentCard'
import { MarkdownView } from '../chat/MarkdownView'
import { ReasoningBlock } from '../chat/ReasoningBlock'
import { MessageTime } from '../chat/UserMessage'
import { ActivityStrip, type SystemEventEntry } from './ActivityStrip'
import { HostAgentConfirmationActions, type HostAgentConfirmationActionsBundle } from './HostAgentConfirmationActions'
import { HostAgentRetryNotice } from './HostAgentRetryNotice'
import { formatUsageBadge, HostAgentStopBanner } from './HostAgentStopBanner'
import { extractArchivedTaskIds, HostAgentDelegationCards, partitionHostTools, type HostAgentTriggerContext } from './HostAgentToolCalls'
import styles from './HostAgentView.module.css'
import { fromLiveTools, fromRecordedTools, HostToolWorkBlock } from './HostToolWorkBlock'
import type { ActiveToolStatus, HostAgentRetryStatus } from './useHostAgentSession'

type GroupedTranscriptBlock =
  | { kind: 'entry'; entry: Exclude<HostAgentTranscriptEntry, SystemEventEntry> }
  | { kind: 'activities'; key: number; events: SystemEventEntry[] }

function groupTranscriptEntries(entries: readonly HostAgentTranscriptEntry[]): GroupedTranscriptBlock[] {
  const blocks: GroupedTranscriptBlock[] = []
  for (const entry of entries) {
    if (entry.kind === 'system_event') {
      const prev = blocks[blocks.length - 1]
      if (prev !== undefined && prev.kind === 'activities') prev.events.push(entry)
      else blocks.push({ kind: 'activities', key: entry.seq, events: [entry] })
    } else {
      blocks.push({ kind: 'entry', entry })
    }
  }
  return blocks
}

function HostUserImage({ attachment, loadImage, onPreview }: {
  attachment: ChatAttachment
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onPreview: (url: string, path: string) => void
}): ReactNode {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const name = attachment.path.split('/').pop() ?? attachment.path

  useEffect(() => {
    if (!loadImage) return
    let alive = true
    setFailed(false)
    loadImage(attachment.path, attachment.mimeType ?? 'image/png').then(
      next => { if (alive) setUrl(next) },
      () => { if (alive) setFailed(true) },
    )
    return () => { alive = false }
  }, [attachment.path, attachment.mimeType, loadImage])

  if (url === null) {
    return (
      <span className={`cimage${failed ? ' error' : ' uploading'}`} title={failed ? `${CHAT_UI.imageLoadFailed}：${attachment.path}` : attachment.path}>
        <Icon name="image" />
      </span>
    )
  }

  return (
    <button type="button" className="cimage clickable" title={`预览原图：${attachment.path}`} onClick={() => onPreview(url, attachment.path)}>
      <img src={url} alt={name} />
    </button>
  )
}

const PROJECT_QUICK_PROMPTS = [
  '帮我看一下当前项目的状态',
  '梳理待拍板决策与自动化提案',
  '汇报所有活跃任务的最新进度',
] as const

const DEVICE_QUICK_PROMPTS = [
  '汇总当前设备全部托管项目态势',
  '检查哪些项目有阻塞待拍板或待审提案',
  '总结当前所有活跃任务的进展',
] as const

export interface HostAgentMessageListProps {
  title: string
  scopeKind: 'device' | 'project'
  baseDir?: string
  online: boolean
  hostname?: string
  deviceId: string
  unsupported: boolean
  loading: boolean
  errorMsg: string | null
  hasMore: boolean
  loadingOlder: boolean
  entries: readonly HostAgentTranscriptEntry[]
  isRunning: boolean; ready?: boolean; queueSupported?: boolean; queuedIds?: ReadonlySet<string>
  streamingText: string
  streamingReasoning: string
  retryStatus?: HostAgentRetryStatus | null
  liveTools: readonly ActiveToolStatus[]
  olderSentinelRef: RefObject<HTMLDivElement>
  onTriggerLoadOlder: () => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onQuickPrompt?: (text: string) => void
  onRetryLast?: () => void
  onRetryFailedTurn?: () => void
  retryingFailedTurn?: boolean
  retryFailedTurnError?: string | null
  onDismissError?: () => void
  onOpenUpdates?: () => void
  onOpenFile?: (path: string, line?: number) => void
  onDownloadAttachment?: (target: FileAttachmentCardTarget) => Promise<void> | void
  onPreviewImage?: (url: string, path: string) => void
  onOpenTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onStopTask?: (chatId: string, targetDeviceId?: string) => Promise<void> | void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
  /** 当前仍活跃的任务 chatId 集合（状态板已加载时传入，用于过滤已归档任务的快捷回复 chip）。 */
  activeTaskIds?: ReadonlySet<string>
  /** 当前状态板中的活跃任务列表（传入后为「派发任务」独立卡片同步子任务真实运行态）。 */
  activeTasks?: readonly HostAgentTaskDigest[]
  triggerContext?: HostAgentTriggerContext
  /** 稳定会话键（如 `bot:${botId}` / `viewKey`），替代含 `title` 的拼接串以避免改名/重名串用窗口状态。 */
  sessionKey?: string
  /** 切回历史阅读锚点时需确保覆盖的消息 seq，用于自动扩窗。 */
  restoreAnchorSeq?: number | null
  highlightedSeq?: number | null
  onReplyToEntry?: (entry: HostAgentTranscriptEntry, taskRef?: HostAgentTaskRef) => void
  onJumpToSeq?: (seq: number) => void
  onContinueTurn?: (stopKind: HostAgentStopKind, entrySeq?: number) => void
  confirmationActions?: HostAgentConfirmationActionsBundle
}

export function HostAgentMessageList(props: HostAgentMessageListProps): ReactNode {
  const groupedBlocks = useMemo(() => groupTranscriptEntries(props.entries), [props.entries])
  const activeTasksById = useMemo(
    () => (props.activeTasks === undefined ? undefined : new Map(props.activeTasks.map(t => [t.chatId, t]))),
    [props.activeTasks],
  )
  const sessionKey = props.sessionKey ?? `${props.deviceId}\0${props.scopeKind}\0${props.baseDir ?? ''}\0${props.title}`
  const blockKeys = useMemo(
    () => groupedBlocks.map(b => (b.kind === 'activities' ? `act-${b.key}` : `entry-${b.entry.seq}`)),
    [groupedBlocks],
  )
  const requiredBlockIndex = useMemo(() => {
    const targetSeq = props.highlightedSeq ?? props.restoreAnchorSeq
    if (targetSeq === undefined || targetSeq === null) return undefined
    const idx = groupedBlocks.findIndex(block =>
      block.kind === 'entry'
        ? block.entry.seq === targetSeq
        : block.events.some(ev => ev.seq === targetSeq),
    )
    return idx >= 0 ? idx : undefined
  }, [groupedBlocks, props.highlightedSeq, props.restoreAnchorSeq])
  const { windowSlice, expandMore } = useMessageListWindow({
    sessionKey,
    blockKeys,
    requiredIndex: requiredBlockIndex,
  })
  const visibleBlocks =
    windowSlice.startIndex > 0 ? groupedBlocks.slice(windowSlice.startIndex) : groupedBlocks
  const latestEntryAt = props.entries[props.entries.length - 1]?.at
  const now = useVisibleRelativeClock(latestEntryAt)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<{ url: string; path: string } | null>(null)
  const scopedOverlayContainer = usePreviewOverlayContainer()
  const lightboxRef = useRef<HTMLDivElement>(null)
  const liveNormalizedTools = useMemo(() => fromLiveTools(props.liveTools), [props.liveTools])
  const { delegationTools: liveDelegationTools, regularTools: liveRegularTools } = useMemo(
    () => partitionHostTools(liveNormalizedTools),
    [liveNormalizedTools],
  )

  useEffect(() => {
    if (lightbox === null) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented || !isTopOverlayLayer(lightboxRef.current)) return
      e.preventDefault(); setLightbox(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightbox])

  const handleCopy = (key: string, text: string): void => {
    void copyTextToClipboard(text)
    setCopiedKey(key)
    window.setTimeout(() => {
      setCopiedKey(cur => (cur === key ? null : cur))
    }, 1400)
  }

  const handlePreviewImage = (url: string, path: string): void => {
    if (props.onPreviewImage !== undefined) { props.onPreviewImage(url, path); return }
    if (props.onOpenFile !== undefined) { props.onOpenFile(path); return }
    setLightbox({ url, path })
  }

  const openTaskById = props.onOpenTask !== undefined && props.baseDir !== undefined ? (cid: string) => props.onOpenTask?.(cid, props.baseDir!) : undefined
  const openDelegationTask = props.onOpenTask !== undefined
    ? (target: { chatId: string; projectPath?: string; nodeId?: string }) => {
        const proj = target.projectPath ?? props.baseDir ?? ''
        if (target.nodeId !== undefined) props.onOpenTask?.(target.chatId, proj, target.nodeId)
        else props.onOpenTask?.(target.chatId, proj)
      }
    : undefined
  const stopDelegationTask = props.onStopTask !== undefined
    ? (target: { chatId: string; nodeId?: string }) => props.onStopTask?.(target.chatId, target.nodeId)
    : undefined

  if (!props.online) {
    return (
      <div className={styles.empty}>
        <div className={styles.emptyTitle}>设备离线</div>
        <div className={styles.emptyHint}>
          {props.hostname ?? props.deviceId} 当前离线，恢复连接后即可与 Host Agent 对话。
        </div>
      </div>
    )
  }

  if (props.unsupported) {
    return (
      <div className={styles.empty}>
        <div className={styles.emptyTitle}>需要升级设备版本</div>
        <div className={styles.emptyHint}>
          当前设备的 broker 尚未支持 Host Agent（hostAgent.v1），升级后即可直接对话编排任务。
        </div>
        {props.onOpenUpdates ? (
          <div className={styles.emptyActions}>
            <button type="button" className={styles.btn} onClick={props.onOpenUpdates}>
              查看版本与更新
            </button>
          </div>
        ) : null}
      </div>
    )
  }

  const lastEntrySeq = props.entries[props.entries.length - 1]?.seq
  const quickPrompts = props.scopeKind === 'device' ? DEVICE_QUICK_PROMPTS : PROJECT_QUICK_PROMPTS
  const hasLiveBoard = props.activeTasks !== undefined
  const hasRunningLiveTool = liveNormalizedTools.some(t => t.status === 'running')
  const reasoningDraft = props.streamingText.length === 0 && liveNormalizedTools.length === 0
  const hasActiveInlineSpinner = (props.streamingReasoning.length > 0 && reasoningDraft) || hasRunningLiveTool
  const hasStreaming = props.isRunning || props.streamingText.length > 0 || props.streamingReasoning.length > 0 || liveNormalizedTools.length > 0

  return (
    <div className="cmessages" role="log" aria-live="polite">
      {props.hasMore && windowSlice.hiddenCount === 0 ? (
        <div ref={props.olderSentinelRef} className={styles.historyBar}>
          <button
            type="button"
            className={styles.historyBtn}
            disabled={props.loadingOlder}
            onClick={props.onTriggerLoadOlder}
          >
            {props.loadingOlder ? '正在加载更早历史…' : '向上滚动或点击加载更早历史'}
          </button>
        </div>
      ) : null}

      {props.errorMsg ? (
        <div className={styles.msgError} role="alert">
          <div className={styles.msgErrorBody}>{props.errorMsg}</div>
          <div className={styles.msgErrorActions}>
            {props.onRetryLast !== undefined ? <button type="button" className="btn sm" onClick={props.onRetryLast}>重试上一条</button> : null}
            {props.onDismissError !== undefined ? <button type="button" className="btn sm ghost" onClick={props.onDismissError}>关闭</button> : null}
          </div>
        </div>
      ) : null}

      {props.loading && props.entries.length === 0 ? (
        <div className={styles.empty}>
          <span className="spin" aria-hidden="true" />
          <div className={styles.emptyHint}>正在连接 Host Agent…</div>
        </div>
      ) : null}

      {!props.loading && props.entries.length === 0 && !hasStreaming ? (
        <div className={styles.empty}>
          <Icon name="agent" />
          <div className={styles.emptyTitle}>{props.title}</div>
          <div className={styles.emptyHint}>
            {props.scopeKind === 'device'
              ? '当前设备的 Host Agent，可直接统筹跨项目任务、查看进度或委派指令。'
              : '当前项目的 Host Agent，可直接派发隔离任务、汇总阻塞决策与定时任务提案。'}
          </div>
          {props.onQuickPrompt !== undefined ? (
            <div className={styles.quickPrompts}>
              {quickPrompts.map(prompt => (
                <button
                  key={prompt}
                  type="button"
                  className={styles.quickChip}
                  onClick={() => props.onQuickPrompt?.(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {windowSlice.hiddenCount > 0 ? (
        <div className={styles.historyBar}>
          <button
            type="button"
            className={styles.historyBtn}
            data-testid="host-agent-window-expand"
            onClick={expandMore}
          >
            显示更早 {windowSlice.hiddenCount} 条消息
          </button>
        </div>
      ) : null}

      {visibleBlocks.map((block, visibleIdx) => {
        const cvClass = visibleIdx < visibleBlocks.length - 10 ? ' m-cv-item' : ''
        if (block.kind === 'activities') {
          return (
            <ActivityStrip
              key={`act-${block.key}`}
              events={block.events}
              {...(openTaskById !== undefined ? { onOpenTask: openTaskById } : {})}
            />
          )
        }
        const entry = block.entry
        const isHighlighted = props.highlightedSeq === entry.seq
        if (entry.kind === 'user') {
          const imgs = (entry.attachments ?? []).filter(a => a.kind === 'image')
          const files = (entry.attachments ?? []).filter(a => a.kind === 'attachment')
          const copyId = `u-${entry.seq}`
          return (
            <div
              key={entry.seq}
              data-entry-seq={entry.seq}
              className={`cmsg user${cvClass}${isHighlighted ? ` ${styles.entryHighlighted}` : ''}`}
            >
              {entry.replyTo !== undefined ? (() => {
                const { replyToSeq, taskRef, quotedExcerpt } = entry.replyTo
                const quoteInner = (
                  <>
                    <span className={styles.quoteHead}>
                      <span>{replyToSeq !== undefined ? `↩ 回复 #${replyToSeq}` : '↩ 引用任务'}</span>
                      {taskRef !== undefined ? (
                        <span className={styles.quoteTaskPill}>
                          {taskRef.deviceHostname !== undefined || taskRef.deviceId !== undefined ? `[${taskRef.deviceHostname ?? taskRef.deviceId}] ` : ''}
                          {basename(taskRef.projectPath)} · {taskRef.title}
                        </span>
                      ) : null}
                    </span>
                    <span className={styles.quoteExcerpt}>{quotedExcerpt}</span>
                  </>
                )
                return replyToSeq !== undefined ? (
                  <button type="button" className={styles.quoteBlock} data-testid={`host-quote-ref-${entry.seq}`} title={`点击定位原消息 #${replyToSeq}`} onClick={() => props.onJumpToSeq?.(replyToSeq)}>{quoteInner}</button>
                ) : (
                  <div className={styles.quoteBlock} data-testid={`host-quote-ref-${entry.seq}`}>{quoteInner}</div>
                )
              })() : null}
              {imgs.length > 0 ? <div className="cimages">{imgs.map((att, idx) => <HostUserImage key={`${att.path}-${idx}`} attachment={att} {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})} onPreview={handlePreviewImage} />)}</div> : null}
              {files.length > 0 ? <div className="cfiles">{files.map((att, idx) => <FileAttachmentCard key={`${att.path}-${idx}`} name={att.name ?? basename(att.path)} path={att.path} {...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {})} {...(att.mimeType !== undefined ? { mimeType: att.mimeType } : {})} {...(props.onOpenFile !== undefined ? { onOpenFile: p => props.onOpenFile?.(p) } : {})} {...(props.onDownloadAttachment !== undefined ? { onDownload: props.onDownloadAttachment } : {})} />)}</div> : null}
              {entry.text.trim().length > 0 ? (
                <div className="cbubble">{entry.text}</div>
              ) : null}
              <div className={styles.msgFootUser}>
                <MessageTime at={entry.at} now={now} />
                {entry.text.trim().length > 0 ? (
                  <button
                    type="button"
                    className={styles.msgActionBtn}
                    onClick={() => handleCopy(copyId, entry.text)}
                  >
                    {copiedKey === copyId ? '已复制' : '复制'}
                  </button>
                ) : null}
              </div>
            </div>
          )
        }
        if (entry.kind === 'error') {
          const isLatest = entry.seq === lastEntrySeq && !props.isRunning
          const blocked = entry.sideEffects === true
          const showRetry = isLatest && !blocked && props.onRetryFailedTurn !== undefined
          return (
            <div key={entry.seq} className={styles.msgError} data-testid={`host-agent-error-${entry.seq}`}>
              <div className={styles.msgErrorBody}>{entry.message}</div>
              {isLatest && blocked ? (
                <div className={styles.errorActions}>
                  <span className={styles.errorHint}>本轮已执行过写操作工具，为避免重复执行不支持直接重试，请确认上方已执行结果后重新发送指令</span>
                </div>
              ) : showRetry ? (
                <div className={styles.errorActions}>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={props.ready === false || props.retryingFailedTurn === true}
                    onClick={props.onRetryFailedTurn}
                  >
                    {props.retryingFailedTurn ? '重试中…' : '重试'}
                  </button>
                  {props.retryFailedTurnError ? <span className={styles.errorHint}>{props.retryFailedTurnError}</span> : null}
                </div>
              ) : null}
            </div>
          )
        }

        const recordedTools = fromRecordedTools(entry.toolCalls)
        const { delegationTools, regularTools } = partitionHostTools(recordedTools)
        const hasReasoning = entry.reasoning !== undefined && entry.reasoning.trim().length > 0
        const hasRegularTools = regularTools.length > 0
        const usageBadge = formatUsageBadge(entry.usage)
        const isLatestAssistant = entry.seq === lastEntrySeq && (!props.isRunning || props.queueSupported === true)
        const continueQueued = props.queuedIds?.has(`continue:${entry.seq}`) === true
        const copyId = `a-${entry.seq}`

        const workSection =
          hasReasoning && hasRegularTools ? (
            <div className="cwork">
              <ReasoningBlock text={entry.reasoning!} draft={false} />
              <HostToolWorkBlock
                tools={regularTools} delegatedCount={delegationTools.length}
                {...(props.activeTaskIds !== undefined ? { activeTaskIds: props.activeTaskIds } : {})}
                {...(openTaskById !== undefined ? { onOpenTask: openTaskById } : {})}
              />
            </div>
          ) : hasReasoning ? (
            <ReasoningBlock text={entry.reasoning!} draft={false} />
          ) : hasRegularTools ? (
            <HostToolWorkBlock
              tools={regularTools} delegatedCount={delegationTools.length}
              {...(props.activeTaskIds !== undefined ? { activeTaskIds: props.activeTaskIds } : {})}
              {...(openTaskById !== undefined ? { onOpenTask: openTaskById } : {})}
            />
          ) : null

        const archivedInEntry = extractArchivedTaskIds(recordedTools)
        const relatedTasks = (entry.relatedTasks ?? []).filter(
          ref =>
            !archivedInEntry.has(ref.chatId) &&
            (props.activeTaskIds === undefined || props.activeTaskIds.has(ref.chatId)),
        )
        return (
          <div
            key={entry.seq}
            data-entry-seq={entry.seq}
            className={`cmsg assistant ${styles.msgAssistant}${cvClass}${isHighlighted ? ` ${styles.entryHighlighted}` : ''}`}
          >
            {workSection !== null ? <div className={styles.workWrap}>{workSection}</div> : null}
            {delegationTools.length > 0 ? (
              <HostAgentDelegationCards
                tools={delegationTools} hasLiveBoard={hasLiveBoard}
                {...(entry.origin === 'event' ? { isEventOrigin: true } : {})}
                {...(activeTasksById !== undefined ? { activeTasksById } : {})}
                {...(props.triggerContext !== undefined ? { triggerContext: props.triggerContext } : {})}
                {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
                {...(openDelegationTask !== undefined ? { onOpenTask: openDelegationTask } : {})}
                {...(stopDelegationTask !== undefined ? { onStopTask: stopDelegationTask } : {})}
                {...(props.onOpenProject !== undefined ? { onOpenProject: props.onOpenProject } : {})}
              />
            ) : null}
            <MarkdownView
              text={entry.text} imageCacheScope={props.deviceId} onPreviewImage={handlePreviewImage}
              preferPreviewImage={props.onPreviewImage !== undefined}
              {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
              {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
              {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})}
            />
            {entry.stopKind !== undefined && entry.stopKind !== 'normal' ? (
              <HostAgentStopBanner
                stopKind={entry.stopKind} showContinue={isLatestAssistant} queued={continueQueued}
                disabled={props.ready === false || (props.isRunning && props.queueSupported !== true)}
                {...(entry.stopDetail !== undefined ? { stopDetail: entry.stopDetail } : {})}
                {...(entry.usage !== undefined ? { usage: entry.usage } : {})}
                {...(props.onContinueTurn !== undefined ? { onContinue: sk => props.onContinueTurn?.(sk, entry.seq) } : {})}
              />
            ) : null}
            {props.confirmationActions !== undefined ? (
              <HostAgentConfirmationActions
                entry={entry} bundle={props.confirmationActions}
                disabled={props.ready === false}
                sendDisabled={props.ready === false || (props.isRunning && props.queueSupported !== true)}
              />
            ) : null}
            {relatedTasks.length > 0 ? (
              <div className={styles.relatedTasksBar}>
                {relatedTasks.map(ref => (
                  <span key={ref.chatId} className={styles.relatedTaskChip}>
                    {ref.deviceHostname !== undefined || ref.deviceId !== undefined ? (
                      <span className={styles.remoteBadge}>[{ref.deviceHostname ?? ref.deviceId}]</span>
                    ) : null}
                    <span className={styles.relatedTaskProj}>{basename(ref.projectPath)}</span>
                    <span className={styles.relatedTaskTitle} title={ref.title}>
                      {ref.title}
                    </span>
                    {props.onReplyToEntry !== undefined ? (
                      <button
                        type="button"
                        className={styles.relatedTaskReplyBtn}
                        title={`引用此汇报并关联任务「${ref.title}」回复`}
                        onClick={() => props.onReplyToEntry?.(entry, ref)}
                      >
                        ↩ 回复
                      </button>
                    ) : null}
                  </span>
                ))}
              </div>
            ) : null}
            <div className={styles.msgFootAssistant}>
              <MessageTime at={entry.at} now={now} />
              {entry.origin === 'event' ? <span className={styles.originTag}>后台同步</span> : null}
              {usageBadge !== null ? (
                <span
                  className={styles.usageTag}
                  title={usageBadge.title}
                  data-testid={`host-usage-${entry.seq}`}
                >
                  {usageBadge.label}
                </span>
              ) : null}
              <span className={styles.msgFootActions}>
                {props.onReplyToEntry !== undefined ? (
                  <button
                    type="button"
                    className={styles.msgActionBtn}
                    data-testid={`host-reply-btn-${entry.seq}`}
                    onClick={() => props.onReplyToEntry?.(entry, relatedTasks[0])}
                  >
                    ↩ 回复
                  </button>
                ) : null}
                {entry.text.trim().length > 0 ? (
                  <button
                    type="button"
                    className={styles.msgActionBtn}
                    onClick={() => handleCopy(copyId, entry.text)}
                  >
                    {copiedKey === copyId ? '已复制' : '复制'}
                  </button>
                ) : null}
              </span>
            </div>
          </div>
        )
      })}

      {props.isRunning && props.retryStatus ? (
        <HostAgentRetryNotice status={props.retryStatus} />
      ) : null}

      {hasStreaming ? (
        <div
          className={`cmsg assistant${props.streamingText ? ' draft' : ''} ${styles.msgAssistant}`}
          data-testid="host-agent-streaming"
        >
          {props.streamingReasoning.length > 0 || liveRegularTools.length > 0 ? (
            <div className={styles.workWrap}>
              {props.streamingReasoning.length > 0 && liveRegularTools.length > 0 ? (
                <div className="cwork">
                  <ReasoningBlock text={props.streamingReasoning} draft={reasoningDraft} />
                  <HostToolWorkBlock
                    tools={liveRegularTools} delegatedCount={liveDelegationTools.length} defaultOpen
                    {...(props.activeTaskIds !== undefined ? { activeTaskIds: props.activeTaskIds } : {})}
                    {...(openTaskById !== undefined ? { onOpenTask: openTaskById } : {})}
                  />
                </div>
              ) : props.streamingReasoning.length > 0 ? (
                <ReasoningBlock text={props.streamingReasoning} draft={reasoningDraft} />
              ) : (
                <HostToolWorkBlock
                  tools={liveRegularTools} delegatedCount={liveDelegationTools.length} defaultOpen
                  {...(props.activeTaskIds !== undefined ? { activeTaskIds: props.activeTaskIds } : {})}
                  {...(openTaskById !== undefined ? { onOpenTask: openTaskById } : {})}
                />
              )}
            </div>
          ) : null}

          {liveDelegationTools.length > 0 ? (
            <HostAgentDelegationCards
              tools={liveDelegationTools} hasLiveBoard={hasLiveBoard}
              {...(activeTasksById !== undefined ? { activeTasksById } : {})}
              {...(props.triggerContext !== undefined ? { triggerContext: props.triggerContext } : {})}
              {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
              {...(openDelegationTask !== undefined ? { onOpenTask: openDelegationTask } : {})}
              {...(stopDelegationTask !== undefined ? { onStopTask: stopDelegationTask } : {})}
              {...(props.onOpenProject !== undefined ? { onOpenProject: props.onOpenProject } : {})}
            />
          ) : null}

          {props.streamingText ? (
            <MarkdownView
              text={props.streamingText} imageCacheScope={props.deviceId} onPreviewImage={handlePreviewImage}
              preferPreviewImage={props.onPreviewImage !== undefined}
              {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
              {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
              {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})}
            />
          ) : !hasActiveInlineSpinner ? (
            <div className={styles.thinkingRow}>
              <span className="spin" aria-hidden="true" />
              <span className={styles.muted}>
                {liveNormalizedTools.length > 0 ? '正在生成回复…' : '正在思考…'}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {lightbox !== null ? (
        <OverlayPortal container={scopedOverlayContainer}>
          <div
            ref={lightboxRef}
            className={styles.lightboxOverlay}
            role="dialog" aria-modal="true" aria-label="图片预览"
            data-scoped={scopedOverlayContainer !== null ? 'true' : 'false'}
            data-overlay-layer="true"
            onClick={() => setLightbox(null)}
          >
            <div className={styles.lightboxBox} onClick={e => e.stopPropagation()}>
              <div className={styles.lightboxBar}>
                <span className={styles.lightboxPath}>{lightbox.path}</span>
                <button type="button" className="btn sm" onClick={() => setLightbox(null)}>关闭</button>
              </div>
              <img src={lightbox.url} alt={lightbox.path} className={styles.lightboxImg} />
            </div>
          </div>
        </OverlayPortal>
      ) : null}
    </div>
  )
}
