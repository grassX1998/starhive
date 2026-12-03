import {
  MAX_CHAT_TEXT_CHARS,
  type ChatApprovalKind,
  type ChatCatalogMcp,
  type ChatQuestion,
  type ChatTodoItem,
  type ChatToolDetail,
  type ChatUsageState,
} from '@starhive/protocol'

import {
  isRecord,
  nonNegativeInt,
  numberField,
  stringField,
  truncateText,
} from '../shared/parse.js'

export const MAX_SUMMARY_CHARS = 500

export interface PermissionChoice {
  kind: ChatApprovalKind
  tool: string
  summary: string
  target?: string
  command?: string
  /** 本对话内「同规则」匹配键；session 决定只记在 adapter 内存里，不回原生 always。 */
  ruleKey: string
}

export interface OpencodeModelRef {
  id: string
  providerID?: string
  variant?: string
}

export interface OpencodeTokenUsage {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  total: number
}

export interface OpencodeFileDiff {
  file: string
  patch?: string
  additions?: number
  deletions?: number
}

export interface ToolPresentation {
  kind?: string
  detail?: ChatToolDetail
}

export type FormMapping = { questions: ChatQuestion[] } | { unsupported: string }

export interface ExtractedSessionMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt?: string
}

function opencodeSubagentTypeOf(record: Record<string, unknown>): string | undefined {
  return (
    stringField(record.agent) ??
    stringField(record.subagent_type) ??
    stringField(record.subagentType)
  )
}

export function summariseTool(name: string, input: unknown): string {
  const record = isRecord(input) ? input : {}
  const lower = name.toLowerCase()
  if (lower === 'subagent' || lower === 'task') {
    const subagentType = opencodeSubagentTypeOf(record)
    const label = subagentType ?? '子代理'
    const description = stringField(record.description) ?? stringField(record.prompt)
    return truncateText(
      `${label}${description !== undefined ? `：${description}` : ''}`,
      MAX_SUMMARY_CHARS,
    )
  }
  if (lower === 'task_status' || lower === 'taskstatus') {
    const target = extractSubagentSessionFromInput(record)
    return target !== undefined ? truncateText(`查询子代理状态 ${target}`, MAX_SUMMARY_CHARS) : '查询子代理状态'
  }
  if (lower === 'task_cancel' || lower === 'taskcancel' || lower === 'background_cancel') {
    const target = extractSubagentSessionFromInput(record)
    return target !== undefined ? truncateText(`停止子代理 ${target}`, MAX_SUMMARY_CHARS) : '停止子代理'
  }
  if (lower === 'task_revive' || lower === 'taskrevive') {
    const target = extractSubagentSessionFromInput(record)
    return target !== undefined ? truncateText(`唤醒子代理 ${target}`, MAX_SUMMARY_CHARS) : '唤醒子代理'
  }
  if (lower === 'task_reply' || lower === 'taskreply') return '回复子代理确认请求'
  if (lower === 'task_message' || lower === 'taskmessage' || lower === 'send_message' || lower.endsWith('_send_to_subtask') || lower === 'send_to_subtask') {
    const target =
      extractSubagentSessionFromInput(record) ??
      stringField(record.recipient) ??
      stringField(record.to) ??
      stringField(record.chatId) ??
      stringField(record.linkId)
    const preview =
      stringField(record.message) ?? stringField(record.instruction) ?? stringField(record.prompt)
    const head = target !== undefined ? `向子代理 ${target} 发送消息` : '向子代理发送消息'
    return preview !== undefined ? truncateText(`${head}：${preview}`, MAX_SUMMARY_CHARS) : head
  }
  if (lower === 'task_report' || lower === 'taskreport' || lower === 'background_output') {
    return '获取子代理结果'
  }
  if (lower === 'wait_for_background_tasks') return '等待后台子代理完成'
  if (lower === 'wait_for_user') return '等待用户响应'
  if (lower === 'todowrite') return '更新待办'
  if (lower === 'question') return '向你确认问题'
  const command = stringField(record.command)
  if (command !== undefined) return truncateText(`运行命令 ${command}`, MAX_SUMMARY_CHARS)
  const path = stringField(record.path) ?? stringField(record.filePath) ?? stringField(record.file)
  const pattern = stringField(record.pattern)
  if (lower === 'grep' || lower === 'glob') {
    if (pattern !== undefined) return truncateText(`搜索 ${pattern}`, MAX_SUMMARY_CHARS)
    if (path !== undefined) return truncateText(`搜索 ${path}`, MAX_SUMMARY_CHARS)
    return '搜索文件'
  }
  if (lower === 'read') {
    return path !== undefined ? truncateText(`读取文件 ${path}`, MAX_SUMMARY_CHARS) : '读取文件'
  }
  if (lower === 'list') {
    return path !== undefined ? truncateText(`列出目录 ${path}`, MAX_SUMMARY_CHARS) : '列出目录'
  }
  if (lower === 'write') {
    return path !== undefined ? truncateText(`写入文件 ${path}`, MAX_SUMMARY_CHARS) : '写入文件'
  }
  if (lower === 'edit' || lower === 'patch') {
    return path !== undefined ? truncateText(`修改文件 ${path}`, MAX_SUMMARY_CHARS) : '修改文件'
  }
  if (pattern !== undefined) return truncateText(`搜索 ${pattern}`, MAX_SUMMARY_CHARS)
  const query = stringField(record.query)
  if (query !== undefined) return truncateText(`搜索网页 ${query}`, MAX_SUMMARY_CHARS)
  const url = stringField(record.url)
  if (url !== undefined) return truncateText(`访问 ${url}`, MAX_SUMMARY_CHARS)
  if (path !== undefined) return truncateText(`调用工具 ${name} ${path}`, MAX_SUMMARY_CHARS)
  return truncateText(`调用工具 ${name}`, MAX_SUMMARY_CHARS)
}

