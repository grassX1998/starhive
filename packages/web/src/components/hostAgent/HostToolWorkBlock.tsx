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

const CONFIRMATION_CATEGORY_LABELS: Record<string, string> = {
  decision_needed: '待拍板',
  review_result: '待验收',
  plan_approval: '方案待审',
  pr_merge: 'PR 待确认',
  ci_or_error: 'CI / 异常',
  recycle_confirm: '待回收',
}

export function describeHostTool(tool: NormalizedHostTool): ToolPresentation {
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
    case 'merge_task_local': {
      const autoArchive = input?.autoArchive === true || output?.archived === true
      const strategy = pickStr(input, 'strategy')
      const suffix = strategy ? `（${strategy}）` : ''
      return {
        category: '合并',
        summary: chatId
          ? `本地合并${autoArchive ? '并归档' : ''}任务 ${chatId}${suffix}`
          : `本地合并${autoArchive ? '并归档' : ''}任务分支`,
        ...(!autoArchive && chatId ? { taskChatId: chatId } : {}),
      }
    }
    case 'set_task_confirmation_state': {
      const state = pickStr(input, 'state')
      const rawCat = pickStr(input, 'category')
      const catLabel = rawCat !== undefined ? CONFIRMATION_CATEGORY_LABELS[rawCat] : undefined
      if (state === 'resolved') {
        return {
          category: '待确认',
          summary: chatId ? `解除任务 ${chatId} 待确认` : '解除任务待确认',
        }
      }
      if (state === 'awaiting_confirmation') {
        const label = catLabel ?? '待确认'
        return {
          category: '待确认',
          summary: chatId ? `登记任务 ${chatId} ${label}` : `登记${label}`,
          ...(chatId ? { taskChatId: chatId } : {}),
        }
      }
      return {
        category: '待确认',
        summary: chatId ? `更新任务 ${chatId} 待确认状态` : '更新任务待确认状态',
      }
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
      return { category: '定时任务', summary: '查看定时与事件任务配置' }
    case 'upsert_cron': {
      const name = pickStr(input, 'name')
      return { category: '定时任务', summary: name ? `配置定时任务「${name}」` : '配置定时任务' }
    }
    case 'toggle_cron':
      return {
        category: '定时任务',
        summary: input?.enabled === false ? '暂停定时任务' : '启用定时任务',
      }
    case 'delete_cron':
      return { category: '定时任务', summary: '删除定时任务' }
    case 'run_cron_now':
      return { category: '定时任务', summary: '立即运行一次定时任务' }
    case 'memory_list': {
      const scope = pickStr(input, 'scope')
      const proj = pickStr(input, 'projectPath')
      if (proj) return { category: '记忆', summary: `浏览项目「${basename(proj)}」记忆目录` }
      if (scope === 'global') return { category: '记忆', summary: '浏览全局记忆目录' }
      if (scope === 'bot') return { category: '记忆', summary: '浏览 Bot 记忆目录' }
      if (scope === 'project') return { category: '记忆', summary: '浏览项目记忆目录' }
      return { category: '记忆', summary: '浏览长期记忆目录' }
    }
    case 'memory_read': {
      const uri = pickStr(input, 'uri')
      const slug = uri ? (uri.split('/').pop() ?? uri) : undefined
      return {
        category: '记忆',
        summary: slug ? `查阅记忆 ${slug}` : '查阅长期记忆',
      }
    }
    case 'memory_note': {
      const hint = pickStr(input, 'topicHint')
      const isExplicit = input?.explicit === true
      const prefix = isExplicit ? '记录显式笔记' : '记录笔记'
      return {
        category: '记忆',
        summary: hint ? `${prefix}（${hint}）` : prefix,
      }
    }
    case 'memory_forget': {
      const uri = pickStr(input, 'uri')
      const keyword = pickStr(input, 'keyword')
      const slug = uri ? (uri.split('/').pop() ?? uri) : undefined
      return {
        category: '记忆',
        summary: slug
          ? `遗忘记忆 ${slug}`
          : keyword
            ? `遗忘记忆「${keyword}」`
            : '遗忘长期记忆',
      }
    }
    case 'compress_history':
      return { category: '压缩', summary: '折叠早期对话阶段摘要' }
    case 'search_history': {
      const q = pickStr(input, 'query')
      return { category: '检索', summary: q ? `检索历史记录「${q}」` : '检索历史记录' }
    }
    case 'list_projects':
      return { category: '项目', summary: '查询托管项目列表' }
    case 'register_project': {
      const proj = pickStr(input, 'projectPath')
      const name = pickStr(input, 'name') ?? (proj ? basename(proj) : undefined)
      return { category: '项目', summary: name ? `注册托管项目「${name}」` : '注册托管项目' }
    }
    case 'list_skill_sources':
      return { category: '技能', summary: '查看 Skills 订阅源列表' }
    case 'upsert_skill_source': {
      const label = pickStr(input, 'name') ?? pickStr(input, 'id')
      return { category: '技能', summary: label ? `配置 Skills 订阅源「${label}」` : '配置 Skills 订阅源' }
    }
    case 'sync_skill_source': {
      const sourceId = pickStr(input, 'sourceId')
      return { category: '技能', summary: sourceId ? `同步 Skills 订阅源 ${sourceId}` : '同步 Skills 订阅源' }
    }
    case 'delete_skill_source': {
      const sourceId = pickStr(input, 'sourceId')
      return { category: '技能', summary: sourceId ? `删除 Skills 订阅源 ${sourceId}` : '删除 Skills 订阅源' }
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
  /** 流式运行态默认展开多条工具列表便于观察进度；单条工具与各条工具的参数/返回 JSON 详情始终默认折叠。 */
  defaultOpen?: boolean
  /** 当前活跃任务集合（传入后仅对仍活跃的任务显示「会话 ↗」快捷跳转，避免跳转已归档任务）。 */
  activeTaskIds?: ReadonlySet<string>
  /** 同条回复中独立渲染为委派/派发卡片的工具数量，用于消除与顶部工具计数的割裂感。 */
  delegatedCount?: number
  onOpenTask?: (chatId: string) => void
  onInspectProposal?: (proposalId: string) => void
}

/** 控制面工具调用工作块：复用常规 Chat `.ctool` 视觉语言，支持中文化摘要、参数/输出美化展开与快捷跳转。 */
export function HostToolWorkBlock({
  tools,
  defaultOpen = false,
  activeTaskIds,
  delegatedCount = 0,
  onOpenTask,
  onInspectProposal,
}: HostToolWorkBlockProps): ReactNode {
  const [groupOpen, setGroupOpen] = useState(defaultOpen)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)

  if (tools.length === 0) return null

  const canOpenTask = (chatId: string | undefined): chatId is string =>
    chatId !== undefined &&
    onOpenTask !== undefined &&
    (activeTaskIds === undefined || activeTaskIds.has(chatId))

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

  // 单条工具直接用单卡呈现（参数/返回 JSON 详情默认始终折叠，点击后按 callId 独立展开）
  if (tools.length === 1) {
    const only = tools[0]!
    const info = describeHostTool(only)
    const formattedInput = prettyJson(only.inputJson)
    const hasDetail = formattedInput !== undefined || (only.outputText?.trim().length ?? 0) > 0
    const detailOpen = expandedIds[only.callId] === true
    const statusLabel =
      only.status === 'running'
        ? '执行中…'
        : only.status === 'failed'
          ? '执行失败'
          : only.durationMs !== undefined && only.durationMs >= 100
            ? `已完成 · ${(only.durationMs / 1000).toFixed(1)}s`
            : '已完成'

    return (
      <div className={`ctool${detailOpen ? ' open' : ''}`} data-testid="host-tool-work-block">
        <button
          type="button"
          className="ctool-head"
          aria-expanded={detailOpen}
          disabled={!hasDetail}
          onClick={() =>
            setExpandedIds(cur => ({ ...cur, [only.callId]: !cur[only.callId] }))
          }
        >
          <span className={`ctool-st spin-${tone}`} aria-hidden="true">
            <Icon name={statusIcon(only.status)} />
          </span>
          <span className="ckind">{info.category}</span>
          <span className="ctool-title" title={`${info.summary} (${only.name})`}>
            {info.summary}
          </span>
          {canOpenTask(info.taskChatId) ? (
            <span
              role="button"
              tabIndex={0}
              className="btn sm ghost"
              style={{ height: 20, padding: '0 6px', fontSize: 11 }}
              onClick={e => {
                e.stopPropagation()
                onOpenTask!(info.taskChatId!)
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  e.stopPropagation()
                  onOpenTask!(info.taskChatId!)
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
          {hasDetail ? <Icon name="chev" className={detailOpen ? 'chev open' : 'chev'} /> : null}
        </button>
        {detailOpen && hasDetail ? <div className="ctool-body">{renderToolDetail(only)}</div> : null}
      </div>
    )
  }

  // 多条工具聚合为可展开分组卡
  const delegatedSuffix = delegatedCount > 0 ? ` · 另含 ${delegatedCount} 项派发` : ''
  const groupTitle =
    runningCount > 0
      ? `正在执行控制面工具（${tools.length - runningCount}/${tools.length}）${delegatedSuffix}`
      : `已调用 ${tools.length} 个控制面工具${delegatedSuffix}`
  const groupStatusLabel =
    runningCount > 0
      ? '执行中…'
      : failedCount > 0
        ? `${failedCount} 项失败`
        : '已完成'

  return (
    <div className={`ctool ctool-group${groupOpen ? ' open' : ''}`} data-testid="host-tool-work-block">
      <button
        type="button"
        className="ctool-head"
        aria-expanded={groupOpen}
        onClick={() => setGroupOpen(v => !v)}
      >
        <span className={`ctool-st spin-${tone}`} aria-hidden="true">
          <Icon name={statusIcon(overallStatus)} />
        </span>
        <span className="ctool-title">{groupTitle}</span>
        <span className={`ctool-status${overallStatus === 'failed' ? ' err' : ''}`}>
          {groupStatusLabel}
        </span>
        <Icon name="chev" className={groupOpen ? 'chev open' : 'chev'} />
      </button>

      {groupOpen ? (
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
                    {canOpenTask(info.taskChatId) ? (
                      <span
                        role="button"
                        tabIndex={0}
                        className="btn sm ghost"
                        style={{ height: 19, padding: '0 5px', fontSize: 10.5 }}
                        onClick={e => {
                          e.stopPropagation()
                          onOpenTask!(info.taskChatId!)
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            e.stopPropagation()
                            onOpenTask!(info.taskChatId!)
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
