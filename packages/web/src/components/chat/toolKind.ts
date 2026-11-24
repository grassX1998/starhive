import type { ChatToolDetail } from '@starhive/protocol'

import { CHAT_UI } from '../../copy'
import type { ChatToolItem } from '../../state/chatStore'

/**
 * 工具卡类型：本期协议只有 name / summary / status / input / output，
 * 这里按工具名推断；协议给出 `kind` 后由 ToolCard 的可选属性直接覆盖。
 */
export type ToolCardKind = 'shell' | 'read' | 'search' | 'agent' | 'web' | 'write' | 'other'

const SHELL_NAMES = ['bash', 'shell', 'sh', 'zsh', 'command', 'exec', 'terminal', 'run', 'powershell', 'cmd']
const READ_NAMES = ['read', 'readfile', 'view', 'cat', 'open', 'file_read', 'notebookread']
const SEARCH_NAMES = ['grep', 'search', 'glob', 'find', 'ripgrep', 'list', 'ls', 'codebase_search']
const AGENT_NAMES = ['agent', 'subagent', 'delegate']
const EXACT_AGENT_NAMES = new Set([
  'task',
  'agent',
  'subagent',
  'invoke_subagent',
  'dispatch_agent',
  'spawn_agent',
  'run_subagent',
  'delegate',
  'delegate_task',
])
const NON_SUBAGENT_NAMES = new Set([
  'manage_task',
  'manage_subagents',
  'define_subagent',
  'taskoutput',
  'task_output',
  'taskstop',
  'task_stop',
  'tasklist',
  'task_list',
  'taskget',
  'task_get',
  'taskcreate',
  'task_create',
  'taskupdate',
  'task_update',
])
const WEB_NAMES = ['web', 'webfetch', 'fetch', 'browse', 'http']
const WRITE_NAMES = ['write', 'edit', 'multiedit', 'apply_patch', 'patch', 'notebookedit', 'create']

function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]/g, '')
}

function matches(name: string, candidates: readonly string[]): boolean {
  return candidates.some(candidate => name === candidate || name.endsWith(candidate) || name.startsWith(candidate))
}

/**
 * chat.v3 tool_call.kind → 展示类型。协议 kind 优先；返回 undefined 时退回按工具名推断。
 */
export function protocolToolKind(kind: string | undefined): ToolCardKind | undefined {
  switch (kind) {
    case 'shell':
      return 'shell'
    case 'read':
      return 'read'
    case 'search':
      return 'search'
    case 'web':
      return 'web'
    case 'edit':
    case 'write':
      return 'write'
    case 'task':
    case 'agent':
      return 'agent'
    default:
      return undefined
  }
}

export type ToolDetailLine = { label?: string; text: string }

/** chat.v3 tool_call.detail → 工具卡里的结构化详情行。 */
export function toolDetailLines(
  kind: string | undefined,
  detail: ChatToolDetail | undefined,
): ToolDetailLine[] | undefined {
  if (detail === undefined) return undefined
  if ('command' in detail) {
    return [
      { label: CHAT_UI.toolDetailCommand, text: detail.command },
      ...(detail.cwd === undefined ? [] : [{ text: detail.cwd }]),
    ]
  }
  if ('pattern' in detail) {
    return [
      {
        label: CHAT_UI.toolSearch,
        text: detail.matches === undefined ? detail.pattern : `${detail.pattern} · ${detail.matches} 处`,
      },
    ]
  }
  if ('url' in detail) return [{ label: CHAT_UI.toolDetailWeb, text: detail.url }]
  if ('description' in detail) {
    return [
      {
        label: CHAT_UI.toolAgent,
        text:
          detail.subagentType === undefined
            ? detail.description
            : `${detail.subagentType} · ${detail.description}`,
      },
    ]
  }
  if ('path' in detail) {
    const stat =
      'added' in detail && 'removed' in detail && detail.added !== undefined && detail.removed !== undefined
        ? ` +${detail.added} -${detail.removed}`
        : ''
    return [
      {
        label: kind === 'read' ? CHAT_UI.toolRead : CHAT_UI.toolDetailFile,
        text: `${detail.path}${stat}`,
      },
    ]
  }
  return undefined
}

/** 按工具名推断展示类型；summary 只用于兜底识别命令。 */
export function inferToolKind(name: string, summary = ''): ToolCardKind {
  const normalized = normalize(name)
  if (normalized !== '') {
    if (NON_SUBAGENT_NAMES.has(normalized)) return 'other'
    if (matches(normalized, SHELL_NAMES)) return 'shell'
    if (matches(normalized, READ_NAMES)) return 'read'
    if (matches(normalized, SEARCH_NAMES)) return 'search'
    if (EXACT_AGENT_NAMES.has(normalized) || matches(normalized, AGENT_NAMES)) return 'agent'
    if (matches(normalized, WEB_NAMES)) return 'web'
    if (matches(normalized, WRITE_NAMES)) return 'write'
  }
  const lowered = summary.toLowerCase()
  if (/^(?:运行命令|(?:run command|execute)\b)/.test(lowered)) return 'shell'
  if (/^(?:读取|(?:read|view)\b)/.test(lowered)) return 'read'
  if (/^(?:搜索|查找|(?:search|grep|glob)\b)/.test(lowered)) return 'search'
  if (/^(?:写入|修改|更新|编辑|删除|(?:write|edit|update)\b)/.test(lowered)) return 'write'
  return 'other'
}