export function toolOutputOf(data: Record<string, unknown>): string | undefined {
  const content = data.content
  if (Array.isArray(content)) {
    const pieces: string[] = []
    for (const part of content) {
      if (!isRecord(part)) continue
      const text = stringField(part.text)
      if (text !== undefined) pieces.push(text)
    }
    if (pieces.length > 0) return pieces.join('\n')
  }
  const error = data.error
  if (isRecord(error)) {
    const message = stringField(error.message)
    if (message !== undefined) return truncateText(message, MAX_CHAT_TEXT_CHARS)
  }
  const message = stringField(data.message)
  return message !== undefined ? truncateText(message, MAX_CHAT_TEXT_CHARS) : undefined
}

export function modelRefOf(value: unknown): OpencodeModelRef | undefined {
  if (!isRecord(value)) return undefined
  const id = stringField(value.id)
  if (id === undefined) return undefined
  const providerID = stringField(value.providerID)
  const variant = stringField(value.variant)
  return {
    id,
    ...(providerID !== undefined ? { providerID } : {}),
    ...(variant !== undefined ? { variant } : {}),
  }
}

function tokenCount(value: unknown): number | undefined {
  const parsed = numberField(value)
  if (parsed === undefined) return undefined
  return Math.max(0, Math.trunc(parsed))
}

export function tokenUsageOf(value: unknown): OpencodeTokenUsage | undefined {
  if (!isRecord(value)) return undefined
  const input = tokenCount(value.input)
  const output = tokenCount(value.output)
  const reasoning = tokenCount(value.reasoning)
  const cache = isRecord(value.cache) ? value.cache : {}
  const cacheRead = tokenCount(cache.read)
  const cacheWrite = tokenCount(cache.write)
  const total =
    (input ?? 0) + (output ?? 0) + (reasoning ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (
    input === undefined &&
    output === undefined &&
    reasoning === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    total,
  }
}

export function usageTurnOf(tokens: OpencodeTokenUsage): ChatUsageState['turn'] {
  return {
    ...(tokens.input !== undefined ? { inputTokens: tokens.input } : {}),
    ...(tokens.output !== undefined ? { outputTokens: tokens.output } : {}),
    ...(tokens.reasoning !== undefined ? { thinkingTokens: tokens.reasoning } : {}),
    ...(tokens.cacheRead !== undefined ? { cacheReadTokens: tokens.cacheRead } : {}),
    ...(tokens.cacheWrite !== undefined ? { cacheWriteTokens: tokens.cacheWrite } : {}),
    totalTokens: tokens.total,
  }
}

export function dataArrayOf(value: unknown): unknown[] {
  if (!isRecord(value) || !Array.isArray(value.data)) return []
  return value.data
}

export function mcpStateOf(record: Record<string, unknown>): ChatCatalogMcp | undefined {
  const name = stringField(record.name)
  if (name === undefined) return undefined
  const status = stringField(record.status)
  if (status === 'connected' || status === 'pending' || status === 'disabled') {
    return { name, state: status }
  }
  if (status === 'needs_auth' || status === 'needs-auth') {
    return { name, state: 'failed', error: '不支持 OAuth 认证。' }
  }
  const error = stringField(record.error)
  return {
    name,
    state: 'failed',
    ...(error !== undefined ? { error: truncateText(error, 4000) } : {}),
  }
}

export function todoItemsOf(value: unknown): ChatTodoItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: ChatTodoItem[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const text = stringField(item.content) ?? stringField(item.text)
    const status = stringField(item.status)
    if (text === undefined || status === undefined) continue
    if (
      status !== 'pending' &&
      status !== 'in_progress' &&
      status !== 'completed' &&
      status !== 'cancelled'
    ) {
      continue
    }
    items.push({ text: text.slice(0, 4000), status })
    if (items.length >= 200) break
  }
  return items
}

