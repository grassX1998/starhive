import { NON_SUBAGENT_TOOL_NAMES, type ChatToolDetail } from '@starhive/protocol'

import { CHAT_UI } from '../../copy'
import type { ChatToolItem, SubagentActivityStats } from '../../state/chat/types'
import { isExplicitTaskDelegationToolName } from './delegationTool'
import { isSendMessageToolName } from './sendMessageTool'
import { isStepsToolName } from './stepsTool'

export type { SubagentActivityStats }

/**
 * 工具卡类型：本期协议只有 name / summary / status / input / output，
 * 这里按工具名推断；协议给出 `kind` 后由 ToolCard 的可选属性直接覆盖。
 */
export type ToolCardKind =
  | 'shell'
  | 'read'
  | 'search'
  | 'agent'
  | 'delegation'
  | 'web'
  | 'write'
  | 'message'
  | 'steps'
  | 'other'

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
const NON_SUBAGENT_NAMES = NON_SUBAGENT_TOOL_NAMES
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
    case 'message':
      return 'message'
    case 'steps':
      return 'steps'
    default:
      return undefined
  }
}

export type ToolDetailLine = {
  label?: string
  text: string
  /** 该行内容是否为文件路径（展示层按 cwd/home 缩短并优先保留文件名）。 */
  isPath?: boolean
  added?: number
  removed?: number
}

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
    const hasStat =
      'added' in detail && 'removed' in detail && detail.added !== undefined && detail.removed !== undefined
    return [
      {
        label: kind === 'read' ? CHAT_UI.toolRead : CHAT_UI.toolDetailFile,
        text: detail.path,
        isPath: true,
        ...(hasStat ? { added: detail.added, removed: detail.removed } : {}),
      },
    ]
  }
  return undefined
}

