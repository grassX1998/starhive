import { useEffect, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatToolItem } from '../../state/chatStore'
import { FilePathText } from './FilePathText'
import { DelegationToolCard, type DelegationTaskTarget } from './DelegationToolCard'
import { isDelegationToolItem } from './delegationTool'
import { SendMessageCard } from './SendMessageCard'
import { isSendMessageToolName } from './sendMessageTool'
import { StepsToolCard } from './StepsToolCard'
import { isStepsToolName } from './stepsTool'
import { ToolBlobOutput, ToolBlobSection, type BlobLoader } from './ToolBlobOutput'
import {
  effectiveToolDurationMs,
  inferToolKind,
  parseExitCode,
  splitToolSummaryPath,
  subagentDisplayTitle,
  toolCommand,
  toolTarget,
  type SubagentActivityStats,
  type ToolCardKind,
} from './toolKind'

export const TOOL_STATUS_ICON = {
  started: 'refresh',
  running: 'refresh',
  succeeded: 'check',
  failed: 'x',
  cancelled: 'stop',
} as const

export const TOOL_STATUS_TEXT = {
  started: CHAT_UI.toolStarted,
  running: CHAT_UI.toolRunning,
  succeeded: CHAT_UI.toolSucceeded,
  failed: CHAT_UI.toolFailed,
  cancelled: CHAT_UI.toolCancelled,
} as const

export function toolStatusTone(status: ChatToolItem['status']): 'ok' | 'err' | 'run' | 'idle' {
  if (status === 'succeeded') return 'ok'
  if (status === 'failed') return 'err'
  if (status === 'running' || status === 'started') return 'run'
  return 'idle'
}

export type ToolDetail = {
  label?: string
  text: string
  isPath?: boolean
  added?: number
  removed?: number
}

export interface ToolCardProps {
  item: ChatToolItem
  /** 当前会话/项目工作目录（用于缩短绝对路径）。 */
  cwd?: string
  /** 当前设备 home 目录（项目外路径缩短为 `~/`）。 */
  deviceHome?: string
  /** 协议提供 `tool_call.kind` 后直接使用，不再按工具名推断。 */
  kind?: ToolCardKind
  /** 协议提供结构化详情后使用；省略时按 input/summary 推断。 */
  detail?: readonly ToolDetail[]
  /** 协议提供耗时后使用；没有数据时不显示。 */
  durationMs?: number
  /** chat.v3：子代理 / 嵌套工具调用（缩进在父卡内部，可折叠）。 */
  children?: ReactNode
  /** chat.v3：嵌套子工具的步数与当前活动摘要（用于子代理卡片底部栏展示）。 */
  childStats?: SubagentActivityStats
  /** chat.v3：完整输出 blob 的加载器。 */
  loadBlob?: BlobLoader
  /** 只有协商 chat.v3 后才显示 v3 专属输出。 */
  v3?: boolean
  /** chat.v3 第三批：点击带有 childRef 的子代理卡片进入只读子会话。 */
  onOpenChildSession?: (childRef: string, summary: string) => void
  /** Subtask / 委派卡片快捷跳转到目标任务会话。 */
  onOpenTask?: (target: DelegationTaskTarget) => void
  /** 委派卡片快捷跳转到目标托管项目。 */
  onOpenProject?: (projectPath: string, nodeId?: string) => void
  /** 初始是否展开（用于单条工具在工作块重挂时保持展开态）。 */
  defaultOpen?: boolean
  /** 展开/收起时通知父级（用于单条工具升组为 ToolGroup 时保活展开态）。 */
  onOpenChange?: (open: boolean) => void
}

function durationText(durationMs: number | undefined): string | undefined {
  if (durationMs === undefined) return undefined
  return CHAT_UI.toolSeconds(Math.max(1, Math.round(durationMs / 1000)))
}

function statusText(item: ChatToolItem, kind: ToolCardKind, duration: string | undefined): string {
  const base =
    kind === 'shell' && item.status === 'succeeded'
      ? CHAT_UI.toolDone
      : kind === 'shell' && item.status === 'failed'
        ? CHAT_UI.toolFailed
        : TOOL_STATUS_TEXT[item.status]
  const exitCode = kind === 'shell' ? parseExitCode(item.output, item.summary) : undefined
  const withExit =
    exitCode === undefined || (item.status !== 'succeeded' && item.status !== 'failed')
      ? base
      : `${base} · ${CHAT_UI.toolExitCode(exitCode)}`
  return duration === undefined ? withExit : `${withExit} · ${duration}`
}

