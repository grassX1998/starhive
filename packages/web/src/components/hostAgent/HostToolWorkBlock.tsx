import type { HostAgentToolCallInfo } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import { Icon } from '../../icons'
import { copyTextToClipboard } from '../../lib/clipboard'
import type { ActiveToolStatus } from './useHostAgentSession'

export interface NormalizedHostTool {
  callId: string
  name: string
  inputJson?: string
  outputText?: string
  status: 'running' | 'succeeded' | 'failed'
  durationMs?: number
}

interface ToolPresentation {
  category: string
  summary: string
  taskChatId?: string
  proposalId?: string
}

function tryParseJson(raw: string | undefined): Record<string, unknown> | null {
  if (!raw || raw.trim().length === 0) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

function prettyJson(raw: string | undefined): string | undefined {
  if (!raw || raw.trim().length === 0) return undefined
  const trimmed = raw.trim()
  if (trimmed === '{}') return undefined
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return trimmed
  }
}

function pickStr(obj: Record<string, unknown> | null, key: string): string | undefined {
  const v = obj?.[key]
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function describeHostTool(tool: NormalizedHostTool): ToolPresentation {
  const input = tryParseJson(tool.inputJson)
  const output = tryParseJson(tool.outputText)
  const chatId = pickStr(input, 'chatId') ?? pickStr(output, 'taskChatId') ?? pickStr(output, 'chatId')
  const proposalId = pickStr(input, 'proposalId') ?? pickStr(output, 'proposalId')

  switch (tool.name) {
    case 'list_tasks':
      return { category: '查询', summary: '查询活跃任务列表' }
    case 'get_task_detail':
      return {
        category: '详情',
        summary: chatId ? `查看任务 ${chatId} 详情` : '查看任务详情',
        ...(chatId ? { taskChatId: chatId } : {}),
      }
    case 'list_pending_decisions':
      return { category: '查询', summary: '查询待拍板决策与审批' }
    case 'list_proposals': {
      const st = pickStr(input, 'status')
      return { category: '提案', summary: st ? `查询自动化提案（${st}）` : '查询自动化提案列表' }
    }
    case 'get_proposal':
      return {
        category: '提案',
        summary: proposalId ? `读取提案 ${proposalId} 完整方案` : '读取提案详情',
        ...(proposalId ? { proposalId } : {}),
      }
    case 'approve_proposal':
      return {
        category: '审批',
        summary: proposalId ? `确认提案 ${proposalId} 并派发执行` : '确认提案并派发执行',
        ...(chatId ? { taskChatId: chatId } : {}),
        ...(proposalId ? { proposalId } : {}),
      }
    case 'reject_proposal':
      return {
        category: '审批',
        summary: proposalId ? `驳回提案 ${proposalId}` : '驳回提案',
        ...(proposalId ? { proposalId } : {}),
      }
    case 'create_task': {
      const title = pickStr(input, 'title')
      return {
        category: '派发',
        summary: title ? `创建隔离任务「${title}」` : '创建隔离 Worktree 任务',
        ...(chatId ? { taskChatId: chatId } : {}),
      }
    }
    case 'send_to_task':
      return {
        category: '协作',
        summary: chatId ? `向任务 ${chatId} 发送补充指令` : '向子任务发送指令',
        ...(chatId ? { taskChatId: chatId } : {}),
      }
    case 'stop_task':
      return {
        category: '控制',
        summary: chatId ? `中止任务 ${chatId}` : '中止运行中任务',
        ...(chatId ? { taskChatId: chatId } : {}),
      }
    case 'archive_task':
      return {
        category: '回收',
        summary: chatId ? `归档回收任务 ${chatId}` : '归档回收任务',
      }
    case 'answer_task_decision': {
      const kind = pickStr(input, 'kind')
      return {
        category: '审批',
        summary: `${kind === 'approval' ? '提交审批决定' : '提交提问回答'}${chatId ? ` → ${chatId}` : ''}`,
        ...(chatId ? { taskChatId: chatId } : {}),
      }
    }
    case 'list_crons':
      return { category: '巡检', summary: '查看定时与事件巡检配置' }
    case 'upsert_cron': {
      const name = pickStr(input, 'name')
      return { category: '巡检', summary: name ? `配置巡检任务「${name}」` : '配置巡检任务' }
    }
    case 'toggle_cron':
      return {
        category: '巡检',
        summary: input?.enabled === false ? '暂停定时巡检' : '启用定时巡检',
      }
    case 'delete_cron':
      return { category: '巡检', summary: '删除定时巡检' }
    case 'run_cron_now':
      return { category: '巡检', summary: '立即执行一次巡检' }
    case 'update_memory':
      return { category: '记忆', summary: '更新长期记忆 memory.md' }
    case 'compress_history':
      return { category: '压缩', summary: '折叠早期对话阶段摘要' }
    case 'search_history': {
      const q = pickStr(input, 'query')
      return { category: '检索', summary: q ? `检索历史记录「${q}」` : '检索历史记录' }
    }
    case 'delegate_to_project_host': {
      const p = pickStr(input, 'projectPath')
      return { category: '委派', summary: p ? `委派给项目「${basename(p)}」Host Agent` : '委派给项目 Host Agent' }
    }
    default:
      return { category: '控制面', summary: tool.name }
  }
}

export function fromRecordedTools(
  calls: readonly HostAgentToolCallInfo[] | undefined,
): NormalizedHostTool[] {
  if (!calls || calls.length === 0) return []
  return calls.map(tc => ({
    callId: tc.callId,
    name: tc.name,
    inputJson: tc.inputJson,
    ...(tc.outputText !== undefined ? { outputText: tc.outputText } : {}),
    status: tc.isError ? 'failed' : 'succeeded',
  }))
}

export function fromLiveTools(live: readonly ActiveToolStatus[]): NormalizedHostTool[] {
  return live.map(t => ({
    callId: t.callId,
    name: t.name,
    ...(t.inputJson !== undefined ? { inputJson: t.inputJson } : {}),
    ...(t.outputText !== undefined ? { outputText: t.outputText } : {}),
    status: !t.done ? 'running' : t.isError ? 'failed' : 'succeeded',
    ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
  }))
}

function statusIcon(status: NormalizedHostTool['status']): 'refresh' | 'check' | 'x' {
  if (status === 'running') return 'refresh'
  if (status === 'failed') return 'x'
  return 'check'
}

function statusTone(status: NormalizedHostTool['status']): 'run' | 'ok' | 'err' {
  if (status === 'running') return 'run'
  if (status === 'failed') return 'err'
  return 'ok'
}

export interface HostToolWorkBlockProps {
  tools: readonly NormalizedHostTool[]
  /** 流式运行态默认展开列表便于观察进度；历史完成态默认折叠为紧凑汇总行。 */
  defaultOpen?: boolean
  onOpenTask?: (chatId: string) => void
  onInspectProposal?: (proposalId: string) => void
}

/** 控制面工具调用工作块：复用常规 Chat `.ctool` 视觉语言，支持中文化摘要、参数/输出美化展开与快捷跳转。 */
export function HostToolWorkBlock({
  tools,
  defaultOpen = false,
  onOpenTask,
  onInspectProposal,
}: HostToolWorkBlockProps): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)

  if (tools.length === 0) return null

  const runningCount = tools.filter(t => t.status === 'running').length
  const failedCount = tools.filter(t => t.status === 'failed').length
  const overallStatus: NormalizedHostTool['status'] =
    runningCount > 0 ? 'running' : failedCount > 0 ? 'failed' : 'succeeded'
  const tone = statusTone(overallStatus)

  const copyPayload = (id: string, text: string): void => {
    void copyTextToClipboard(text)
    setCopiedId(id)
    window.setTimeout(() => {
      setCopiedId(cur => (cur === id ? null : cur))
    }, 1400)
  }

  const renderToolDetail = (tool: NormalizedHostTool): ReactNode => {
    const formattedInput = prettyJson(tool.inputJson)
    const formattedOutput = prettyJson(tool.outputText) ?? tool.outputText?.trim()
    const hasOutput = formattedOutput !== undefined && formattedOutput.length > 0

    return (
      <div className="ctool-li-detail">
        {formattedInput !== undefined ? (
          <div className="ctool-sec">
            <div className="ctool-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>参数 · {tool.name}</span>
              <button
                type="button"
                className="btn sm ghost"
                style={{ height: 18, padding: '0 5px', fontSize: 10.5 }}
                onClick={() => copyPayload(`${tool.callId}-in`, formattedInput)}
              >
                {copiedId === `${tool.callId}-in` ? '已复制' : '复制'}
              </button>
            </div>
            <pre>{formattedInput}</pre>
          </div>
        ) : null}
        {hasOutput ? (
          <div className="ctool-sec">
            <div className="ctool-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>{tool.status === 'failed' ? '错误输出' : '返回结果'}</span>
              <button
                type="button"
                className="btn sm ghost"
                style={{ height: 18, padding: '0 5px', fontSize: 10.5 }}
                onClick={() => copyPayload(`${tool.callId}-out`, formattedOutput)}
              >
                {copiedId === `${tool.callId}-out` ? '已复制' : '复制'}
              </button>
            </div>
            <pre>{formattedOutput}</pre>
          </div>
        ) : null}
      </div>
    )
  }

  // 单条工具直接用单卡呈现
  if (tools.length === 1) {
    const only = tools[0]!
    const info = describeHostTool(only)
    const formattedInput = prettyJson(only.inputJson)
    const hasDetail = formattedInput !== undefined || (only.outputText?.trim().length ?? 0) > 0
    const statusLabel =
      only.status === 'running'
        ? '执行中…'
        : only.status === 'failed'
          ? '执行失败'
          : only.durationMs !== undefined && only.durationMs >= 100
            ? `已完成 · ${(only.durationMs / 1000).toFixed(1)}s`
            : '已完成'

    return (
      <div className={`ctool${open ? ' open' : ''}`} data-testid="host-tool-work-block">
        <button
          type="button"
          className="ctool-head"
          aria-expanded={open}
          disabled={!hasDetail}
          onClick={() => setOpen(v => !v)}
        >
          <span className={`ctool-st spin-${tone}`} aria-hidden="true">
            <Icon name={statusIcon(only.status)} />
          </span>
          <span className="ckind">{info.category}</span>
          <span className="ctool-title" title={`${info.summary} (${only.name})`}>
            {info.summary}
          </span>
          {info.taskChatId && onOpenTask ? (
            <span
              role="button"
              tabIndex={0}
              className="btn sm ghost"
              style={{ height: 20, padding: '0 6px', fontSize: 11 }}
              onClick={e => {
                e.stopPropagation()
                onOpenTask(info.taskChatId!)
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  e.stopPropagation()
                  onOpenTask(info.taskChatId!)
                }
              }}
            >
              会话 ↗
            </span>
          ) : null}
          {info.proposalId && onInspectProposal ? (
            <span
              role="button"
              tabIndex={0}
              className="btn sm ghost"
              style={{ height: 20, padding: '0 6px', fontSize: 11 }}
              onClick={e => {
                e.stopPropagation()
                onInspectProposal(info.proposalId!)
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  e.stopPropagation()
                  onInspectProposal(info.proposalId!)
                }
              }}
            >
              提案 ↗
            </span>
          ) : null}
          <span className={`ctool-status${only.status === 'failed' ? ' err' : ''}`}>
            {statusLabel}
          </span>
          {hasDetail ? <Icon name="chev" className={open ? 'chev open' : 'chev'} /> : null}
        </button>
        {open && hasDetail ? <div className="ctool-body">{renderToolDetail(only)}</div> : null}
      </div>
    )
  }

  // 多条工具聚合为可展开分组卡
  const groupTitle =
    runningCount > 0
      ? `正在执行控制面工具（${tools.length - runningCount}/${tools.length}）`
      : `已调用 ${tools.length} 个控制面工具`
  const groupStatusLabel =
    runningCount > 0
      ? '执行中…'
      : failedCount > 0
        ? `${failedCount} 项失败`
        : '已完成'

  return (
    <div className={`ctool ctool-group${open ? ' open' : ''}`} data-testid="host-tool-work-block">
      <button
        type="button"
        className="ctool-head"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <span className={`ctool-st spin-${tone}`} aria-hidden="true">
          <Icon name={statusIcon(overallStatus)} />
        </span>
        <span className="ctool-title">{groupTitle}</span>
        <span className={`ctool-status${overallStatus === 'failed' ? ' err' : ''}`}>
          {groupStatusLabel}
        </span>
        <Icon name="chev" className={open ? 'chev open' : 'chev'} />
      </button>

      {open ? (
        <div className="ctool-body">
          <div className="ctool-list">
            {tools.map(tool => {
              const info = describeHostTool(tool)
              const formattedInput = prettyJson(tool.inputJson)
              const hasDetail =
                formattedInput !== undefined || (tool.outputText?.trim().length ?? 0) > 0
              const itemOpen = expandedIds[tool.callId] === true
              const itemTone = statusTone(tool.status)

              return (
                <div className="ctool-li-wrap" key={tool.callId}>
                  <button
                    type="button"
                    className={`ctool-li ctool-li-btn${itemOpen ? ' open' : ''}`}
                    disabled={!hasDetail}
                    aria-expanded={hasDetail ? itemOpen : undefined}
                    onClick={() =>
                      setExpandedIds(cur => ({ ...cur, [tool.callId]: !cur[tool.callId] }))
                    }
                  >
                    <span className={`ctool-st spin-${itemTone}`} aria-hidden="true">
                      <Icon name={statusIcon(tool.status)} />
                    </span>
                    <span className="ckind">{info.category}</span>
                    <span className="p" title={`${info.summary} (${tool.name})`} style={{ fontFamily: 'inherit' }}>
                      {info.summary}
                    </span>
                    {info.taskChatId && onOpenTask ? (
                      <span
                        role="button"
                        tabIndex={0}
                        className="btn sm ghost"
                        style={{ height: 19, padding: '0 5px', fontSize: 10.5 }}
                        onClick={e => {
                          e.stopPropagation()
                          onOpenTask(info.taskChatId!)
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            e.stopPropagation()
                            onOpenTask(info.taskChatId!)
                          }
                        }}
                      >
                        会话 ↗
                      </span>
                    ) : null}
                    {info.proposalId && onInspectProposal ? (
                      <span
                        role="button"
                        tabIndex={0}
                        className="btn sm ghost"
                        style={{ height: 19, padding: '0 5px', fontSize: 10.5 }}
                        onClick={e => {
                          e.stopPropagation()
                          onInspectProposal(info.proposalId!)
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            e.stopPropagation()
                            onInspectProposal(info.proposalId!)
                          }
                        }}
                      >
                        提案 ↗
                      </span>
                    ) : null}
                    {hasDetail ? <Icon name="chev" className={itemOpen ? 'chev open' : 'chev'} /> : null}
                  </button>
                  {itemOpen && hasDetail ? renderToolDetail(tool) : null}
                </div>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}