/** 按工具名推断展示类型；summary 只用于兜底识别命令。 */
export function inferToolKind(name: string, summary = ''): ToolCardKind {
  if (isSendMessageToolName(name)) return 'message'
  if (isStepsToolName(name)) return 'steps'
  if (isExplicitTaskDelegationToolName(name)) return 'delegation'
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

const REDUNDANT_SUBAGENT_PREFIX_RE = /^(?:子代理\s*[:：]\s*|委派子任务\s*[:：]?\s*)+/
const GENERIC_SUBAGENT_PLACEHOLDERS = new Set([
  '',
  '子代理',
  '子代理任务',
  '委派子任务',
  'invoke_subagent',
  'subagent',
  'agent',
  'task',
])

export function stripSubagentTitlePrefix(raw: string): string {
  return raw.trim().replace(REDUNDANT_SUBAGENT_PREFIX_RE, '').trim()
}

export function isGenericSubagentTitle(raw: string | undefined): boolean {
  if (raw === undefined) return true
  return GENERIC_SUBAGENT_PLACEHOLDERS.has(stripSubagentTitlePrefix(raw).toLowerCase())
}

function firstLineSnippet(text: string | undefined, maxLen = 60): string | undefined {
  if (text === undefined) return undefined
  const line = text
    .split(/\r?\n/)
    .map(item => item.trim().replace(/^#{1,6}\s+/, '').trim())
    .find(item => item.length > 0 && !/^(?:<!--|-->|```|<\/?[a-z_][a-z0-9_-]*>)/i.test(item))
  if (line === undefined || isGenericSubagentTitle(line)) return undefined
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line
}

/**
 * 子代理展示标题：
 * - 无论是否存在 `subagentType`，均剥离冗余的「子代理：」/「委派子任务」前缀；
 * - 命中泛化占位文案时依次回退到 `detail.description` / `input` 角色或首行指令 / 短 `childRef`；
 * - 存在 `subagentType` 时输出 `<subagentType>：<任务描述>`。
 */
export function subagentDisplayTitle(
  item: Pick<ChatToolItem, 'summary' | 'detail' | 'input'> & { childRef?: string },
): SubagentDisplayTitle {
  const subagentType = subagentTypeOf(item)
  const detailDesc =
    item.detail !== undefined && 'description' in item.detail
      ? stripSubagentTitlePrefix(item.detail.description)
      : ''
  const strippedSummary = stripSubagentTitlePrefix(item.summary)
  const inputRole = readInputField(item.input, ['Role', 'role', 'title', 'Title', 'description', 'Description'])
  const inputPrompt = firstLineSnippet(
    readInputField(item.input, ['Prompt', 'prompt', 'instruction', 'Instruction']),
  )

  const candidates = [detailDesc, strippedSummary, inputRole, inputPrompt]
  let description = candidates.find(val => val !== undefined && !isGenericSubagentTitle(val)) ?? ''

  if (subagentType !== undefined) {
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
    return {
      subagentType,
      description: description.length > 0 ? description : subagentType,
      fullTitle,
    }
  }

  if (description.length === 0) {
    description =
      item.childRef !== undefined && item.childRef.trim().length > 0
        ? `子会话 ${item.childRef.trim().slice(0, 8)}`
        : strippedSummary.length > 0
          ? strippedSummary
          : '子代理任务'
  }
  return { description, fullTitle: description }
}

/** 紧凑耗时格式化（如 `12s` / `1m24s` / `1h05m`），供子代理状态条与右侧面板共用。 */
export function formatCompactDurationMs(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return ''
  const totalSec = Math.max(0, Math.round(durationMs / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) return `${totalMin}m${totalSec % 60}s`
  const hours = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  return `${hours}h${String(mins).padStart(2, '0')}m`
}

/** 计算工具项当前有效耗时（运行中按 startedAt 实时累加，终态取协议 durationMs）。 */
export function effectiveToolDurationMs(
  item: Pick<ChatToolItem, 'status' | 'durationMs' | 'startedAt'>,
  nowMs: number,
): number | undefined {
  const active = item.status === 'running' || item.status === 'started'
  if (active) {
    if (item.startedAt !== undefined) return Math.max(0, nowMs - item.startedAt)
    return item.durationMs
  }
  return item.durationMs
}

/** 从嵌套子工具调用与父工具 detail.stepCount 中汇总子代理执行步数与当前/最近动作。 */
export function summarizeSubagentChildren(
  children: readonly ChatToolItem[],
  parentDetail?: ChatToolDetail,
): SubagentActivityStats {
  let activeToolSummary: string | undefined
  let lastToolSummary: string | undefined
  for (const child of children) {
    const summary = child.summary.trim()
    if (summary.length > 0) {
      lastToolSummary = summary
      if (child.status === 'running' || child.status === 'started') {
        activeToolSummary = summary
      }
    }
  }
  const detailStepCount =
    parentDetail !== undefined && 'stepCount' in parentDetail && typeof parentDetail.stepCount === 'number'
      ? parentDetail.stepCount
      : 0
  return {
    stepCount: Math.max(detailStepCount, children.length),
    ...(activeToolSummary !== undefined ? { activeToolSummary } : {}),
    ...(lastToolSummary !== undefined ? { lastToolSummary } : {}),
  }
}

export interface GroupedSubagentEntry {
  item: ChatToolItem
  runs: number
  toolIds: string[]
}

/** 按 childRef 合并同一子会话的多次派发/唤醒记录（保留活跃态或最新一次，统计执行轮次与全部 toolId）。 */
export function groupSubagentsByChildRef(
  items: readonly ChatToolItem[],
): GroupedSubagentEntry[] {
  const result: GroupedSubagentEntry[] = []
  const byChildRef = new Map<string, number>()
  for (const item of items) {
    if (item.childRef === undefined) {
      result.push({ item, runs: 1, toolIds: [item.toolId] })
      continue
    }
    const existingIdx = byChildRef.get(item.childRef)
    if (existingIdx === undefined) {
      byChildRef.set(item.childRef, result.length)
      result.push({ item, runs: 1, toolIds: [item.toolId] })
      continue
    }
    const existing = result[existingIdx]!
    const existingActive = existing.item.status === 'running' || existing.item.status === 'started'
    const nextActive = item.status === 'running' || item.status === 'started'
    const chosen = nextActive || !existingActive ? item : existing.item
    existing.item = chosen
    existing.runs += 1
    if (!existing.toolIds.includes(item.toolId)) existing.toolIds.push(item.toolId)
  }
  return result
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

const FILE_SUMMARY_RE = /^(读取文件|写入文件|修改文件|读取|写入|修改|编辑)\s+(.+)$/

function trimTrailingSlashes(path: string): string {
  if (path === '/') return '/'
  return path.replace(/\/+$/, '')
}

function expandLeadingTilde(path: string, home: string | undefined): string {
  if (home === undefined || home === '') return path
  const normalizedHome = trimTrailingSlashes(home)
  if (path === '~') return normalizedHome
  if (path.startsWith('~/')) return `${normalizedHome}/${path.slice(2)}`
  return path
}

/** 拆解「读取文件 /path/to/file.ts」这类摘要中的动作前缀与路径。 */
export function splitToolSummaryPath(summary: string): { prefix: string; path: string } | null {
  const match = FILE_SUMMARY_RE.exec(summary.trim())
  if (match?.[1] === undefined || match[2] === undefined) return null
  const path = match[2].trim()
  if (path === '') return null
  return { prefix: match[1], path }
}

/** 提取读/写/改文件类工具的纯文件路径（不拼接 diff 统计）；非文件工具返回 undefined。 */
export function toolFilePath(
  item: Pick<ChatToolItem, 'summary' | 'input' | 'detail'>,
  kind: ToolCardKind,
  v3: boolean,
): string | undefined {
  if (kind !== 'read' && kind !== 'write') return undefined
  if (v3 && item.detail !== undefined && 'path' in item.detail) {
    const detailPath = item.detail.path.trim()
    if (detailPath !== '') return detailPath
  }
  const fromField = readInputField(item.input, [
    'file_path',
    'path',
    'Path',
    'TargetFile',
    'AbsolutePath',
    'DirectoryPath',
  ])
  if (fromField !== undefined) return fromField
  const fromSummary = splitToolSummaryPath(item.summary)
  if (fromSummary !== null) return fromSummary.path
  return undefined
}

/**
 * 把绝对文件路径缩短为更易读的展示路径：
 * 1) 位于当前项目/会话 cwd 下时去掉项目前缀，只保留相对路径；
 * 2) 否则若位于设备 home 下则替换为 `~/`；
 * 3) 其他路径原样返回。
 */
export function shortenDisplayPath(rawPath: string, basePath?: string, homePath?: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '') return rawPath
  const normalizedHome =
    homePath !== undefined && homePath.trim() !== '' ? trimTrailingSlashes(homePath.trim()) : undefined
  const normalizedBase =
    basePath !== undefined && basePath.trim() !== ''
      ? trimTrailingSlashes(expandLeadingTilde(basePath.trim(), normalizedHome))
      : undefined

  if (normalizedBase !== undefined && normalizedBase !== '/') {
    if (trimmed === normalizedBase) return '.'
    if (trimmed.startsWith(`${normalizedBase}/`)) {
      return trimmed.slice(normalizedBase.length + 1)
    }
  }
  if (normalizedHome !== undefined && normalizedHome !== '/') {
    if (trimmed === normalizedHome) return '~'
    if (trimmed.startsWith(`${normalizedHome}/`)) {
      return `~/${trimmed.slice(normalizedHome.length + 1)}`
    }
  }
  return trimmed
}

/**
 * 把展示路径拆成 `dir`（可优先省略）与 `name`（尽量完整保留）；
 * 没有上级目录（例如 `App.tsx`、`/etc`、`.`、`~`）或为 URL 时返回 null。
 */
export function splitDisplayPath(displayPath: string): { dir: string; name: string } | null {
  if (displayPath === '' || /^[a-z][a-z0-9+.-]*:\/\//i.test(displayPath)) return null
  const withoutTrailing = displayPath.replace(/\/+$/, '')
  if (withoutTrailing === '') return null
  const lastSlash = withoutTrailing.lastIndexOf('/')
  if (lastSlash <= 0) return null
  const dir = withoutTrailing.slice(0, lastSlash)
  const name = displayPath.slice(lastSlash + 1)
  if (dir === '' || name === '') return null
  return { dir, name }
}

/** 把工具里的相对路径或 `~/` 路径解析为设备上的完整路径，供编辑器打开文件。 */
export function resolveToolFilePath(rawPath: string, basePath?: string, homePath?: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '') return trimmed
  if (trimmed.startsWith('/')) return trimmed
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    return expandLeadingTilde(trimmed, homePath?.trim())
  }
  if (basePath !== undefined && basePath.trim() !== '') {
    const normalizedBase = trimTrailingSlashes(expandLeadingTilde(basePath.trim(), homePath?.trim()))
    const relative = trimmed.replace(/^\.\//, '')
    return normalizedBase === '/' ? `/${relative}` : `${normalizedBase}/${relative}`
  }
  return trimmed
}
