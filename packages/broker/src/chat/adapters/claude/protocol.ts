import type {
  ChatApprovalKind,
  ChatCatalogMcp,
  ChatQuestion,
  ChatTodoItem,
  ChatToolDetail,
} from '@starhive/protocol'

import type { SendPayload } from '../../contracts.js'
import { buildUnifiedDiff, splitDiffLines } from '../shared/diff.js'
import {
  errorMessage,
  isRecord,
  nonNegativeInt,
  nonNegativeNumber,
  positiveInt,
  previewText as sharedPreviewText,
  stringArray,
  stringField,
  truncate as sharedTruncate,
} from '../shared/parse.js'

export const TOOL_DETAIL_TEXT_LIMIT = 4_000
export const QUEUE_PREVIEW_LIMIT = 500
export const QUESTION_TEXT_LIMIT = 4_000

export {
  errorMessage,
  isRecord as isObject,
  nonNegativeInt,
  nonNegativeNumber,
  positiveInt,
  stringArray,
  stringField,
}

export interface ApprovalDescription {
  kind: ChatApprovalKind
  summary: string
  target?: string
  command?: string
}

export interface ToolDetail {
  kind?: string
  detail?: ChatToolDetail
}

export type BuiltQuestions =
  | { questions: ChatQuestion[]; questionEntries: Array<{ key: string; text: string }> }
  | { error: string }

export function truncate(text: string, limit: number): string {
  return sharedTruncate(text, limit, 'newline-ellipsis')
}

export function previewText(text: string): string {
  return sharedPreviewText(text, QUEUE_PREVIEW_LIMIT, 'clip')
}

export function controlResponseFrame(
  requestId: string,
  response: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response },
  }
}

function isSendMessageTool(name: string): boolean {
  return (
    name === 'SendMessage' ||
    name === 'send_message' ||
    name === 'send_to_subtask' ||
    name.endsWith('__send_to_subtask') ||
    name.endsWith('__send_message')
  )
}

/** 把工具名与输入映射成 v3 的 kind / detail（必须符合 chatToolDetailSchema）。 */
export function describeTool(name: string, input: Record<string, unknown>): ToolDetail {
  const path = stringField(input, 'file_path') ?? stringField(input, 'notebook_path')
  if (name === 'Bash') {
    const command = stringField(input, 'command')
    if (command === undefined) return { kind: 'shell' }
    const cwd = stringField(input, 'cwd')
    return {
      kind: 'shell',
      detail: {
        command: truncate(command, TOOL_DETAIL_TEXT_LIMIT),
        ...(cwd !== undefined ? { cwd } : {}),
      },
    }
  }
  if (name === 'Read') {
    return path !== undefined ? { kind: 'read', detail: { path } } : { kind: 'read' }
  }
  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
    const kind = name === 'Write' ? 'write' : 'edit'
    if (path === undefined) return { kind }
    const diff = computeFileDiff(name, input)
    return {
      kind,
      detail: {
        path,
        ...(diff !== undefined ? { added: diff.added, removed: diff.removed } : {}),
      },
    }
  }
  if (name === 'Grep' || name === 'Glob') {
    const pattern = stringField(input, 'pattern')
    return pattern !== undefined
      ? { kind: 'search', detail: { pattern: truncate(pattern, TOOL_DETAIL_TEXT_LIMIT) } }
      : { kind: 'search' }
  }
  if (name === 'WebSearch') {
    const query = stringField(input, 'query')
    return query !== undefined
      ? { kind: 'search', detail: { pattern: truncate(query, TOOL_DETAIL_TEXT_LIMIT) } }
      : { kind: 'search' }
  }
  if (name === 'WebFetch') {
    const url = stringField(input, 'url')
    return url !== undefined
      ? { kind: 'web', detail: { url: url.slice(0, 4_096) } }
      : { kind: 'web' }
  }
  if (isSendMessageTool(name)) {
    return { kind: 'message' }
  }
  if (name === 'Task' || name === 'Agent') {
    const description = stringField(input, 'description')
    if (description === undefined) return { kind: 'task' }
    const subagentType = stringField(input, 'subagent_type') ?? stringField(input, 'subagentType')
    return {
      kind: 'task',
      detail: {
        description: truncate(description, TOOL_DETAIL_TEXT_LIMIT),
        ...(subagentType !== undefined && subagentType.length <= 128 ? { subagentType } : {}),
      },
    }
  }
  return {}
}

export function parentToolUseId(frame: Record<string, unknown>): string | undefined {
  const value = frame['parent_tool_use_id']
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return undefined
  return value
}

export function blockIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

export function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(Date.now() - startedAt))
}

export function sumTokens(values: Array<number | undefined>): number | undefined {
  let total = 0
  let seen = false
  for (const value of values) {
    if (value === undefined) continue
    total += value
    seen = true
  }
  return seen ? total : undefined
}

export function thinkingTokens(usage: Record<string, unknown>): number | undefined {
  const details = isRecord(usage['output_tokens_details']) ? usage['output_tokens_details'] : undefined
  return (
    (details !== undefined ? nonNegativeInt(details['thinking_tokens']) : undefined) ??
    nonNegativeInt(usage['thinking_tokens'])
  )
}

