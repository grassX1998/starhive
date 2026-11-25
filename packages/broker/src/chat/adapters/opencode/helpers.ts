import { execFile } from 'node:child_process'
import { lstat, mkdir, readlink, stat, symlink, unlink } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  MAX_CHAT_TEXT_CHARS,
  type ChatApprovalKind,
  type ChatAttachment,
  type ChatCatalogMcp,
  type ChatQuestion,
  type ChatTodoItem,
  type ChatToolDetail,
  type ChatUsageState,
} from '@starhive/protocol'

import type { EngineRuntime, SendPayload } from '../../contracts.js'
import type { QueueDelivery } from './types.js'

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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = 256): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

const OPENCODE_DEFAULT_TITLE_RE =
  /^(?:New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** 旧版适配器创建会话时误传的固定标题；它会抑制 OpenCode 自动生成会话标题。 */
export const OPENCODE_LEGACY_PLACEHOLDER_TITLE = 'starhive'

/** 归一化 OpenCode 会话标题：忽略空白、旧版占位符 `'starhive'` 与默认时间戳标题。 */
export function normalizeOpencodeSessionTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().slice(0, 200)
  if (trimmed.length === 0) return undefined
  if (trimmed === OPENCODE_LEGACY_PLACEHOLDER_TITLE) return undefined
  if (OPENCODE_DEFAULT_TITLE_RE.test(trimmed)) return undefined
  return trimmed
}

export function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function nonNegativeIntField(value: unknown): number | undefined {
  const parsed = numberField(value)
  if (parsed === undefined) return undefined
  const integer = Math.trunc(parsed)
  return integer >= 0 ? integer : undefined
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

export function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error('failed to allocate a local port'))
      })
    })
  })
}

export function formatPrompt(text: string, attachments: readonly ChatAttachment[]): string {
  if (attachments.length === 0) return text
  const parts = [text]
  for (const attachment of attachments) {
    const range =
      attachment.startLine !== undefined
        ? `（第 ${attachment.startLine}-${attachment.endLine ?? attachment.startLine} 行）`
        : ''
    const body =
      attachment.text !== undefined && attachment.text.length > 0
        ? attachment.text
        : '（内容未随消息提供，请读取该文件）'
    parts.push(`\n\n--- 附件：${attachment.path}${range} ---\n${body}`)
  }
  return parts.join('')
}