function inferredDetails(item: ChatToolItem, kind: ToolCardKind): ToolDetail[] {
  if (kind !== 'read' && kind !== 'search') return []
  return [
    {
      label: kind === 'read' ? CHAT_UI.toolRead : CHAT_UI.toolSearch,
      text: toolTarget(item),
      ...(kind === 'read' ? { isPath: true } : {}),
    },
  ]
}

/** 工具调用卡片：按类型给出外观，默认折叠为一行摘要，点击展开命令/详情/输出。 */
export function ToolCard({
  item,
  cwd,
  deviceHome,
  kind,
  detail,
  durationMs,
  children,
  childStats,
  loadBlob,
  v3 = false,
  onOpenChildSession,
  onOpenTask,
  onOpenProject,
  defaultOpen = false,
  onOpenChange,
}: ToolCardProps): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  const resolvedKind = isSendMessageToolName(item.name)
    ? 'message'
    : isStepsToolName(item.name)
      ? 'steps'
      : (kind ?? inferToolKind(item.name, item.summary))
  const isDelegation =
    resolvedKind !== 'message' && resolvedKind !== 'steps' && isDelegationToolItem(item, v3)
  const isSubagent =
    resolvedKind !== 'message' &&
    resolvedKind !== 'steps' &&
    (resolvedKind === 'agent' || item.childRef !== undefined)
  const isActive = item.status === 'running' || item.status === 'started'
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (isDelegation || !isSubagent || !isActive || item.startedAt === undefined) return
    const timer = setInterval(() => setNowMs(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [isDelegation, isSubagent, isActive, item.startedAt])

  if (resolvedKind === 'steps') {
    return (
      <StepsToolCard
        item={item}
        {...(loadBlob === undefined ? {} : { loadBlob })}
        v3={v3}
      />
    )
  }

  if (resolvedKind === 'message') {
    return (
      <SendMessageCard
        item={item}
        {...(durationMs === undefined ? {} : { durationMs })}
        {...(children === undefined ? {} : { children })}
        {...(loadBlob === undefined ? {} : { loadBlob })}
        {...(onOpenChildSession === undefined ? {} : { onOpenChildSession })}
        v3={v3}
      />
    )
  }

  if (isDelegation) {
    return (
      <DelegationToolCard
        item={item}
        {...(durationMs === undefined ? {} : { durationMs })}
        {...(children === undefined ? {} : { children })}
        {...(childStats === undefined ? {} : { childStats })}
        {...(loadBlob === undefined ? {} : { loadBlob })}
        {...(onOpenChildSession === undefined ? {} : { onOpenChildSession })}
        {...(onOpenTask === undefined ? {} : { onOpenTask })}
        {...(onOpenProject === undefined ? {} : { onOpenProject })}
        v3={v3}
      />
    )
  }

  const displayTitle = isSubagent ? subagentDisplayTitle(item).fullTitle : item.summary
  const titleFileParts =
    resolvedKind === 'read' || resolvedKind === 'write'
      ? splitToolSummaryPath(displayTitle)
      : null
  const tone = toolStatusTone(item.status)
  const effectiveDurationMs =
    isSubagent && isActive ? effectiveToolDurationMs(item, nowMs) : durationMs
  const duration = durationText(effectiveDurationMs)
  const details = detail === undefined ? inferredDetails(item, resolvedKind) : detail
  const command = resolvedKind === 'shell' ? toolCommand(item) : undefined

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

  const hasInputRef = v3 && item.inputRef !== undefined
  const hasOutputRef = v3 && item.outputRef !== undefined
  const hasDetail =
    children !== undefined ||
    hasOutputRef ||
    (resolvedKind === 'shell'
      ? command !== undefined || item.output !== undefined || hasInputRef
      : resolvedKind === 'read' || resolvedKind === 'search'
        ? details.length > 0 || item.output !== undefined || hasInputRef
        : item.input !== undefined || hasInputRef || item.output !== undefined)

  return (
    <div
      className={`ctool${open ? ' open' : ''}${resolvedKind === 'other' ? ' unknown' : ''}${item.status === 'failed' ? ' has-err' : ''}`}
      data-tool-id={item.toolId}
    >
      <button
        type="button"
        className="ctool-head"
        aria-expanded={open}
        disabled={!hasDetail}
        onClick={() =>
          setOpen(value => {
            const next = !value
            onOpenChange?.(next)
            return next
          })
        }
      >
        <span className={`ctool-st spin-${tone}`} aria-hidden="true">
          <Icon name={TOOL_STATUS_ICON[item.status]} />
        </span>
        {titleFileParts !== null ? (
          <FilePathText
            className="ctool-title"
            prefix={titleFileParts.prefix}
            path={titleFileParts.path}
            title={displayTitle}
            {...(cwd === undefined ? {} : { cwd })}
            {...(deviceHome === undefined ? {} : { deviceHome })}
          />
        ) : (
          <span className="ctool-title" title={displayTitle}>
            {displayTitle}
          </span>
        )}
        {resolvedKind === 'other' ? <span className="ckind">{CHAT_UI.toolUnknown}</span> : null}
        <span className="ctool-status">{statusText(item, resolvedKind, duration)}</span>
        {hasDetail ? <Icon name="chev" className={open ? 'chev open' : 'chev'} /> : null}
      </button>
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
        <div className="ctool-body">
          {resolvedKind === 'shell' ? (
            <>
              {command === undefined && item.output === undefined ? null : (
                <pre className="cterm">
                  {command === undefined ? null : (
                    <>
                      <span className="cmd">$</span> <span className="cterm-cmd">{command}</span>
                      {'\n'}
                    </>
                  )}
                  {item.output ?? ''}
                </pre>
              )}
              {command === undefined && item.input === undefined && hasInputRef && item.inputRef !== undefined ? (
                <ToolBlobSection
                  label={CHAT_UI.toolParams}
                  blobRef={item.inputRef}
                  {...(loadBlob === undefined ? {} : { load: loadBlob })}
                  loadLabel={CHAT_UI.toolInputLoad}
                  failedLabel={CHAT_UI.toolInputFailed}
                />
              ) : null}
            </>
          ) : resolvedKind === 'read' || resolvedKind === 'search' ? (
            <>
              {details.length === 0 ? null : (
                <div className="ctool-list">
                  {details.map((entry, index) => (
                    <div className="ctool-li" key={`${entry.text}-${index}`}>
                      {entry.label === undefined ? null : <span className="ckind">{entry.label}</span>}
                      {entry.isPath === true ? (
                        <FilePathText
                          path={entry.text}
                          {...(cwd === undefined ? {} : { cwd })}
                          {...(deviceHome === undefined ? {} : { deviceHome })}
                        />
                      ) : (
                        <span className="p" title={entry.text}>
                          {entry.text}
                        </span>
                      )}
                      {entry.added !== undefined && entry.removed !== undefined ? (
                        <span className="cdiff-stat">
                          <span className="add">+{entry.added}</span>
                          <span className="del">-{entry.removed}</span>
                        </span>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
              {details.length === 0 && item.input === undefined && hasInputRef && item.inputRef !== undefined ? (
                <ToolBlobSection
                  label={CHAT_UI.toolParams}
                  blobRef={item.inputRef}
                  {...(loadBlob === undefined ? {} : { load: loadBlob })}
                  loadLabel={CHAT_UI.toolInputLoad}
                  failedLabel={CHAT_UI.toolInputFailed}
                />
              ) : null}
              {item.output === undefined ? null : (
                <div className="ctool-sec">
                  <div className="ctool-label">{CHAT_UI.toolOutput}</div>
                  <pre>{item.output}</pre>
                </div>
              )}
            </>
          ) : (
            <>
              {item.input !== undefined ? (
                <div className="ctool-sec">
                  <div className="ctool-label">{CHAT_UI.toolParams}</div>
                  <pre>{item.input}</pre>
                </div>
              ) : hasInputRef && item.inputRef !== undefined ? (
                <ToolBlobSection
                  label={CHAT_UI.toolParams}
                  blobRef={item.inputRef}
                  {...(loadBlob === undefined ? {} : { load: loadBlob })}
                  loadLabel={CHAT_UI.toolInputLoad}
                  failedLabel={CHAT_UI.toolInputFailed}
                />
              ) : null}
              {item.output === undefined ? null : (
                <div className="ctool-sec">
                  <div className="ctool-label">{CHAT_UI.toolOutput}</div>
                  <pre>{item.output}</pre>
                </div>
              )}
            </>
          )}
          {hasOutputRef && item.outputRef !== undefined ? (
            <ToolBlobOutput
              blobRef={item.outputRef}
              autoLoad
              {...(loadBlob === undefined ? {} : { load: loadBlob })}
            />
          ) : null}
          {children === undefined ? null : <div className="ctool-children">{children}</div>}
        </div>
      ) : null}
    </div>
  )
}