/** 从 JSON 形式的 input 里取第一个存在的字符串字段；不是 JSON 时返回 undefined。 */
export function readInputField(input: string | undefined, keys: readonly string[]): string | undefined {
  if (input === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  for (const key of keys) {
    const value = (parsed as Record<string, unknown>)[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (Array.isArray(value)) {
      const parts = value.filter((entry): entry is string => typeof entry === 'string')
      if (parts.length > 0) return parts.join(' ')
    }
  }
  return undefined
}

/** 命令卡的命令行：优先取参数里的 command，其次把纯文本参数当作命令。 */
export function toolCommand(item: Pick<ChatToolItem, 'summary' | 'input'>): string | undefined {
  const fromInput = readInputField(item.input, ['command', 'CommandLine', 'cmd', 'script'])
  if (fromInput !== undefined) return fromInput
  const input = item.input?.trim()
  if (input !== undefined && input !== '' && !input.startsWith('{') && !input.startsWith('[')) return input
  const fromSummary = /^(?:运行命令|run command|execute)\s+(.+)$/i.exec(item.summary.trim())
  return fromSummary?.[1]
}

/** 读文件 / 搜索卡的目标（路径、模式或查询词）。 */
export function toolTarget(item: Pick<ChatToolItem, 'summary' | 'input'>): string {
  const fromField = readInputField(item.input, [
    'file_path',
    'path',
    'Path',
    'TargetFile',
    'AbsolutePath',
    'DirectoryPath',
    'pattern',
    'Pattern',
    'query',
    'Query',
    'glob',
    'url',
  ])
  if (fromField !== undefined) return fromField
  const input = item.input?.trim()
  if (input !== undefined && input !== '' && !input.startsWith('{') && !input.startsWith('[')) return input
  return item.summary
}

/** 提取子代理的类型名（如 fixer、debugger、explorer）：优先取协议 detail.subagentType，其次从 JSON input 兜底。 */
export function subagentTypeOf(item: Pick<ChatToolItem, 'detail' | 'input'>): string | undefined {
  if (item.detail !== undefined && 'subagentType' in item.detail) {
    const fromDetail = item.detail.subagentType?.trim()
    if (fromDetail !== undefined && fromDetail.length > 0) return fromDetail
  }
  return readInputField(item.input, ['subagent_type', 'subagentType', 'agent', 'TypeName'])
}

export interface SubagentDisplayTitle {
  subagentType?: string
  description: string
  fullTitle: string
}

/**
 * 子代理展示标题：有 subagentType 时用 `<subagentType>：<任务描述>` 替代泛化的「子代理：」/「委派子任务」前缀；
 * 没有 subagentType 时保持原有 summary 不变。
 */
export function subagentDisplayTitle(
  item: Pick<ChatToolItem, 'summary' | 'detail' | 'input'>,
): SubagentDisplayTitle {
  const subagentType = subagentTypeOf(item)
  if (subagentType === undefined) {
    return { description: item.summary, fullTitle: item.summary }
  }
  const detailDesc =
    item.detail !== undefined && 'description' in item.detail ? item.detail.description.trim() : ''
  const rawSummary = item.summary.trim()
  const strippedSummary = rawSummary.replace(/^(?:子代理\s*[:：]\s*|委派子任务\s+)/, '').trim()
  let description =
    detailDesc.length > 0 && detailDesc !== '子代理任务'
      ? detailDesc
      : strippedSummary.length > 0 && strippedSummary !== '子代理' && strippedSummary !== '委派子任务'
        ? strippedSummary
        : ''
  const lowerType = subagentType.toLowerCase()
  if (description.toLowerCase().startsWith(lowerType)) {
    const rest = description.slice(subagentType.length)
    if (/^\s*[:：·-]\s*/.test(rest)) {
      description = rest.replace(/^\s*[:：·-]\s*/, '').trim()
    } else if (rest.trim() === '') {
      description = ''
    }
  }
  const fullTitle = description.length > 0 ? `${subagentType}：${description}` : subagentType
  return { subagentType, description: description.length > 0 ? description : subagentType, fullTitle }
}

/** 从工具输出或摘要里解析退出码；没有时返回 undefined（界面不显示耗时/退出码）。 */
export function parseExitCode(...texts: readonly (string | undefined)[]): number | undefined {
  for (const text of texts) {
    if (text === undefined) continue
    const match = /(?:exit\s*code|退出码)\s*[:：]?\s*(-?\d+)/i.exec(text) ?? /\bexit(?:ed)?\s+(?:with\s+)?(?:code\s+)?(-?\d+)\b/i.exec(text)
    if (match?.[1] !== undefined) return Number(match[1])
  }
  return undefined
}