export function buildOpencodePromptBody(
  payload: SendPayload,
  delivery?: QueueDelivery,
): Record<string, unknown> {
  const text = payload.text
  const attachments = payload.attachments ?? []
  // 图片走 PromptInput.files（file:// URI，由 opencode 自行读取并按 MIME 识别为图片）。
  const files: Array<Record<string, unknown>> = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'image') continue
    files.push({ uri: pathToFileURL(attachment.path).href, name: basename(attachment.path) })
  }
  for (const mention of payload.mentions ?? []) {
    const range =
      mention.startLine !== undefined
        ? `#L${mention.startLine}${mention.endLine !== undefined ? `-${mention.endLine}` : ''}`
        : ''
    const token = `@${mention.path}${range}`
    const index = text.indexOf(token)
    files.push({
      uri: pathToFileURL(mention.path).href,
      name: basename(mention.path),
      ...(mention.startLine !== undefined
        ? { description: `第 ${mention.startLine}-${mention.endLine ?? mention.startLine} 行` }
        : {}),
      ...(index >= 0 ? { mention: { start: index, end: index + token.length, text: token } } : {}),
    })
  }
  return {
    text: formatPrompt(
      text,
      attachments.filter(attachment => attachment.kind !== 'image'),
    ),
    ...(files.length > 0 ? { files } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
    ...(payload.clientMessageId !== undefined
      ? { metadata: { clientMessageId: payload.clientMessageId } }
      : {}),
  }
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
    return truncate(
      `${label}${description !== undefined ? `：${description}` : ''}`,
      MAX_SUMMARY_CHARS,
    )
  }
  if (lower === 'todowrite') return '更新待办'
  if (lower === 'question') return '向你确认问题'
  const command = stringField(record.command)
  if (command !== undefined) return truncate(`运行命令 ${command}`, MAX_SUMMARY_CHARS)
  const path = stringField(record.path) ?? stringField(record.filePath) ?? stringField(record.file)
  const pattern = stringField(record.pattern)
  if (lower === 'grep' || lower === 'glob') {
    if (pattern !== undefined) return truncate(`搜索 ${pattern}`, MAX_SUMMARY_CHARS)
    if (path !== undefined) return truncate(`搜索 ${path}`, MAX_SUMMARY_CHARS)
    return '搜索文件'
  }
  if (lower === 'read') {
    return path !== undefined ? truncate(`读取文件 ${path}`, MAX_SUMMARY_CHARS) : '读取文件'
  }
  if (lower === 'list') {
    return path !== undefined ? truncate(`列出目录 ${path}`, MAX_SUMMARY_CHARS) : '列出目录'
  }
  if (lower === 'write') {
    return path !== undefined ? truncate(`写入文件 ${path}`, MAX_SUMMARY_CHARS) : '写入文件'
  }
  if (lower === 'edit' || lower === 'patch') {
    return path !== undefined ? truncate(`修改文件 ${path}`, MAX_SUMMARY_CHARS) : '修改文件'
  }
  if (pattern !== undefined) return truncate(`搜索 ${pattern}`, MAX_SUMMARY_CHARS)
  const query = stringField(record.query)
  if (query !== undefined) return truncate(`搜索网页 ${query}`, MAX_SUMMARY_CHARS)
  const url = stringField(record.url)
  if (url !== undefined) return truncate(`访问 ${url}`, MAX_SUMMARY_CHARS)
  if (path !== undefined) return truncate(`调用工具 ${name} ${path}`, MAX_SUMMARY_CHARS)
  return truncate(`调用工具 ${name}`, MAX_SUMMARY_CHARS)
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
    if (message !== undefined) return truncate(message, MAX_CHAT_TEXT_CHARS)
  }
  const message = stringField(data.message)
  return message !== undefined ? truncate(message, MAX_CHAT_TEXT_CHARS) : undefined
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
    ...(error !== undefined ? { error: truncate(error, 4000) } : {}),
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
    const additions = nonNegativeIntField(item.additions)
    const deletions = nonNegativeIntField(item.deletions)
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
      summary: truncate(`运行命令 ${command || '（未知命令）'}`, MAX_SUMMARY_CHARS),
      ...(command.length > 0 ? { command } : {}),
      ruleKey,
    }
  }
  if (action === 'edit' || action === 'write' || action === 'patch') {
    const target = files[0]?.file ?? first
    return {
      kind: 'file',
      tool: action,
      summary: truncate(`修改文件 ${target ?? '（未知文件）'}`, MAX_SUMMARY_CHARS),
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
      summary: truncate(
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
    summary: truncate(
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
    const exitCode = nonNegativeIntField(meta.exit)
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
    const matches = nonNegativeIntField(meta.matches)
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
  /^\s*The subagent is working in the background \(sessionID:\s*([^\s)]+)\)/i
const SUBAGENT_TAG_SESSION_RE = /<subagent\b[^>]*\bsessionID=["']([^"']+)["']/i
const TASK_TAG_ID_RE = /<task\b[^>]*\bid=["']([^"']+)["']/i
const SUBAGENT_FAILURE_SESSION_RE = /^\s*Subagent (?:failed|cancelled) \(sessionID:\s*([^\s)]+)\)/i
const RUNNING_SUBAGENT_TAG_RE = /<(?:subagent|task)\b[^>]*\bstate=["']running["']/i

/** 从 subagent/task 工具输出中兜底提取子会话 ID（metadata 缺失 sessionID 时使用）。 */
export function extractSubagentSessionFromOutput(output: string | undefined): string | undefined {
  if (output === undefined || output.length === 0) return undefined
  return (
    BACKGROUND_SUBAGENT_LAUNCH_RE.exec(output)?.[1] ??
    SUBAGENT_TAG_SESSION_RE.exec(output)?.[1] ??
    TASK_TAG_ID_RE.exec(output)?.[1] ??
    SUBAGENT_FAILURE_SESSION_RE.exec(output)?.[1]
  )
}

/**
 * 判断 subagent/task 的 `session.tool.success` 是否属于「后台异步启动（尚未完成）」：
 * OpenCode 2.4+ 中 subagent 默认后台执行，启动工具会立即返回 `metadata.status === 'running'`
 * 及「The subagent is working in the background (sessionID: ...)」，真正的完成要跟踪子会话生命周期。
 */
export function isBackgroundSubagentLaunch(metadata: unknown, output: string | undefined): boolean {
  if (isRecord(metadata)) {
    const status = stringField(metadata.status)?.toLowerCase()
    if (status === 'running') return true
    if (
      status === 'completed' ||
      status === 'succeeded' ||
      status === 'error' ||
      status === 'failed' ||
      status === 'cancelled'
    ) {
      return false
    }
    if (metadata.background === true) return true
  }
  if (output !== undefined && output.length > 0) {
    if (BACKGROUND_SUBAGENT_LAUNCH_RE.test(output)) return true
    if (RUNNING_SUBAGENT_TAG_RE.test(output)) return true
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

export function previewOf(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return truncate(compact, 500)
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

export function isGitWorktree(cwd: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile(
      'git',
      ['rev-parse', '--is-inside-work-tree'],
      { cwd, timeout: 2_000 },
      (error, stdout) => {
        resolve(error === null && stdout.trim() === 'true')
      },
    )
  })
}

function extractMessageText(record: Record<string, unknown>): string {
  const direct = stringField(record.text)
  if (direct !== undefined) return direct
  const parts = Array.isArray(record.parts)
    ? record.parts
    : Array.isArray(record.content)
      ? record.content
      : []
  const chunks: string[] = []
  for (const part of parts) {
    if (!isRecord(part)) continue
    const partType = stringField(part.type)
    if (partType !== undefined && partType !== 'text') continue
    const text = stringField(part.text)
    if (text !== undefined) chunks.push(text)
  }
  if (chunks.length > 0) return chunks.join('\n')
  const payload = isRecord(record.payload) ? record.payload : null
  if (payload !== null) {
    const payloadText = stringField(payload.text)
    if (payloadText !== undefined) return payloadText
  }
  return ''
}

export function extractSessionMessages(raw: unknown): ExtractedSessionMessage[] {
  const list = Array.isArray(raw) ? raw : dataArrayOf(raw)
  const result: ExtractedSessionMessage[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const info = isRecord(item.info) ? item.info : null
    const id = stringField(item.id) ?? (info !== null ? stringField(info.id) : undefined)
    if (id === undefined) continue
    const rawRole =
      stringField(item.role) ??
      stringField(item.type) ??
      (info !== null ? (stringField(info.role) ?? stringField(info.type)) : undefined)
    if (rawRole !== 'user' && rawRole !== 'assistant') continue
    const text = extractMessageText(item)
    const time = isRecord(item.time) ? item.time : info !== null && isRecord(info.time) ? info.time : null
    const createdMs =
      numberField(item.time_created) ??
      (time !== null ? numberField(time.created) : undefined)
    const createdAt =
      stringField(item.createdAt) ??
      stringField(item.at) ??
      (info !== null ? stringField(info.createdAt) : undefined) ??
      (createdMs !== undefined && createdMs > 0 ? new Date(createdMs).toISOString() : undefined)
    result.push({
      id,
      role: rawRole,
      text,
      ...(createdAt !== undefined ? { createdAt } : {}),
    })
  }
  return result
}

const OPENCODE_MESSAGES_PAGE_LIMIT = 200
const OPENCODE_MESSAGES_MAX_PAGES = 10

/**
 * 按时间正序（`order=asc`）拉取 OpenCode 会话全部消息（自动跟随 `cursor.next` 翻页）。
 * OpenCode `/api/session/:id/message` 缺省为 `order=desc`（最新在前），且带 `cursor` 时禁止同时带 `order`。
 */
export async function fetchSessionMessagesAsc(
  http: {
    request: (
      method: 'GET',
      path: string,
      body?: unknown,
    ) => Promise<{ status: number; body: string }>
    parseJson: (text: string) => unknown
  },
  sessionId: string,
  maxPages = OPENCODE_MESSAGES_MAX_PAGES,
): Promise<{ ok: true; messages: ExtractedSessionMessage[] } | { ok: false; status: number }> {
  const encoded = encodeURIComponent(sessionId)
  const messages: ExtractedSessionMessage[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < maxPages; page += 1) {
    const query =
      cursor === undefined
        ? `order=asc&limit=${OPENCODE_MESSAGES_PAGE_LIMIT}`
        : `cursor=${encodeURIComponent(cursor)}&limit=${OPENCODE_MESSAGES_PAGE_LIMIT}`
    const response = await http.request('GET', `/api/session/${encoded}/message?${query}`)
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, status: response.status }
    }
    const parsed = http.parseJson(response.body)
    const rawList = Array.isArray(parsed) ? parsed : dataArrayOf(parsed)
    messages.push(...extractSessionMessages(parsed))
    const nextCursor =
      isRecord(parsed) && isRecord(parsed.cursor) ? stringField(parsed.cursor.next) : undefined
    if (
      rawList.length < OPENCODE_MESSAGES_PAGE_LIMIT ||
      nextCursor === undefined ||
      seenCursors.has(nextCursor)
    ) {
      break
    }
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
  return { ok: true, messages }
}

export function buildOpencodeModelRef(
  rawModel: string,
  variant: string | undefined,
  runtime: EngineRuntime | null,
): OpencodeModelRef {
  if (runtime?.authMode === 'subscription') {
    const slash = rawModel.indexOf('/')
    if (slash > 0) {
      const providerID = rawModel.slice(0, slash)
      const id = rawModel.slice(slash + 1)
      return {
        id,
        providerID,
        ...(variant !== undefined ? { variant } : {}),
      }
    }
    return {
      id: rawModel,
      ...(variant !== undefined ? { variant } : {}),
    }
  }
  return {
    id: rawModel,
    providerID: runtime?.providerId ?? 'magpie',
    ...(variant !== undefined ? { variant } : {}),
  }
}

export function buildOpencodeCreateSessionBody(
  cwd: string,
  agent: string,
  runtime: EngineRuntime,
): Record<string, unknown> {
  const initialModel =
    runtime.model !== undefined ? buildOpencodeModelRef(runtime.model, undefined, runtime) : null
  return {
    location: { directory: cwd },
    agent,
    ...(initialModel !== null
      ? {
          model: {
            id: initialModel.id,
            ...(initialModel.providerID !== undefined
              ? { providerID: initialModel.providerID }
              : {}),
          },
        }
      : {}),
  }
}

export function parseOpencodeModelLimits(raw: unknown): Map<string, number> {
  const limits = new Map<string, number>()
  for (const item of dataArrayOf(raw)) {
    if (!isRecord(item)) continue
    const id = stringField(item.id)
    if (id === undefined) continue
    const providerID = stringField(item.providerID)
    const limit = isRecord(item.limit) ? numberField(item.limit.context) : undefined
    if (limit === undefined || limit <= 0) continue
    const context = Math.trunc(limit)
    limits.set(id, context)
    if (providerID !== undefined) limits.set(`${providerID}/${id}`, context)
  }
  return limits
}

export function lookupOpencodeModelLimit(
  limits: ReadonlyMap<string, number>,
  model: OpencodeModelRef | null,
): number | undefined {
  if (model === null) return undefined
  if (model.providerID !== undefined) {
    const byProvider = limits.get(`${model.providerID}/${model.id}`)
    if (byProvider !== undefined) return byProvider
  }
  return limits.get(model.id)
}

export async function syncOpencodeSubscriptionAuth(
  dataDir: string,
  hostDataHome: string,
  enabled: boolean,
): Promise<void> {
  const linkPath = join(dataDir, 'opencode', 'auth.json')
  if (!enabled) {
    try {
      const st = await lstat(linkPath)
      if (st.isSymbolicLink()) await unlink(linkPath)
    } catch {
      // ignore
    }
    return
  }
  const hostAuth = join(hostDataHome, 'opencode', 'auth.json')
  const exists = await stat(hostAuth).then(
    s => s.isFile(),
    () => false,
  )
  if (!exists) return
  try {
    const st = await lstat(linkPath)
    if (st.isSymbolicLink()) {
      const target = await readlink(linkPath)
      if (target === hostAuth) return
      await unlink(linkPath)
    } else {
      return
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await mkdir(dirname(linkPath), { recursive: true, mode: 0o700 })
  await symlink(hostAuth, linkPath)
}

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
] as const

export function buildOpencodeSpawnEnv(params: {
  runtime: EngineRuntime
  tempDir: string
  storageDir: string
  dataDir: string
  cacheDir: string
  serverPassword: string
  planEnv?: Partial<Record<string, string>>
}): NodeJS.ProcessEnv {
  const { runtime, tempDir, storageDir, dataDir, cacheDir, serverPassword, planEnv } = params
  const proxyEnv: Record<string, string> = {}
  const needsProxy = runtime.authMode === 'subscription' || runtime.hasPlugins === true
  if (needsProxy) {
    for (const name of PROXY_ENV_KEYS) {
      const value = process.env[name]
      if (value !== undefined && value.length > 0) proxyEnv[name] = value
    }
  }
  const noProxyEntries = ['127.0.0.1', 'localhost', '::1', '100.64.0.0/10']
  if (runtime.providerBaseUrl !== undefined) {
    try {
      const parsed = new URL(runtime.providerBaseUrl)
      if (parsed.hostname.length > 0 && !noProxyEntries.includes(parsed.hostname)) {
        noProxyEntries.push(parsed.hostname)
      }
    } catch {
      // ignore invalid providerBaseUrl
    }
  }
  const noProxyValue = needsProxy ? noProxyEntries.join(',') : '*'
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    ...(process.env.LANG !== undefined ? { LANG: process.env.LANG } : {}),
    ...(process.env.SHELL !== undefined ? { SHELL: process.env.SHELL } : {}),
    ...proxyEnv,
    ...runtime.env,
    ...planEnv,
    HOME: join(tempDir, 'home'),
    TMPDIR: join(tempDir, 'tmp'),
    XDG_CONFIG_HOME: join(storageDir, 'config'),
    XDG_DATA_HOME: dataDir,
    XDG_STATE_HOME: join(storageDir, 'state'),
    XDG_CACHE_HOME: cacheDir,
    OPENCODE_CONFIG_DIR: runtime.configDir,
    OPENCODE_CONFIG: join(runtime.configDir, 'opencode.json'),
    OPENCODE_DB: join(storageDir, 'state', 'opencode.db'),
    OPENCODE_SERVER_PASSWORD: serverPassword,
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FILEWATCHER: '1',
    NO_PROXY: noProxyValue,
    no_proxy: noProxyValue,
  }
}