export function diffFiles(value: unknown): OpencodeFileDiff[] {
  const list = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.files)
      ? value.files
      : []
  const result: OpencodeFileDiff[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const file = stringField(item.file) ?? stringField(item.path)
    if (file === undefined) continue
    const patch = stringField(item.patch)
    const additions = nonNegativeInt(item.additions)
    const deletions = nonNegativeInt(item.deletions)
    result.push({
      file,
      ...(patch !== undefined ? { patch } : {}),
      ...(additions !== undefined ? { additions } : {}),
      ...(deletions !== undefined ? { deletions } : {}),
    })
  }
  return result
}

function permissionRuleKey(
  action: string,
  resources: readonly string[],
  files: readonly OpencodeFileDiff[],
): string {
  const targets = resources.length > 0 ? resources : files.map(item => item.file)
  return `${action}\u0000${[...targets].sort().join('\u0000')}`
}

export function mapPermission(
  action: string,
  resources: readonly string[],
  files: readonly OpencodeFileDiff[],
): PermissionChoice {
  const first = resources[0]
  const ruleKey = permissionRuleKey(action, resources, files)
  if (action === 'shell' || action === 'bash') {
    const command = resources.join(' ')
    return {
      kind: 'command',
      tool: 'shell',
      summary: truncateText(`运行命令 ${command || '（未知命令）'}`, MAX_SUMMARY_CHARS),
      ...(command.length > 0 ? { command } : {}),
      ruleKey,
    }
  }
  if (action === 'edit' || action === 'write' || action === 'patch') {
    const target = files[0]?.file ?? first
    return {
      kind: 'file',
      tool: action,
      summary: truncateText(`修改文件 ${target ?? '（未知文件）'}`, MAX_SUMMARY_CHARS),
      ...(target !== undefined ? { target } : {}),
      ruleKey,
    }
  }
  if (
    action === 'read' ||
    action === 'glob' ||
    action === 'grep' ||
    action === 'webfetch' ||
    action === 'websearch' ||
    action === 'skill'
  ) {
    return {
      kind: 'tool',
      tool: action,
      summary: truncateText(
        `调用工具 ${action}${first !== undefined ? `：${first}` : ''}`,
        MAX_SUMMARY_CHARS,
      ),
      ...(first !== undefined ? { target: first } : {}),
      ruleKey,
    }
  }
  return {
    kind: 'other',
    tool: action,
    summary: truncateText(
      `工具请求：${action}${first !== undefined ? ` ${first}` : ''}`,
      MAX_SUMMARY_CHARS,
    ),
    ...(first !== undefined ? { target: first } : {}),
    ruleKey,
  }
}

