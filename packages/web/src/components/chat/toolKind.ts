import type { ChatToolItem } from '../../state/chatStore'

/**
 * 工具卡类型：本期协议只有 name / summary / status / input / output，
 * 这里按工具名推断；协议给出 `kind` 后由 ToolCard 的可选属性直接覆盖。
 */
export type ToolCardKind = 'shell' | 'read' | 'search' | 'agent' | 'web' | 'write' | 'other'

const SHELL_NAMES = ['bash', 'shell', 'sh', 'zsh', 'command', 'exec', 'terminal', 'run', 'powershell', 'cmd']
const READ_NAMES = ['read', 'readfile', 'view', 'cat', 'open', 'file_read', 'notebookread']
const SEARCH_NAMES = ['grep', 'search', 'glob', 'find', 'ripgrep', 'list', 'ls', 'codebase_search']
const AGENT_NAMES = ['agent', 'task', 'subagent', 'delegate']
const WEB_NAMES = ['web', 'webfetch', 'fetch', 'browse', 'http']
const WRITE_NAMES = ['write', 'edit', 'multiedit', 'apply_patch', 'patch', 'notebookedit', 'create']

function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]/g, '')
}

function matches(name: string, candidates: readonly string[]): boolean {
  return candidates.some(candidate => name === candidate || name.endsWith(candidate) || name.startsWith(candidate))
}

/** 按工具名推断展示类型；summary 只用于兜底识别命令。 */
export function inferToolKind(name: string, summary = ''): ToolCardKind {
  const normalized = normalize(name)
  if (normalized !== '') {
    if (matches(normalized, SHELL_NAMES)) return 'shell'
    if (matches(normalized, READ_NAMES)) return 'read'
    if (matches(normalized, SEARCH_NAMES)) return 'search'
    if (matches(normalized, AGENT_NAMES)) return 'agent'
    if (matches(normalized, WEB_NAMES)) return 'web'
    if (matches(normalized, WRITE_NAMES)) return 'write'
  }
  const lowered = summary.toLowerCase()
  if (/^(运行命令|run command|execute)\b/.test(lowered)) return 'shell'
  if (/^(读取|read|view)\b/.test(lowered)) return 'read'
  if (/^(搜索|查找|search|grep|glob)\b/.test(lowered)) return 'search'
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
  const fromInput = readInputField(item.input, ['command', 'cmd', 'script'])
  if (fromInput !== undefined) return fromInput
  const input = item.input?.trim()
  if (input !== undefined && input !== '' && !input.startsWith('{') && !input.startsWith('[')) return input
  const fromSummary = /^(?:运行命令|run command|execute)\s+(.+)$/i.exec(item.summary.trim())
  return fromSummary?.[1]
}

/** 读文件 / 搜索卡的目标（路径、模式或查询词）。 */
export function toolTarget(item: Pick<ChatToolItem, 'summary' | 'input'>): string {
  const fromField = readInputField(item.input, ['file_path', 'path', 'pattern', 'query', 'glob', 'url'])
  if (fromField !== undefined) return fromField
  const input = item.input?.trim()
  if (input !== undefined && input !== '' && !input.startsWith('{') && !input.startsWith('[')) return input
  return item.summary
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