export function cacheWriteTokens(usage: Record<string, unknown>): number | undefined {
  const direct = nonNegativeInt(usage['cache_creation_input_tokens'])
  if (direct !== undefined) return direct
  const creation = isRecord(usage['cache_creation']) ? usage['cache_creation'] : undefined
  if (creation === undefined) return undefined
  return sumTokens([
    nonNegativeInt(creation['ephemeral_5m_input_tokens']),
    nonNegativeInt(creation['ephemeral_1h_input_tokens']),
  ])
}

export function mcpState(value: unknown): ChatCatalogMcp['state'] | undefined {
  switch (value) {
    case 'connected':
    case 'pending':
    case 'failed':
    case 'disabled':
      return value
    case 'needs-auth':
      return 'failed'
    default:
      return undefined
  }
}

export function mcpToolCount(row: Record<string, unknown>): number | undefined {
  const tools = row['tools']
  if (Array.isArray(tools)) return tools.length
  return nonNegativeInt(row['toolCount'])
}

export function todoStatus(value: unknown): ChatTodoItem['status'] {
  switch (value) {
    case 'in_progress':
      return 'in_progress'
    case 'completed':
      return 'completed'
    case 'cancelled':
    case 'canceled':
      return 'cancelled'
    default:
      return 'pending'
  }
}

function formatMention(mention: NonNullable<SendPayload['mentions']>[number]): string {
  if (mention.startLine === undefined) return `@${mention.path}`
  const end =
    mention.endLine !== undefined && mention.endLine !== mention.startLine
      ? `-${mention.endLine}`
      : ''
  return `@${mention.path}#L${mention.startLine}${end}`
}

/** V5：命令按 `/name args` 发送；mention 以 `@path[#Lx-y]` 追加到文本。 */
export function buildSendText(payload: SendPayload): string {
  let text = payload.text
  if (payload.command !== undefined) {
    const args = payload.command.args
    text = `/${payload.command.name}${args !== undefined && args.length > 0 ? ` ${args}` : ''}`
  }
  const mentions = payload.mentions ?? []
  if (mentions.length > 0) {
    const tokens = mentions.map(formatMention).join(' ')
    text = text.length > 0 ? `${text}\n\n${tokens}` : tokens
  }
  return text
}

export function buildClaudeQuestions(value: unknown): BuiltQuestions {
  if (!Array.isArray(value) || value.length === 0) return { error: '缺少 questions' }
  if (value.length > 4) return { error: '问题数量超过 4 个' }
  const questions: ChatQuestion[] = []
  const questionEntries: Array<{ key: string; text: string }> = []
  const seen = new Set<string>()
  const usedKeys = new Set<string>()
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index]
    if (!isRecord(raw)) return { error: '问题不是对象' }
    const text = raw['question']
    if (typeof text !== 'string' || text.length === 0) return { error: '问题文本为空' }
    if (text.length > QUESTION_TEXT_LIMIT) return { error: '问题文本过长' }
    if (seen.has(text)) return { error: `问题文本重复：${text}` }
    seen.add(text)

    const optionsRaw = raw['options']
    if (optionsRaw !== undefined && !Array.isArray(optionsRaw)) return { error: 'options 不是数组' }
    const options = optionsRaw ?? []
    if (options.length > 8) return { error: '选项数量超过 8 个' }
    const builtOptions: ChatQuestion['options'] = []
    for (const option of options) {
      if (!isRecord(option)) return { error: '选项不是对象' }
      const label = option['label']
      if (typeof label !== 'string' || label.length === 0) return { error: '选项缺少 label' }
      if (label.length > QUESTION_TEXT_LIMIT) return { error: '选项 label 过长' }
      if (label.includes(', ')) return { error: `选项值含 ", "：${label}` }
      const description = option['description']
      builtOptions.push({
        value: label,
        label,
        ...(typeof description === 'string' && description.length > 0
          ? { description: description.slice(0, QUESTION_TEXT_LIMIT) }
          : {}),
      })
    }
    const header = raw['header']
    if (builtOptions.length === 0) return { error: '问题缺少选项' }
    // chatQuestionSchema 要求 key ≤ 128 字符：短问题沿用文本，长问题降级为稳定短 key，回传时映射回原始文本。
    let key = text.length <= 128 && !usedKeys.has(text) ? text : `q${index + 1}`
    while (usedKeys.has(key)) key = `${key}_`
    usedKeys.add(key)
    questions.push({
      key,
      ...(typeof header === 'string' && header.length > 0 ? { header: header.slice(0, 200) } : {}),
      question: text,
      multiSelect: raw['multiSelect'] === true,
      allowOther: false,
      required: true,
      options: builtOptions,
    })
    questionEntries.push({ key, text })
  }
  return { questions, questionEntries }
}