export function toolPresentation(name: string, input: unknown, metadata?: unknown): ToolPresentation {
  const record = isRecord(input) ? input : {}
  const meta = isRecord(metadata) ? metadata : {}
  const lower = name.toLowerCase()
  const files = diffFiles(meta)
  const target =
    stringField(record.path) ?? stringField(record.filePath) ?? stringField(record.file)
  const file = files.find(item => item.file === target) ?? files[0]

  if (lower === 'shell' || lower === 'bash') {
    const command = stringField(record.command)
    if (command === undefined) return { kind: 'shell' }
    const cwd = stringField(record.workdir) ?? stringField(record.cwd)
    const exitCode = nonNegativeInt(meta.exit)
    return {
      kind: 'shell',
      detail: {
        command: command.slice(0, MAX_CHAT_TEXT_CHARS),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    }
  }
  if (lower === 'edit' || lower === 'write' || lower === 'patch') {
    if (target === undefined) return {}
    return {
      kind: lower === 'write' ? 'write' : 'edit',
      detail: {
        path: target,
        ...(file?.additions !== undefined ? { added: file.additions } : {}),
        ...(file?.deletions !== undefined ? { removed: file.deletions } : {}),
      },
    }
  }
  if (lower === 'read' || lower === 'list' || lower === 'lsp') {
    if (target === undefined) return {}
    return { kind: 'read', detail: { path: target } }
  }
  if (lower === 'grep' || lower === 'glob') {
    const pattern = stringField(record.pattern)
    if (pattern === undefined) return {}
    const matches = nonNegativeInt(meta.matches)
    return {
      kind: 'search',
      detail: {
        pattern: pattern.slice(0, MAX_CHAT_TEXT_CHARS),
        ...(matches !== undefined ? { matches } : {}),
      },
    }
  }
  if (lower === 'webfetch') {
    const url = stringField(record.url)
    return url === undefined
      ? { kind: 'web' }
      : { kind: 'web', detail: { url: url.slice(0, 4096) } }
  }
  if (lower === 'websearch') return { kind: 'web' }
  if (lower === 'subagent' || lower === 'task') {
    const description = stringField(record.description) ?? '子代理任务'
    const subagentType = opencodeSubagentTypeOf(record)
    return {
      kind: 'task',
      detail: {
        description: description.slice(0, MAX_CHAT_TEXT_CHARS),
        ...(subagentType !== undefined ? { subagentType: subagentType.slice(0, 128) } : {}),
      },
    }
  }
  if (
    lower === 'task_message' ||
    lower === 'taskmessage' ||
    lower === 'send_message' ||
    lower === 'send_to_subtask' ||
    lower.endsWith('_send_to_subtask')
  ) {
    return { kind: 'message' }
  }
  if (lower === 'todowrite') return { kind: 'todo' }
  if (lower === 'question') return { kind: 'question' }
  if (lower === 'batch') return { kind: 'batch' }
  return {}
}

export function isSubagentTool(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === 'subagent' || lower === 'task'
}

const BACKGROUND_SUBAGENT_LAUNCH_RE =
  /The subagent is working in the background \(sessionID:\s*([^\s)]+)\)/i
