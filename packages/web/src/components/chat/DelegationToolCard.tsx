import type { HostAgentTaskDigest } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { CHAT_UI, DELEGATION_UI } from '../../copy'
import { useVisibleInterval } from '../../hooks/useVisibleInterval'
import { Icon, type IconName } from '../../icons'
import type { ChatToolItem, SubagentActivityStats } from '../../state/chat/types'
import {
  delegationBadgeLabel,
  delegationCategoryOf,
  delegationDeliveryLabel,
  formatCompactId,
  parseDelegationPayload,
  type DelegationCategory,
} from './delegationTool'
import { MarkdownView } from './MarkdownView'
import { ToolBlobOutput, type BlobLoader } from './ToolBlobOutput'
import {
  effectiveToolDurationMs,
  isGenericSubagentTitle,
  stripSubagentTitlePrefix,
  subagentDisplayTitle,
} from './toolKind'
import { useLazyBlob } from './useLazyBlob'

export interface DelegationTaskTarget {
  chatId: string
  projectPath?: string
  nodeId?: string
  linkId?: string
}

export interface DelegationToolCardProps {
  item: ChatToolItem
  durationMs?: number
  children?: ReactNode
  childStats?: SubagentActivityStats
  loadBlob?: BlobLoader
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onOpenFile?: (path: string, line?: number) => void
  onOpenChildSession?: (childRef: string, summary: string) => void
  /** 跳转到返回结果或参数中指向的任务/子任务会话。 */
  onOpenTask?: (target: DelegationTaskTarget) => void
  /** 跳转到目标托管项目工作区（如 delegate_to_project_host）。 */
  onOpenProject?: (projectPath: string, nodeId?: string) => void
  /** 可选：关联子任务的实时状态板摘要，用于将「派发任务」卡片与子任务真实生命周期态同步。 */
  liveTask?: HostAgentTaskDigest | null
  /** 可选：已确认该派发目标任务不在活跃列表（已归档/已回收）。 */
  taskArchived?: boolean
  /** 标记该动作为后台唤醒轮（event Turn）L0 自动处理。 */
  autoHandled?: boolean
  /** 一键停止正在运行的后台自动处理任务。 */
  onStopTask?: (target: DelegationTaskTarget) => Promise<void> | void
  v3?: boolean
}

function categoryIcon(category: DelegationCategory): IconName {
  switch (category) {
    case 'project_host':
      return 'project'
    case 'create_subtask':
    case 'create_task':
      return 'worktree'
    case 'steer_task':
      return 'send'
    case 'delegate':
      return 'fork'
    case 'subagent':
      return 'agent'
  }
}