export function summarizeToolCall(name: string, input: Record<string, unknown>): string {
  const path = stringField(input, 'file_path') ?? stringField(input, 'notebook_path')
  if (name === 'Bash') {
    const command = stringField(input, 'command')
    return truncate(command !== undefined ? `运行命令 ${command}` : '运行命令', 200)
  }
  if (name === 'Write') return path !== undefined ? `写入文件 ${path}` : '写入文件'
  if (name === 'Edit' || name === 'MultiEdit') {
    return path !== undefined ? `修改文件 ${path}` : '修改文件'
  }
  if (name === 'Read') return path !== undefined ? `读取文件 ${path}` : '读取文件'
  if (name === 'Grep' || name === 'Glob') {
    const pattern = stringField(input, 'pattern')
    return truncate(pattern !== undefined ? `搜索 ${pattern}` : '搜索文件', 200)
  }
  if (isSendMessageTool(name)) {
    const target =
      stringField(input, 'to') ??
      stringField(input, 'recipient') ??
      stringField(input, 'Recipient') ??
      stringField(input, 'chatId') ??
      stringField(input, 'linkId')
    const preview =
      stringField(input, 'summary') ??
      stringField(input, 'message') ??
      stringField(input, 'Message') ??
      stringField(input, 'instruction')
    const head = target !== undefined ? `发送消息给 ${target}` : '发送消息'
    return truncate(preview !== undefined ? `${head}：${preview}` : head, 200)
  }
  if (name === 'Task' || name === 'Agent') {
    const description = stringField(input, 'description')
    return truncate(description !== undefined ? `委派子任务 ${description}` : '委派子任务', 200)
  }
  if (name.startsWith('mcp__')) return `调用 MCP 工具 ${name}`
  return `调用工具 ${name}`
}

export function summarizeToolResult(name: string, failed: boolean): string {
  if (failed) return `工具 ${name} 执行失败`
  return `工具 ${name} 执行完成`
}

export function computeFileDiff(
  name: string,
  input: unknown,
): { path: string; added: number; removed: number; patch?: string } | undefined {
  if (!isRecord(input)) return undefined
  if (name !== 'Edit' && name !== 'MultiEdit' && name !== 'Write') return undefined
  const path = stringField(input, 'file_path')
  if (path === undefined) return undefined

  let oldText = ''
  let newText = ''
  if (typeof input['old_string'] === 'string' && typeof input['new_string'] === 'string') {
    oldText = input['old_string']
    newText = input['new_string']
  } else if (Array.isArray(input['edits'])) {
    const olds: string[] = []
    const news: string[] = []
    for (const edit of input['edits']) {
      if (!isRecord(edit)) continue
      if (typeof edit['old_string'] === 'string') olds.push(edit['old_string'])
      if (typeof edit['new_string'] === 'string') news.push(edit['new_string'])
    }
    oldText = olds.join('\n')
    newText = news.join('\n')
  } else if (typeof input['content'] === 'string') {
    newText = input['content']
  } else {
    return undefined
  }

  const diff = buildUnifiedDiff(path, oldText.length === 0 ? null : oldText, newText, {
    maxPatchChars: 4_000,
    oldIsNewFile: false,
  })
  if (diff.added === 0 && diff.removed === 0) return undefined
  return {
    path,
    added: diff.added,
    removed: diff.removed,
    patch: diff.patch,
  }
}

export function splitLines(text: string): string[] {
  return splitDiffLines(text)
}

export function describeApproval(tool: string, input: Record<string, unknown>): ApprovalDescription {
  if (tool === 'Bash') {
    const command = stringField(input, 'command')
    return {
      kind: 'command',
      summary: truncate(command !== undefined ? `运行命令 ${command}` : '运行命令', 500),
      ...(command !== undefined ? { command: truncate(command, 4_000) } : {}),
    }
  }
  const path = stringField(input, 'file_path') ?? stringField(input, 'notebook_path')
  if (tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
    return {
      kind: 'file',
      summary: truncate(path !== undefined ? `修改文件 ${path}` : '修改文件', 500),
      ...(path !== undefined ? { target: path } : {}),
    }
  }
  if (tool.startsWith('mcp__')) {
    return { kind: 'tool', summary: truncate(`调用 MCP 工具 ${tool}`, 500) }
  }
  return { kind: 'tool', summary: truncate(`调用工具 ${tool}`, 500) }
}

export function approvalKey(tool: string, input: Record<string, unknown>): string {
  const target =
    stringField(input, 'command') ??
    stringField(input, 'file_path') ??
    stringField(input, 'url') ??
    ''
  return `${tool}\u0000${target}`
}

export function substituteEnv(value: unknown, env: Record<string, string>): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][0-9A-Za-z_]*)\}/g, (whole, name: string) => {
      const replacement = env[name]
      return replacement !== undefined ? replacement : whole
    })
  }
  if (Array.isArray(value)) return value.map(item => substituteEnv(item, env))
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substituteEnv(item, env)]),
    )
  }
  return value
}

export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(block => {
        if (typeof block === 'string') return block
        if (isRecord(block) && typeof block['text'] === 'string') return block['text']
        return ''
      })
      .filter(text => text.length > 0)
      .join('\n')
  }
  return isRecord(content) ? stringifyFull(content) : ''
}

export function stringifyFull(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function stringifyTruncated(value: unknown): string {
  let text: string
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }
  return truncate(text, 4_000)
}