const SUBAGENT_TAG_SESSION_RE = /<subagent\b[^>]*\bsessionID=["']([^"']+)["']/i
const TASK_TAG_ID_RE = /<task\b[^>]*\bid=["']([^"']+)["']/i
const SUBAGENT_FAILURE_SESSION_RE = /Subagent (?:failed|cancelled) \(sessionID:\s*([^\s)]+)\)/i
const SUBAGENT_GENERIC_SESSION_RE = /\b(?:sessionID|sessionId|session_id)\s*[:=]\s*["']?(ses_[A-Za-z0-9_-]+)/i
const RUNNING_SUBAGENT_TAG_RE = /<(?:subagent|task)\b[^>]*\bstate=["']running["']/i

/** 从工具入参提取目标子会话 ID（兼容 sessionID / sessionId / taskID / taskId / id）。 */
export function extractSubagentSessionFromInput(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined
  return (
    stringField(input.sessionID) ??
    stringField(input.sessionId) ??
    stringField(input.childSessionID) ??
    stringField(input.childSessionId) ??
    stringField(input.taskID) ??
    stringField(input.taskId) ??
    stringField(input.task_id)
  )
}

/** 从工具 metadata 提取子会话 ID（兼容多种命名）。 */
export function extractSubagentSessionFromMetadata(metadata: unknown): string | undefined {
  if (!isRecord(metadata)) return undefined
  return (
    stringField(metadata.sessionID) ??
    stringField(metadata.sessionId) ??
    stringField(metadata.childSessionID) ??
    stringField(metadata.childSessionId) ??
    stringField(metadata.taskID) ??
    stringField(metadata.taskId)
  )
}

/** 从 subagent/task 工具输出中兜底提取子会话 ID（metadata 缺失 sessionID 时使用）。 */
export function extractSubagentSessionFromOutput(output: string | undefined): string | undefined {
  if (output === undefined || output.length === 0) return undefined
  return (
    BACKGROUND_SUBAGENT_LAUNCH_RE.exec(output)?.[1] ??
    SUBAGENT_TAG_SESSION_RE.exec(output)?.[1] ??
    TASK_TAG_ID_RE.exec(output)?.[1] ??
    SUBAGENT_FAILURE_SESSION_RE.exec(output)?.[1] ??
    SUBAGENT_GENERIC_SESSION_RE.exec(output)?.[1]
  )
}

/** 判断 metadata 是否明确声明了终态状态（completed / succeeded / error / failed / cancelled）。 */
export function hasTerminalSubagentMetadataStatus(metadata: unknown): boolean {
  if (!isRecord(metadata)) return false
  const status = stringField(metadata.status)?.toLowerCase()
  return (
    status === 'completed' ||
    status === 'succeeded' ||
    status === 'error' ||
    status === 'failed' ||
    status === 'cancelled'
  )
}

/** 判断 subagent/task 的 `session.tool.success` 是否属于「后台异步启动（尚未完成）」。 */
export function isBackgroundSubagentLaunch(
  metadata: unknown,
  output: string | undefined,
  input?: unknown,
): boolean {
  if (isRecord(metadata)) {
    const status = stringField(metadata.status)?.toLowerCase()
    if (status === 'running') return true
    if (hasTerminalSubagentMetadataStatus(metadata)) return false
    if (metadata.background === true) return true
  }
  if (output !== undefined && output.length > 0) {
    if (BACKGROUND_SUBAGENT_LAUNCH_RE.test(output)) return true
    if (RUNNING_SUBAGENT_TAG_RE.test(output)) return true
  }
  if (isRecord(input) && (input.background === true || input.run_in_background === true)) {
    return true
  }
  return false
}

export function mapFormQuestions(form: Record<string, unknown>): FormMapping {
  const fields = Array.isArray(form.fields) ? form.fields : []
  if (fields.length === 0) return { unsupported: '表单没有可回答的问题' }
  if (fields.length > 4) return { unsupported: '表单问题数量超过上限' }
  const questions: ChatQuestion[] = []
  const keys = new Set<string>()
  for (const item of fields) {
    if (!isRecord(item)) return { unsupported: '表单字段格式无法识别' }
    const key = stringField(item.key)
    if (key === undefined || key.length > 128) return { unsupported: '表单字段缺少有效 key' }
    if (keys.has(key)) return { unsupported: '表单字段 key 重复' }
    keys.add(key)
    if (item.hidden === true || Array.isArray(item.when)) {
      return { unsupported: '表单包含隐藏或条件字段' }
    }
    const type = stringField(item.type)
    const title = stringField(item.title)
    const description = stringField(item.description)
    const questionText = description ?? title ?? key
    if (questionText.length > 4000) return { unsupported: '表单问题正文过长' }
    const optionsRaw = Array.isArray(item.options) ? item.options : []
    if (optionsRaw.length > 8) return { unsupported: '表单选项数量超过上限' }
    const options: ChatQuestion['options'] = []
    for (const option of optionsRaw) {
      if (!isRecord(option)) return { unsupported: '表单选项格式无法识别' }
      const value = stringField(option.value) ?? stringField(option.label)
      const label = stringField(option.label) ?? value
      if (value === undefined || label === undefined) return { unsupported: '表单选项缺少取值' }
      if (value.length > 4000 || label.length > 4000) return { unsupported: '表单选项过长' }
      const optionDescription = stringField(option.description)
      options.push({
        value,
        label,
        ...(optionDescription !== undefined
          ? { description: optionDescription.slice(0, 4000) }
          : {}),
      })
    }
    const custom = item.custom === true
    if (type === 'string') {
      questions.push({
        key,
        ...(title !== undefined ? { header: title.slice(0, 200) } : {}),
        question: questionText,
        multiSelect: false,
        allowOther: options.length === 0 || custom,
        required: item.required === true,
        options,
      })
      continue
    }
    if (type === 'multiselect') {
      if (options.length === 0) return { unsupported: '多选表单缺少选项' }
      questions.push({
        key,
        ...(title !== undefined ? { header: title.slice(0, 200) } : {}),
        question: questionText,
        multiSelect: true,
        allowOther: custom,
        required: item.required === true,
        options,
      })
      continue
    }
    return { unsupported: `不支持的表单字段类型：${type ?? '未知'}` }
  }
  return { questions }
}

export function buildFormAnswer(
  questions: readonly ChatQuestion[],
  answers: Record<string, string[]>,
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  for (const question of questions) {
    const values = answers[question.key]
    const first = values?.[0]
    if (values === undefined || first === undefined) continue
    result[question.key] = question.multiSelect ? [...values] : first
  }
  return result
}

export function extractOpencodeErrorMessage(data: Record<string, unknown>): string {
  const error = data.error
  if (isRecord(error)) {
    const message = stringField(error.message)
    if (message !== undefined) return truncateText(message, MAX_CHAT_TEXT_CHARS)
    if (isRecord(error.data)) {
      const nested = stringField(error.data.message)
      if (nested !== undefined) return truncateText(nested, MAX_CHAT_TEXT_CHARS)
    }
  }
  const message = stringField(data.message)
  return message !== undefined ? truncateText(message, MAX_CHAT_TEXT_CHARS) : 'OpenCode 执行失败'
}