function firstLineExcerpt(text: string | undefined, maxLen = 72): string | undefined {
  if (text === undefined) return undefined
  const firstLine = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0)
  if (firstLine === undefined) return undefined
  const clean = firstLine.replace(/^#+\s*/, '').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

function isRawToolNameSummary(summary: string, name: string): boolean {
  const s = summary.trim().toLowerCase()
  const n = name.trim().toLowerCase()
  return s === '' || s === n || s === `调用工具 ${n}` || s === `调用 ${n}`
}

function resolveDelegationStatus(
  category: DelegationCategory,
  status: ChatToolItem['status'],
  liveTask: HostAgentTaskDigest | null | undefined,
  taskArchived: boolean | undefined,
  durationMs?: number,
): {
  label: string
  tone: 'ok' | 'err' | 'run' | 'muted'
  icon: 'refresh' | 'check' | 'x' | 'stop'
  spinning: boolean
} {
  const isAsyncDispatch = category === 'create_task' || category === 'create_subtask'
  if (status === 'failed') {
    return { label: DELEGATION_UI.statusFailed, tone: 'err', icon: 'x', spinning: false }
  }
  if (status === 'cancelled') {
    const base = DELEGATION_UI.statusCancelled
    const label =
      durationMs === undefined
        ? base
        : `${base} · ${CHAT_UI.toolSeconds(Math.max(1, Math.round(durationMs / 1000)))}`
    return { label, tone: 'muted', icon: 'stop', spinning: false }
  }
  if (status === 'running' || status === 'started') {
    const base = isAsyncDispatch ? DELEGATION_UI.statusDispatching : DELEGATION_UI.statusRunning
    const label =
      durationMs === undefined
        ? base
        : `${base} · ${CHAT_UI.toolSeconds(Math.max(1, Math.round(durationMs / 1000)))}`
    return { label, tone: 'run', icon: 'refresh', spinning: true }
  }
  if (isAsyncDispatch) {
    if (liveTask !== undefined && liveTask !== null) {
      if (liveTask.blockedKind !== undefined) {
        return { label: DELEGATION_UI.taskBlocked, tone: 'run', icon: 'refresh', spinning: false }
      }
      if (liveTask.turnState === 'running') {
        return { label: DELEGATION_UI.taskRunning, tone: 'run', icon: 'refresh', spinning: true }
      }
      if (liveTask.turnState === 'offline') {
        return { label: DELEGATION_UI.taskOffline, tone: 'run', icon: 'refresh', spinning: false }
      }
      return { label: DELEGATION_UI.statusSucceeded, tone: 'ok', icon: 'check', spinning: false }
    }
    if (taskArchived === true) {
      return { label: DELEGATION_UI.taskArchived, tone: 'ok', icon: 'check', spinning: false }
    }
    return { label: DELEGATION_UI.statusDispatched, tone: 'ok', icon: 'check', spinning: false }
  }
  if (category === 'steer_task') {
    return { label: DELEGATION_UI.statusSent, tone: 'ok', icon: 'check', spinning: false }
  }
  const base = DELEGATION_UI.statusSucceeded
  const label =
    durationMs === undefined
      ? base
      : `${base} · ${CHAT_UI.toolSeconds(Math.max(1, Math.round(durationMs / 1000)))}`
  return { label, tone: 'ok', icon: 'check', spinning: false }
}

/**
 * Subtask 与委派类工具独立卡片：
 * 覆盖 delegate_to_project_host / create_subtask / create_task / dispatch_task /
 * send_to_task / steer_task / approve_proposal / invoke_subagent 等工具调用，
 * 不与思考过程或普通工具混入同一个折叠分组块，直接清晰呈现类型、目标、状态、参数、结果与跳转入口。
 */
export function DelegationToolCard({
  item,
  durationMs,
  children,
  childStats,
  loadBlob,
  loadImage,
  onOpenFile,
  onOpenChildSession,
  onOpenTask,
  onOpenProject,
  liveTask,
  taskArchived,
  autoHandled = false,
  onStopTask,
  v3 = false,
}: DelegationToolCardProps): ReactNode {
  const [open, setOpen] = useState(item.status === 'failed')
  const [stopping, setStopping] = useState(false)
  const isActive = item.status === 'running' || item.status === 'started'
  const [nowMs, setNowMs] = useState(() => Date.now())
  useVisibleInterval(
    () => setNowMs(Date.now()),
    isActive && item.startedAt !== undefined ? 1_000 : null,
  )

  const hasInputRef = v3 && item.input === undefined && item.inputRef !== undefined
  const lazyInput = useLazyBlob(hasInputRef ? item.inputRef : undefined, loadBlob, open)
  const loadedInput = lazyInput.status.state === 'ready' ? lazyInput.status.text : undefined
  const rawInput = item.input ?? loadedInput

  const category = delegationCategoryOf(item)
  const badge = delegationBadgeLabel(item.name, category)
  const payload = parseDelegationPayload(rawInput, item.output, item.detail)
  const deliveryLabel = delegationDeliveryLabel(payload.delivery)
  const effectiveDuration = isActive ? effectiveToolDurationMs(item, nowMs) : durationMs
  const cardStatus = resolveDelegationStatus(category, item.status, liveTask, taskArchived, effectiveDuration)
  const tone = cardStatus.tone

  const subagentTitle = subagentDisplayTitle(item)
  const instructionExcerpt = firstLineExcerpt(payload.instruction)
  const displayTitle = (() => {
    if (category === 'subagent') {
      if (subagentTitle.subagentType !== undefined) return subagentTitle.fullTitle
      const cleanPayloadTitle =
        payload.title !== undefined ? stripSubagentTitlePrefix(payload.title) : undefined
      if (!isGenericSubagentTitle(subagentTitle.fullTitle) && !isRawToolNameSummary(subagentTitle.fullTitle, item.name)) {
        return subagentTitle.fullTitle
      }
      if (cleanPayloadTitle !== undefined && !isGenericSubagentTitle(cleanPayloadTitle)) {
        return cleanPayloadTitle
      }
      if (instructionExcerpt !== undefined && !isGenericSubagentTitle(instructionExcerpt)) {
        return instructionExcerpt
      }
      if (item.childRef !== undefined) return `子会话 ${formatCompactId(item.childRef)}`
      return subagentTitle.fullTitle || item.name
    }
    if (payload.title !== undefined) return payload.title
    if (!isRawToolNameSummary(item.summary, item.name)) return item.summary
    if (instructionExcerpt !== undefined) return instructionExcerpt
    if (payload.projectName !== undefined) return payload.projectName
    return item.name
  })()

  const hasOutputRef = v3 && item.outputRef !== undefined
  const hasDetail =
    payload.instruction !== undefined ||
    payload.prettyOutput !== undefined ||
    payload.prettyInput !== undefined ||
    hasInputRef ||
    hasOutputRef ||
    children !== undefined

  const canOpenTask = payload.targetChatId !== undefined && onOpenTask !== undefined
  const canOpenProject =
    !canOpenTask && payload.projectPath !== undefined && onOpenProject !== undefined
  const canStopAutoTask =
    autoHandled &&
    payload.targetChatId !== undefined &&
    onStopTask !== undefined &&
    (liveTask?.turnState === 'running' || (liveTask === undefined && isActive))

  const hasSubbar =
    payload.projectName !== undefined ||
    payload.targetChatId !== undefined ||
    payload.branch !== undefined ||
    payload.engine !== undefined ||
    deliveryLabel !== undefined ||
    canOpenTask ||
    canOpenProject ||
    canStopAutoTask

  const childFooterText = (() => {
    const steps = childStats?.stepCount ?? 0
    const activity = childStats?.activeToolSummary ?? childStats?.lastToolSummary
    if (isActive) {
      if (activity !== undefined) {
        return steps > 0 ? `进行中 · ${steps} 步 · ${activity}` : `进行中 · ${activity}`
      }
      return steps > 0 ? `子会话运行中 · 已执行 ${steps} 步` : '子会话正在后台运行'
    }
    if (item.status === 'failed') {
      return steps > 0 ? `子会话执行失败 · ${steps} 步` : '子会话执行失败'
    }
    if (item.status === 'cancelled') {
      return steps > 0 ? `子会话已结束 · 共 ${steps} 步` : '子会话已结束'
    }
    return steps > 0 ? `子会话已完成 · 共 ${steps} 步` : '子会话已完成'
  })()

  const metaEntries: Array<{ label: string; value: string; mono?: boolean }> = []
  if (payload.projectPath !== undefined) {
    metaEntries.push({ label: DELEGATION_UI.metaProject, value: payload.projectPath, mono: true })
  }
  if (payload.targetChatId !== undefined) {
    metaEntries.push({ label: DELEGATION_UI.metaTaskId, value: payload.targetChatId, mono: true })
  }
  if (payload.linkId !== undefined) {
    metaEntries.push({ label: DELEGATION_UI.metaLinkId, value: payload.linkId, mono: true })
  }
  if (payload.branch !== undefined) {
    metaEntries.push({ label: DELEGATION_UI.metaBranch, value: payload.branch, mono: true })
  }
  if (payload.engine !== undefined) {
    metaEntries.push({ label: DELEGATION_UI.metaEngine, value: payload.engine, mono: true })
  }
  if (deliveryLabel !== undefined) {
    metaEntries.push({ label: DELEGATION_UI.metaDelivery, value: deliveryLabel })
  }
  if (payload.subagentType !== undefined && category === 'subagent') {
    metaEntries.push({ label: DELEGATION_UI.metaSubagentType, value: payload.subagentType, mono: true })
  }

  return (
    <div
      className={`cdeleg tone-${tone}${open ? ' open' : ''}`}
      data-tool-id={item.toolId}
      data-tool-kind="delegation"
      data-delegation-category={category}
    >
      <button
        type="button"
        className="cdeleg-head"
        aria-expanded={hasDetail ? open : undefined}
        disabled={!hasDetail}
        onClick={() => setOpen(value => !value)}
      >
        <span className={`cdeleg-st ${cardStatus.spinning ? 'spin-run' : `spin-${tone === 'run' ? 'ok' : tone}`}`} aria-hidden="true">
          <Icon name={cardStatus.icon} />
        </span>
        <span className="cdeleg-badge">
          <Icon name={categoryIcon(category)} className="cdeleg-badge-ico" />
          <span>{badge}</span>
        </span>
        {autoHandled ? (
          <span className="cdeleg-auto-badge" data-testid="auto-handled-badge">
            后台已自动处理
          </span>
        ) : null}
        <span className="cdeleg-title" title={displayTitle}>
          {displayTitle}
        </span>
        <span className={`cdeleg-status tone-${tone}`}>
          {cardStatus.label}
        </span>
        {hasDetail ? <Icon name="chev" className={open ? 'chev open' : 'chev'} /> : null}
      </button>

      {hasSubbar ? (
        <div className="cdeleg-subbar">
          <div className="cdeleg-chips">
            {payload.projectName !== undefined ? (
              <span className="cdeleg-chip project" title={payload.projectPath ?? payload.projectName}>
                <Icon name="folder" className="cdeleg-chip-ico" />
                <span className="cdeleg-chip-tx">{payload.projectName}</span>
              </span>
            ) : null}
            {payload.targetChatId !== undefined ? (
              <span className="cdeleg-chip mono" title={`chatId: ${payload.targetChatId}`}>
                #{formatCompactId(payload.targetChatId)}
              </span>
            ) : null}
            {payload.branch !== undefined ? (
              <span className="cdeleg-chip mono" title={payload.branch}>
                <Icon name="branch" className="cdeleg-chip-ico" />
                <span className="cdeleg-chip-tx">{payload.branch}</span>
              </span>
            ) : null}
            {payload.engine !== undefined ? (
              <span className="cdeleg-chip mono">{payload.engine}</span>
            ) : null}
            {deliveryLabel !== undefined ? (
              <span className="cdeleg-chip">{deliveryLabel}</span>
            ) : null}
          </div>
          {canStopAutoTask || canOpenTask || canOpenProject ? (
            <div className="cdeleg-actions">
              {canStopAutoTask ? (
                <button
                  type="button"
                  className="btn sm danger cdeleg-stop"
                  data-testid="auto-handled-stop-btn"
                  disabled={stopping}
                  onClick={() => {
                    if (stopping) return
                    setStopping(true)
                    void Promise.resolve(
                      onStopTask!({
                        chatId: payload.targetChatId!,
                        ...(payload.projectPath !== undefined ? { projectPath: payload.projectPath } : {}),
                        ...(payload.nodeId !== undefined ? { nodeId: payload.nodeId } : {}),
                        ...(payload.linkId !== undefined ? { linkId: payload.linkId } : {}),
                      }),
                    ).finally(() => setStopping(false))
                  }}
                >
                  <Icon name="stop" />
                  <span>{stopping ? '停止中…' : '一键停止'}</span>
                </button>
              ) : null}
              {canOpenTask ? (
                <button
                  type="button"
                  className="btn sm cdeleg-jump"
                  onClick={() =>
                    onOpenTask({
                      chatId: payload.targetChatId!,
                      ...(payload.projectPath !== undefined ? { projectPath: payload.projectPath } : {}),
                      ...(payload.nodeId !== undefined ? { nodeId: payload.nodeId } : {}),
                      ...(payload.linkId !== undefined ? { linkId: payload.linkId } : {}),
                    })
                  }
                >
                  <span>{DELEGATION_UI.openTask}</span>
                  <Icon name="external" />
                </button>
              ) : canOpenProject ? (
                <button
                  type="button"
                  className="btn sm cdeleg-jump"
                  onClick={() => onOpenProject(payload.projectPath!, payload.nodeId)}
                >
                  <span>{DELEGATION_UI.openProject}</span>
                  <Icon name="external" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {v3 && item.childRef !== undefined && onOpenChildSession !== undefined ? (
        <div className={`cchild${isActive ? ' active' : ''}`}>
          {isActive ? (
            <span className="sst subrun" aria-hidden="true">
              <span className="ring" />
              <span className="core" />
            </span>
          ) : (
            <Icon name="agent" />
          )}
          <span className="grow cchild-status" title={childFooterText}>
            {childFooterText}
          </span>
          <button
            type="button"
            className="btn sm"
            onClick={() => onOpenChildSession(item.childRef!, displayTitle)}
          >
            {CHAT_UI.childEnter}
            <Icon name="chev" />
          </button>
        </div>
      ) : null}

      {open && hasDetail ? (
        <div className="cdeleg-body">
          {metaEntries.length > 0 ? (
            <dl className="cdeleg-meta-grid">
              {metaEntries.map(entry => (
                <div className="cdeleg-meta-row" key={`${entry.label}-${entry.value}`}>
                  <dt>{entry.label}</dt>
                  <dd className={entry.mono ? 'mono' : undefined} title={entry.value}>
                    {entry.value}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}

          {payload.instruction !== undefined ? (
            <div className="cdeleg-sec">
              <div className="ctool-label">{DELEGATION_UI.sectionInstruction}</div>
              <div className="cdeleg-md">
                <MarkdownView
                  text={payload.instruction}
                  {...(onOpenFile === undefined ? {} : { onOpenFile })}
                  {...(loadImage === undefined ? {} : { loadImage })}
                />
              </div>
            </div>
          ) : hasInputRef && rawInput === undefined ? (
            <div className="ctool-sec">
              <div className="ctool-label">{CHAT_UI.toolParams}</div>
              <div className="ctool-blob">
                {lazyInput.status.state === 'loading' ? (
                  <>
                    <span className="spin" aria-hidden="true" />
                    <span className="grow">
                      {CHAT_UI.toolOutputLoading(
                        lazyInput.status.total > 0
                          ? Math.min(
                              100,
                              Math.round((lazyInput.status.received / lazyInput.status.total) * 100),
                            )
                          : 0,
                      )}
                    </span>
                    <button type="button" className="btn sm" onClick={lazyInput.cancel}>
                      {CHAT_UI.toolOutputCancel}
                    </button>
                  </>
                ) : lazyInput.status.state === 'error' ? (
                  <>
                    <Icon name="alert" />
                    <span className="grow">{DELEGATION_UI.loadInputFailed}</span>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={loadBlob === undefined}
                      onClick={lazyInput.start}
                    >
                      {CHAT_UI.toolOutputRetry}
                    </button>
                  </>
                ) : (
                  <>
                    <Icon name="code" />
                    <span className="grow">{DELEGATION_UI.loadInput}</span>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={loadBlob === undefined}
                      onClick={lazyInput.start}
                    >
                      {DELEGATION_UI.loadInput}
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : null}

          {payload.prettyOutput !== undefined ? (
            <div className="cdeleg-sec">
              <div className="ctool-label">
                {item.status === 'failed' ? DELEGATION_UI.sectionError : DELEGATION_UI.sectionOutput}
              </div>
              {payload.outputIsJson || item.status === 'failed' ? (
                <pre className="cdeleg-pre">{payload.prettyOutput}</pre>
              ) : (
                <div className="cdeleg-md">
                  <MarkdownView
                    text={payload.prettyOutput}
                    {...(onOpenFile === undefined ? {} : { onOpenFile })}
                    {...(loadImage === undefined ? {} : { loadImage })}
                  />
                </div>
              )}
            </div>
          ) : null}

          {hasOutputRef && item.outputRef !== undefined ? (
            <ToolBlobOutput
              blobRef={item.outputRef}
              autoLoad
              {...(loadBlob === undefined ? {} : { load: loadBlob })}
            />
          ) : null}

          {payload.prettyInput !== undefined && payload.instruction === undefined ? (
            <div className="cdeleg-sec">
              <div className="ctool-label">{CHAT_UI.toolParams}</div>
              <pre className="cdeleg-pre">{payload.prettyInput}</pre>
            </div>
          ) : payload.prettyInput !== undefined ? (
            <details className="cdeleg-raw">
              <summary>{DELEGATION_UI.sectionRawParams}</summary>
              <pre className="cdeleg-pre">{payload.prettyInput}</pre>
            </details>
          ) : null}

          {children === undefined ? null : <div className="ctool-children">{children}</div>}
        </div>
      ) : null}
    </div>
  )
}
