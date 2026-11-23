import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  CHAT_ENGINE_MODES,
  MAX_CHAT_DELTA_CHARS,
  MAX_CHAT_TEXT_CHARS,
  type ChatApprovalDecision,
  type ChatApprovalKind,
  type ChatAttachment,
  type ChatCatalogAgent,
  type ChatCatalogCommand,
  type ChatCatalogCurrent,
  type ChatCatalogFeature,
  type ChatCatalogMcp,
  type ChatCatalogSkill,
  type ChatEngine,
  type ChatMessage,
  type ChatMode,
  type ChatQuestion,
  type ChatRevertState,
  type ChatTodoItem,
  type ChatToolDetail,
  type ChatToolStatus,
  type ChatUsageState,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import {
  AdapterConfirmError,
  type AdapterCatalog,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type EngineAdapter,
  type EngineRuntime,
  type EngineStartOptions,
  type QueueEditRequest,
  type SendPayload,
  type SetModelRequest,
} from '../contracts.js'

/**
 * OpenCode 2.2.x 引擎适配器。
 *
 * 实测（W0，`opencode 2.2.1`）：
 * - `opencode serve --hostname 127.0.0.1 --port <port>` 起 v2 HTTP 面；
 * - 所有 API 在 `/api/*` 下（`/api/session`、`/api/event`）；
 * - Basic Auth：用户名 `opencode`，密码取环境变量 `OPENCODE_SERVER_PASSWORD`；
 * - 轮次进 `POST /api/session/:id/prompt`（`{text}`），中断 `POST /api/session/:id/interrupt`，
 *   切 primary agent `POST /api/session/:id/agent`（`{agent}`），
 *   审批回传 `POST /api/session/:id/permission/:requestID/reply`（`{decision}`）。
 *
 * 事件按 `session.<domain>.<phase>` 命名：`session.text.delta` / `session.reasoning.delta` /
 * `session.tool.*` / `permission.asked` / `session.execution.succeeded|failed|interrupted`。
 * 本适配器只做「OpenCode 原生事件 → AdapterEvent」的转换，seq、日志与审批单写者归 host。
 */

const API_PREFIX = '/api'
const SERVER_USERNAME = 'opencode'
const MAX_SUMMARY_CHARS = 500
const READY_TIMEOUT_MS = 30_000
const TERMINATE_GRACE_MS = 3_000
const CATALOG_REFRESH_DEBOUNCE_MS = 120
const SHELL_OUTPUT_POLL_MS = 250
const SHELL_OUTPUT_FAST_MS = 10
/** 单次 shell 输出读取上限；远小于 MAX_CHAT_TEXT_CHARS，保证一帧放得下。 */
const SHELL_OUTPUT_LIMIT_BYTES = 64 * 1024
const SHELL_OUTPUT_MAX_BYTES = 32 * 1024 * 1024
/** OpenCode 的 primary agent 中可作为对话模式的取值（见协议 CHAT_ENGINE_MODES.opencode）。 */
const OPENCODE_CHAT_MODES = new Set<string>(CHAT_ENGINE_MODES.opencode.modes)
const OPENCODE_CATALOG_FEATURES: ChatCatalogFeature[] = [
  'usage',
  'todo',
  'compaction',
  'toolOutput',
  'reasoningEnd',
  'subagents',
  'mcpStatus',
  'skills',
  'question',
  'setModel',
  'commands',
  'shell',
  'mentions',
  'queue',
  'queueCancel',
  'steer',
  'interrupt',
  'fork',
  'revert',
  'compact',
  'export',
  'mcpControl',
  'childHistory',
]
const CATALOG_SIGNAL_EVENTS = new Set([
  'agent.updated',
  'command.updated',
  'skill.updated',
  'config.updated',
  'mcp.status.changed',
  'mcp.tools.changed',
  'model.updated',
  'provider.updated',
])

interface ActiveTurn {
  id: string
  text: string
  /** 当前 text part 在 `text` 里的起点（多步对话里每一步的 ordinal 都从 0 开始）。 */
  partStart: number
  /** 当前 text part 已累积的增量。 */
  partText: string
  rejected: boolean
  errorEmitted: boolean
}

interface PermissionChoice {
  kind: ChatApprovalKind
  tool: string
  summary: string
  target?: string
  command?: string
  /** 本对话内「同规则」匹配键；session 决定只记在 adapter 内存里，不回原生 always。 */
  ruleKey: string
}

interface OpencodeModelRef {
  id: string
  providerID?: string
  variant?: string
}

interface OpencodeTokenUsage {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  total: number
}

interface ReasoningBlock {
  blockId: string
  startedAt: number
  hadDelta: boolean
}

interface ShellPoll {
  shellID: string
  cursor: number
  timer: NodeJS.Timeout | null
  stopped: boolean
  /** 本 poll 已发出的字节（用于显式 shell 的最终 output）。 */
  outputText: string
}

/** 用户显式执行的 shell（`!cmd`）；原生事件里没有 assistant tool id，用合成 id 呈现。 */
interface ExplicitShell {
  toolId: string
  command: string
  startedAt: number
}

/** 已映射的原生表单（OpenCode form）。nativeRef 用 formID。 */
interface PendingForm {
  formID: string
  sessionID: string
  questions: ChatQuestion[]
}

type QueueDelivery = 'queue' | 'steer'

interface QueueEntry {
  inboxID: string
  clientMessageId: string
  preview: string
  delivery: QueueDelivery
  state: 'queued' | 'sending' | 'delivered' | 'cancelled' | 'failed'
  version: number
}

/** HTTP 请求失败时记录连接是否已建立，用于 V4 的送达分类。 */
class OpencodeRequestError extends Error {
  readonly sent: boolean

  constructor(message: string, sent: boolean) {
    super(message)
    this.name = 'OpencodeRequestError'
    this.sent = sent
  }
}

/**
 * start 阶段的失败分类。contracts.ts 的 `EngineAdapter.start` 只能抛 Error，
 * agent-host 目前统一记成 kind:'engine'；带上 kind 便于调用方/后续版本还原真实原因。
 */
export class OpencodeStartError extends Error {
  readonly kind: 'auth' | 'engine' | 'network'

  constructor(kind: 'auth' | 'engine' | 'network', message: string) {
    super(message)
    this.name = 'OpencodeStartError'
    this.kind = kind
  }
}

interface OpencodeFileDiff {
  file: string
  patch?: string
  additions?: number
  deletions?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeIntField(value: unknown): number | undefined {
  const parsed = numberField(value)
  if (parsed === undefined) return undefined
  const integer = Math.trunc(parsed)
  return integer >= 0 ? integer : undefined
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function findFreePort(): Promise<number> {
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

function formatPrompt(text: string, attachments: readonly ChatAttachment[]): string {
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

function summariseTool(name: string, input: unknown): string {
  const record = isRecord(input) ? input : {}
  const lower = name.toLowerCase()
  if (lower === 'subagent' || lower === 'task') {
    const description = stringField(record.description) ?? stringField(record.prompt)
    return truncate(
      `子代理${description !== undefined ? `：${description}` : ''}`,
      MAX_SUMMARY_CHARS,
    )
  }
  if (lower === 'todowrite') return '更新待办'
  if (lower === 'question') return '向你确认问题'
  const command = stringField(record.command)
  if (command !== undefined) return truncate(`运行命令 ${command}`, MAX_SUMMARY_CHARS)
  const path = stringField(record.path) ?? stringField(record.filePath) ?? stringField(record.file)
  if (path !== undefined) {
    if (name === 'read') return truncate(`读取文件 ${path}`, MAX_SUMMARY_CHARS)
    return truncate(`修改文件 ${path}`, MAX_SUMMARY_CHARS)
  }
  const pattern = stringField(record.pattern)
  if (pattern !== undefined) return truncate(`搜索 ${pattern}`, MAX_SUMMARY_CHARS)
  const query = stringField(record.query)
  if (query !== undefined) return truncate(`搜索网页 ${query}`, MAX_SUMMARY_CHARS)
  const url = stringField(record.url)
  if (url !== undefined) return truncate(`访问 ${url}`, MAX_SUMMARY_CHARS)
  return truncate(`调用工具 ${name}`, MAX_SUMMARY_CHARS)
}

function toolOutputOf(data: Record<string, unknown>): string | undefined {
  const content = data.content
  if (Array.isArray(content)) {
    const pieces: string[] = []
    for (const part of content) {
      if (!isRecord(part)) continue
      const text = stringField(part.text)
      if (text !== undefined) pieces.push(text)
    }
    // 完整输出交给 host；超过内联阈值时 host 会存 blob 并填 outputRef。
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

function modelRefOf(value: unknown): OpencodeModelRef | undefined {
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

function tokenUsageOf(value: unknown): OpencodeTokenUsage | undefined {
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

function usageTurnOf(tokens: OpencodeTokenUsage): ChatUsageState['turn'] {
  return {
    ...(tokens.input !== undefined ? { inputTokens: tokens.input } : {}),
    ...(tokens.output !== undefined ? { outputTokens: tokens.output } : {}),
    ...(tokens.reasoning !== undefined ? { thinkingTokens: tokens.reasoning } : {}),
    ...(tokens.cacheRead !== undefined ? { cacheReadTokens: tokens.cacheRead } : {}),
    ...(tokens.cacheWrite !== undefined ? { cacheWriteTokens: tokens.cacheWrite } : {}),
    totalTokens: tokens.total,
  }
}

function dataArrayOf(value: unknown): unknown[] {
  if (!isRecord(value) || !Array.isArray(value.data)) return []
  return value.data
}

function mcpStateOf(record: Record<string, unknown>): ChatCatalogMcp | undefined {
  const name = stringField(record.name)
  if (name === undefined) return undefined
  const status = stringField(record.status)
  if (status === 'connected' || status === 'pending' || status === 'disabled') {
    return { name, state: status }
  }
  if (status === 'needs_auth' || status === 'needs-auth') {
    // 不做 OAuth：needs-auth 对外映射为 failed，并说明原因。
    return { name, state: 'failed', error: '不支持 OAuth 认证。' }
  }
  const error = stringField(record.error)
  return {
    name,
    state: 'failed',
    ...(error !== undefined ? { error: truncate(error, 4000) } : {}),
  }
}

function todoItemsOf(value: unknown): ChatTodoItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: ChatTodoItem[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const text = stringField(item.content) ?? stringField(item.text)
    const status = stringField(item.status)
    if (text === undefined || status === undefined) continue
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed' && status !== 'cancelled') {
      continue
    }
    items.push({ text: text.slice(0, 4000), status })
    if (items.length >= 200) break
  }
  return items
}

function diffFiles(value: unknown): OpencodeFileDiff[] {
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
  // 同 action + 同一组资源才视为「本对话的同一规则」。顺序无关，避免引擎重排导致漏匹配。
  return `${action}\u0000${[...targets].sort().join('\u0000')}`
}

function mapPermission(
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
      summary: truncate(`调用工具 ${action}${first !== undefined ? `：${first}` : ''}`, MAX_SUMMARY_CHARS),
      ...(first !== undefined ? { target: first } : {}),
      ruleKey,
    }
  }
  return {
    kind: 'other',
    tool: action,
    summary: truncate(`工具请求：${action}${first !== undefined ? ` ${first}` : ''}`, MAX_SUMMARY_CHARS),
    ...(first !== undefined ? { target: first } : {}),
    ruleKey,
  }
}

interface ToolPresentation {
  kind?: string
  detail?: ChatToolDetail
}

/** 把工具名与输入映射到 chat.v3 的 kind/detail；detail 必须与协议 schema 完全匹配。 */
function toolPresentation(name: string, input: unknown, metadata?: unknown): ToolPresentation {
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
    const subagentType = stringField(record.agent)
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

/** 子代理工具（OpenCode 的 subagent）通过 metadata.sessionID 绑定子会话。 */
function isSubagentTool(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === 'subagent' || lower === 'task'
}

type FormMapping = { questions: ChatQuestion[] } | { unsupported: string }

/**
 * 把 OpenCode form 映射成协议问题（V4/V12）。
 *
 * 锁定版本只验证了 string / multiselect 两类问题字段；number/integer/boolean/external、
 * 条件字段和隐藏字段一律按「不支持」取消原生表单，避免把无法正确往返的输入展示给用户。
 * 选项值强制取表单的 value（V12：OpenCode 已把它固定成 label）。
 */
function mapFormQuestions(form: Record<string, unknown>): FormMapping {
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
        ...(optionDescription !== undefined ? { description: optionDescription.slice(0, 4000) } : {}),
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

function previewOf(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return truncate(compact, 500)
}

/** 协议问题回答 → OpenCode form reply 的 answer（单选取单值，多选取数组）。 */
function buildFormAnswer(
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

function isGitWorktree(cwd: string): Promise<boolean> {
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

interface ExtractedSessionMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt?: string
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

function extractSessionMessages(raw: unknown): ExtractedSessionMessage[] {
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
    const createdAt =
      stringField(item.createdAt) ??
      stringField(item.at) ??
      (info !== null ? stringField(info.createdAt) : undefined)
    result.push({
      id,
      role: rawRole,
      text,
      ...(createdAt !== undefined ? { createdAt } : {}),
    })
  }
  return result
}

class OpencodeEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'opencode'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly pendingApprovals = new Map<string, PermissionChoice>()
  private readonly answeredRefs = new Set<string>()
  /** 「本对话都允许」的规则只存在 adapter 内存里；绝不回原生 `always`（会写进项目）。 */
  private readonly sessionRules = new Set<string>()
  private readonly toolNames = new Map<string, string>()
  private readonly toolInputs = new Map<string, unknown>()
  private readonly emittedDiffs = new Set<string>()
  /** 工具开始时间（本地计时，用于 chat.v3 durationMs）。 */
  private readonly toolStartedAt = new Map<string, number>()
  /** 子会话 ID → 父工具调用 ID（OpenCode subagent 的 metadata.sessionID）。 */
  private readonly childParents = new Map<string, string>()
  private readonly shellPolls = new Map<string, ShellPoll>()
  /** 显式 shell（`!cmd`）的 shellID → 合成 tool 呈现。 */
  private readonly explicitShells = new Map<string, ExplicitShell>()
  private readonly pendingShellCommands: string[] = []
  /** `/api/model` 的上下文上限：同时按 `provider/id` 与 `id` 登记。 */
  private readonly modelLimits = new Map<string, number>()
  /** 原生表单（问题卡）：nativeRef(formID) → 已映射的问题与所属 session。 */
  private readonly pendingForms = new Map<string, PendingForm>()
  /** 适配器已主动回答/取消的表单；原生回执用来区分「自己做的」和「别处撤销的」。 */
  private readonly answeredForms = new Set<string>()
  /** OpenCode inbox 全量队列（按 inboxID 去重）。 */
  private readonly queueItems = new Map<string, QueueEntry>()
  private readonly clientQueueIds = new Map<string, string>()
  /** 命令端点不返回 inbox id；enqueued 事件按入队顺序补 clientMessageId。 */
  private readonly pendingQueueSends: Array<{
    clientMessageId: string
    preview: string
    delivery: QueueDelivery
  }> = []
  private readonly anchoredUserMessageIds = new Set<string>()
  private idleWaiters: Array<() => void> = []

  private runtime: EngineRuntime | null = null
  private cwd = ''
  private mode: ChatMode = 'build'
  private sessionId: string | null = null
  private activeTurn: ActiveTurn | null = null
  private turnCounter = 0
  private port = 0
  private serverPassword = ''
  private secrets: string[] = []
  private tempDir: string | null = null
  private familyDir: string | null = null
  private revertVersion = 0
  private reconcilingSse = false
  private reconnectingSse = false
  private bufferedSseEvents: unknown[] = []
  private child: ChildProcess | null = null
  private childExited = false
  private exitedEmitted = false
  private closing = false
  private networkErrorEmitted = false
  private stderrTail = ''
  private sseReq: ClientRequest | null = null
  private sseRes: IncomingMessage | null = null
  private signal: AbortSignal | null = null
  private readonly abortListener: () => void

  private currentModel: OpencodeModelRef | null = null
  private currentAgent: string | null = null
  /** 运行中切换的模式：下一条消息发出前再应用。 */
  private pendingAgent: string | null = null
  private stepModel: OpencodeModelRef | null = null
  private lastModelSignature: string | null = null
  private lastUsageTokens: number | null = null
  private reasoningBlock: ReasoningBlock | null = null
  private catalogTimer: NodeJS.Timeout | null = null
  private catalogBusy = false
  private catalogDirty = false

  constructor() {
    this.abortListener = () => {
      void this.close()
    }
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.runtime !== null) throw new Error('opencode adapter already started')
    if (options.signal.aborted) throw new Error('opencode adapter start aborted')
    this.runtime = options.runtime
    this.cwd = options.cwd
    this.mode = options.mode
    this.familyDir = options.familyDir ?? null
    this.serverPassword = randomBytes(24).toString('hex')
    this.secrets = [
      ...new Set(
        [...Object.values(options.runtime.env), this.serverPassword].filter(
          value => value.length >= 8,
        ),
      ),
    ].sort((a, b) => b.length - a.length)

    this.tempDir = await mkdtemp(join(tmpdir(), `starhive-opencode-${options.chatId}-`))
    const storageDir = this.familyDir ?? this.tempDir
    await Promise.all([
      mkdir(join(this.tempDir, 'home'), { recursive: true, mode: 0o700 }),
      mkdir(join(this.tempDir, 'tmp'), { recursive: true, mode: 0o700 }),
      ...['config', 'data', 'state', 'cache'].map(name =>
        mkdir(join(storageDir, name), { recursive: true, mode: 0o700 }),
      ),
    ])

    options.signal.addEventListener('abort', this.abortListener, { once: true })
    this.signal = options.signal
    try {
      this.port = await findFreePort()
      await this.spawnServer(options)
      await this.waitReady()
      await this.openEventStream()
      this.sessionId = await this.resolveSession(options.resumeId)
      if (options.resumeId !== undefined) {
        await this.applyMode(this.mode)
        await this.preloadAnchoredMessages(this.sessionId)
      }
      this.queue.push({ type: 'engine_session', resumeId: this.sessionId })
      await this.loadModelLimits()
      await this.refreshSessionState()
      // 目录读取不阻塞启动；稍后推 catalog，host 也会在 chat.catalog 时按需调用。
      void this.refreshCatalogAndEmit()
    } catch (error) {
      options.signal.removeEventListener('abort', this.abortListener)
      await this.terminateChild()
      await this.removeTempDir()
      throw this.redactError(error)
    }
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(payload: SendPayload): Promise<void> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const sessionId = this.sessionId
    if (sessionId === null) throw new Error('opencode session is not started')

    const delivery = payload.delivery

    if (payload.command !== undefined) {
      await this.sendCommand(sessionId, payload)
      return
    }
    if (payload.shell !== undefined) {
      await this.sendShell(sessionId, payload.shell.command)
      return
    }

    if (this.activeTurn !== null && delivery === 'interrupt') {
      await this.interruptForSend()
    }

    if (this.activeTurn !== null) {
      if (delivery !== 'queue' && delivery !== 'steer') {
        throw new Error('opencode adapter already has an active turn')
      }
      await this.flushPendingAgent()
      const response = await this.postPrompt(sessionId, payload, delivery)
      if (response.status < 200 || response.status >= 300) {
        throw this.redactError(
          new Error(`opencode prompt failed with HTTP ${response.status}`),
        )
      }
      this.noteQueuedPrompt(response.body, payload, delivery)
      return
    }

    await this.flushPendingAgent()
    const turn = this.beginTurn()
    try {
      const response = await this.postPrompt(sessionId, payload)
      if (response.status < 200 || response.status >= 300) {
        this.failActiveTurn(
          'failed',
          responseErrorKind(response.status),
          `发送消息失败（HTTP ${response.status}）`,
        )
        throw new Error(`opencode prompt failed with HTTP ${response.status}`)
      }
      await this.syncLatestUserAnchor(sessionId, payload.clientMessageId, response.body)
    } catch (error) {
      if (this.activeTurn === turn) {
        this.failActiveTurn('failed', 'network', describe(error))
      }
      throw this.redactError(error)
    }
  }

  private async sendCommand(sessionId: string, payload: SendPayload): Promise<void> {
    const command = payload.command
    if (command === undefined) return
    const delivery = payload.delivery
    if (this.activeTurn !== null && delivery === 'interrupt') {
      await this.interruptForSend()
    }
    const queued =
      this.activeTurn !== null &&
      (delivery === 'queue' || delivery === 'steer')
    if (this.activeTurn !== null && !queued) {
      throw new Error('opencode adapter already has an active turn')
    }
    await this.flushPendingAgent()
    const body: Record<string, unknown> = {
      name: command.name,
      text: command.args ?? '',
      ...(queued && delivery !== undefined ? { delivery } : {}),
    }
    const turn = queued ? null : this.beginTurn()
    const pendingSend =
      queued && payload.clientMessageId !== undefined
        ? {
            clientMessageId: payload.clientMessageId,
            preview: previewOf(`/${command.name}${command.args !== undefined ? ` ${command.args}` : ''}`),
            delivery: delivery as QueueDelivery,
          }
        : undefined
    if (pendingSend !== undefined) {
      this.pendingQueueSends.push(pendingSend)
      if (this.pendingQueueSends.length > 64) this.pendingQueueSends.shift()
    }
    try {
      const response = await this.request(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/command`,
        body,
      )
      if (response.status < 200 || response.status >= 300) {
        if (turn !== null) {
          this.failActiveTurn(
            'failed',
            responseErrorKind(response.status),
            `执行命令失败（HTTP ${response.status}）`,
          )
        }
        throw new Error(`opencode command failed with HTTP ${response.status}`)
      }
    } catch (error) {
      if (pendingSend !== undefined) {
        const index = this.pendingQueueSends.indexOf(pendingSend)
        if (index >= 0) this.pendingQueueSends.splice(index, 1)
      }
      if (turn !== null && this.activeTurn === turn) {
        this.failActiveTurn('failed', 'network', describe(error))
      }
      throw this.redactError(error)
    }
  }

  private async sendShell(sessionId: string, command: string): Promise<void> {
    this.pendingShellCommands.push(command)
    if (this.pendingShellCommands.length > 64) this.pendingShellCommands.shift()
    let response: { status: number; body: string }
    try {
      response = await this.request(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/shell`,
        { command },
      )
    } catch (error) {
      this.removePendingShell(command)
      throw this.redactError(error)
    }
    if (response.status < 200 || response.status >= 300) {
      this.removePendingShell(command)
      throw new Error(`opencode shell failed with HTTP ${response.status}`)
    }
  }

  private removePendingShell(command: string): void {
    const index = this.pendingShellCommands.indexOf(command)
    if (index >= 0) this.pendingShellCommands.splice(index, 1)
  }

  private beginTurn(): ActiveTurn {
    const turnId = `turn-${++this.turnCounter}`
    const turn: ActiveTurn = {
      id: turnId,
      text: '',
      partStart: 0,
      partText: '',
      rejected: false,
      errorEmitted: false,
    }
    this.activeTurn = turn
    this.queue.push({ type: 'turn_started', turnId })
    return turn
  }

  private buildPromptBody(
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
          ? {
              description: `第 ${mention.startLine}-${mention.endLine ?? mention.startLine} 行`,
            }
          : {}),
        ...(index >= 0
          ? { mention: { start: index, end: index + token.length, text: token } }
          : {}),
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

  private postPrompt(
    sessionId: string,
    payload: SendPayload,
    delivery?: QueueDelivery,
  ): Promise<{ status: number; body: string }> {
    return this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      this.buildPromptBody(payload, delivery),
    )
  }

  private async flushPendingAgent(): Promise<void> {
    const agent = this.pendingAgent
    if (agent === null) return
    await this.applyMode(agent)
    this.pendingAgent = null
  }

  private async interruptForSend(): Promise<void> {
    const idle = this.waitForIdle()
    try {
      await this.interrupt()
    } catch (error) {
      await idle.catch(() => undefined)
      throw error
    }
    await idle
  }

  private waitForIdle(timeoutMs = 30_000): Promise<void> {
    if (this.activeTurn === null) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter(item => item !== done)
        reject(new Error('等待 OpenCode 空闲超时'))
      }, timeoutMs)
      const done = (): void => {
        clearTimeout(timer)
        resolve()
      }
      this.idleWaiters.push(done)
    })
  }

  private resolveIdleWaiters(): void {
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const waiter of waiters) waiter()
  }

  async interrupt(): Promise<void> {
    if (this.sessionId === null || this.activeTurn === null) return
    try {
      const response = await this.request(
        'POST',
        `/api/session/${encodeURIComponent(this.sessionId)}/interrupt`,
        {},
      )
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`opencode interrupt failed with HTTP ${response.status}`)
      }
    } catch (error) {
      throw this.redactError(error)
    }
  }

  async setMode(mode: ChatMode): Promise<void> {
    if (this.sessionId === null) {
      this.mode = mode
      this.currentAgent = mode
      return
    }
    if (this.activeTurn !== null) {
      // 运行中只记录目标 agent；下一条消息发出前再落原生切换（V6）。
      this.mode = mode
      this.currentAgent = mode
      this.pendingAgent = mode
      this.scheduleCatalogRefresh()
      return
    }
    await this.applyMode(mode)
    this.mode = mode
    this.currentAgent = mode
    this.pendingAgent = null
    this.scheduleCatalogRefresh()
  }

  async setModel(req: SetModelRequest): Promise<void> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const sessionId = this.sessionId
    if (sessionId === null) throw new Error('opencode session is not started')
    // 当前所有模型都经 magpie 目录下发；id 即模型别名（可能含 `/`）。
    const model: OpencodeModelRef = {
      id: req.model,
      providerID: 'magpie',
      ...(req.variant !== undefined ? { variant: req.variant } : {}),
    }
    const response = await this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/model`,
      {
        model: {
          id: model.id,
          providerID: model.providerID,
          ...(model.variant !== undefined ? { variant: model.variant } : {}),
        },
      },
    ).catch(error => {
      throw this.redactError(error)
    })
    if (response.status < 200 || response.status >= 300) {
      // 失败不改 current：只有 2xx 才更新本地模型并通知。
      throw new Error(`切换 OpenCode 模型失败（HTTP ${response.status}）`)
    }
    this.noteCurrentModel(model, true)
    this.scheduleCatalogRefresh()
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const sessionId = this.sessionId
    if (sessionId === null) throw new Error('opencode session is not started')
    if (req.op === 'replace' && (req.text === undefined || req.text.trim().length === 0)) {
      throw new Error('替换排队项缺少文本')
    }
    const entry = this.queueEntryFor(req.clientMessageId)
    if (entry === undefined) throw new Error('排队项已失效')
    if (entry.state === 'delivered' || entry.state === 'cancelled' || entry.state === 'failed') {
      throw new Error('排队项已结束')
    }
    const path = `/api/session/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(entry.inboxID)}`
    if (req.op === 'replace') {
      const nextText = req.text as string
      // V5：先删除原排队项，确认 2xx 后才补发新项，保证绝不会「原项与新项双送达」。
      const delRes = await this.request('DELETE', path).catch(error => {
        throw this.redactError(error)
      })
      if (delRes.status < 200 || delRes.status >= 300) {
        throw new Error(`原排队项已送达或无法取消，替换已中止（HTTP ${delRes.status}）`)
      }
      const oldInboxID = entry.inboxID
      const nextVersion = entry.version + 1
      const delivery = entry.delivery
      this.queueItems.delete(oldInboxID)
      const postRes = await this.postPrompt(
        sessionId,
        { text: nextText, delivery, clientMessageId: req.clientMessageId },
        delivery,
      ).catch(error => {
        this.clientQueueIds.delete(req.clientMessageId)
        this.emitQueue()
        throw this.redactError(error)
      })
      if (postRes.status < 200 || postRes.status >= 300) {
        this.clientQueueIds.delete(req.clientMessageId)
        this.emitQueue()
        throw new Error(`替换 OpenCode 排队项失败（HTTP ${postRes.status}）`)
      }
      const parsed = this.parseJson(postRes.body)
      const newInboxID =
        (isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined) ??
        `${oldInboxID}-r${nextVersion}`
      this.queueItems.set(newInboxID, {
        inboxID: newInboxID,
        clientMessageId: req.clientMessageId,
        preview: previewOf(nextText),
        delivery,
        state: 'queued',
        version: nextVersion,
      })
      this.clientQueueIds.set(req.clientMessageId, newInboxID)
      this.emitQueue()
      return
    }
    const response =
      req.op === 'cancel'
        ? await this.request('DELETE', path).catch(error => {
            throw this.redactError(error)
          })
        : await this.request('PATCH', path, { delivery: 'steer' }).catch(error => {
            throw this.redactError(error)
          })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`编辑 OpenCode 排队项失败（HTTP ${response.status}）`)
    }
    if (req.op === 'cancel') {
      entry.state = 'cancelled'
      entry.version += 1
    } else {
      entry.delivery = 'steer'
      entry.version += 1
    }
    this.emitQueue()
  }

  async fork(req: {
    nativeSession: string
    userUuid?: string
    prevUuid?: string
    messageId?: string
    familyDir?: string
  }): Promise<{
    resumeId: string
    restoredInput?: string
    initialMessages?: Array<{
      role: 'user' | 'assistant'
      text: string
      at?: string
      opencode?: { messageId: string }
    }>
  }> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const messageId = req.messageId
    if (messageId === undefined || messageId.length === 0) {
      throw new Error('缺少 OpenCode 分叉消息锚点')
    }
    const parentMessagesRaw = await this.getJson(
      `/api/session/${encodeURIComponent(req.nativeSession)}/message`,
    )
    const parentMessages = extractSessionMessages(parentMessagesRaw)
    const targetMessage = parentMessages.find(item => item.id === messageId)
    const restoredInput =
      targetMessage !== undefined && targetMessage.text.length > 0 ? targetMessage.text : undefined

    const response = await this.request(
      'POST',
      `/api/session/${encodeURIComponent(req.nativeSession)}/fork`,
      { before: messageId },
    ).catch(error => {
      throw this.redactError(error)
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`分叉 OpenCode 会话失败（HTTP ${response.status}）`)
    }
    const parsed = this.parseJson(response.body)
    const forkedId =
      isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
    if (forkedId === undefined) {
      throw new Error('分叉 OpenCode 会话失败：响应缺少会话 ID')
    }

    const childMessagesRaw = await this.getJson(
      `/api/session/${encodeURIComponent(forkedId)}/message`,
    )
    const childMessages = extractSessionMessages(childMessagesRaw)
    const initialMessages = childMessages.map(item => ({
      role: item.role,
      text: item.text,
      ...(item.createdAt !== undefined ? { at: item.createdAt } : {}),
      ...(item.role === 'user' ? { opencode: { messageId: item.id } } : {}),
    }))

    return {
      resumeId: forkedId,
      ...(restoredInput !== undefined ? { restoredInput } : {}),
      initialMessages,
    }
  }

  async revert(req: {
    op: 'stage' | 'clear' | 'commit'
    messageId?: string
  }): Promise<ChatRevertState> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const sessionId = this.sessionId
    if (sessionId === null) throw new Error('opencode session is not started')
    if (req.op === 'stage') {
      if (req.messageId === undefined || req.messageId.length === 0) {
        throw new Error('暂存回退缺少消息锚点')
      }
      const inGit = await isGitWorktree(this.cwd)
      const response = await this.request(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/revert/stage`,
        { messageID: req.messageId, files: true },
      ).catch(error => {
        throw this.redactError(error)
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`暂存 OpenCode 回退失败（HTTP ${response.status}）`)
      }
      const parsed = this.parseJson(response.body)
      const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : parsed
      const files = diffFiles(data).map(item => item.file)
      if (!inGit) {
        this.queue.push({
          type: 'notice',
          level: 'warn',
          code: 'revert_files_unsupported',
          message: '非 git 目录不支持回退代码文件，仅回退对话历史',
        })
      }
      this.revertVersion += 1
      return {
        staged: true,
        version: this.revertVersion,
        messageId: req.messageId,
        ...(files.length > 0 ? { files } : {}),
      }
    }
    if (req.op === 'clear') {
      const response = await this.request(
        'DELETE',
        `/api/session/${encodeURIComponent(sessionId)}/revert`,
      ).catch(error => {
        throw this.redactError(error)
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`撤销 OpenCode 回退失败（HTTP ${response.status}）`)
      }
      this.revertVersion += 1
      return { staged: false, version: this.revertVersion }
    }
    const response = await this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/revert/commit`,
      {},
    ).catch(error => {
      throw this.redactError(error)
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`提交 OpenCode 回退失败（HTTP ${response.status}）`)
    }
    this.revertVersion += 1
    return { staged: false, version: this.revertVersion }
  }

  async compact(): Promise<void> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const sessionId = this.sessionId
    if (sessionId === null) throw new Error('opencode session is not started')
    const response = await this.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/compact`,
      {},
    ).catch(error => {
      throw this.redactError(error)
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`触发 OpenCode 压缩失败（HTTP ${response.status}）`)
    }
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (this.closing) throw new Error('opencode adapter is closed')
    if (req.op === 'toggle') {
      if (req.name === undefined || req.name.length === 0 || typeof req.enabled !== 'boolean') {
        throw new Error('MCP 启停缺少名称或目标状态')
      }
      const action = req.enabled ? 'connect' : 'disconnect'
      const response = await this.request(
        'POST',
        `/api/mcp/${encodeURIComponent(req.name)}/${action}`,
        {},
      ).catch(error => {
        throw this.redactError(error)
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`切换 OpenCode MCP 失败（HTTP ${response.status}）`)
      }
    } else if (req.op === 'reconnect') {
      if (req.name === undefined || req.name.length === 0) {
        throw new Error('MCP 重连缺少名称')
      }
      const response = await this.request(
        'POST',
        `/api/mcp/${encodeURIComponent(req.name)}/reconnect`,
        {},
      ).catch(error => {
        throw this.redactError(error)
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`重连 OpenCode MCP 失败（HTTP ${response.status}）`)
      }
    }
    const mcpRaw = await this.getJson('/api/mcp')
    const list: ChatCatalogMcp[] = []
    for (const item of dataArrayOf(mcpRaw)) {
      if (!isRecord(item)) continue
      const state = mcpStateOf(item)
      if (state === undefined) continue
      list.push(state)
      if (list.length >= 256) break
    }
    this.scheduleCatalogRefresh()
    return list
  }

  async export(req: { format: 'markdown' | 'json' }): Promise<{ content: string; mime: string }> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const sessionId = this.sessionId
    if (sessionId === null) throw new Error('opencode session is not started')
    const [sessionRaw, messagesRaw] = await Promise.all([
      this.getJson(`/api/session/${encodeURIComponent(sessionId)}`),
      this.getJson(`/api/session/${encodeURIComponent(sessionId)}/message`),
    ])
    const sessionData = isRecord(sessionRaw) && isRecord(sessionRaw.data) ? sessionRaw.data : sessionRaw
    const messages = extractSessionMessages(messagesRaw)
    if (req.format === 'json') {
      return {
        content: JSON.stringify(
          {
            session: sessionData ?? { id: sessionId },
            messages,
          },
          null,
          2,
        ),
        mime: 'application/json',
      }
    }
    const title =
      (isRecord(sessionData) ? stringField(sessionData.title) : undefined) ?? `对话 ${sessionId}`
    const lines: string[] = [`# ${title}`, '']
    for (const msg of messages) {
      lines.push(`## ${msg.role === 'user' ? '用户' : '助手'}`)
      lines.push('')
      lines.push(msg.text)
      lines.push('')
    }
    return {
      content: lines.join('\n'),
      mime: 'text/markdown',
    }
  }

  async diff(req: {
    scope: 'turn' | 'chat'
    messageId?: string
    opencode?: { messageId?: string; nextMessageId?: string }
  }): Promise<{ patch: string; added: number; removed: number; truncated?: boolean }> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const sessionId = this.sessionId
    if (sessionId === null) throw new Error('opencode session is not started')
    const params = new URLSearchParams()
    if (req.scope === 'turn' && req.opencode?.messageId !== undefined) {
      params.set('from', req.opencode.messageId)
      if (req.opencode.nextMessageId !== undefined) {
        params.set('to', req.opencode.nextMessageId)
      }
    }
    const query = params.size > 0 ? `?${params.toString()}` : ''
    const response = await this.request(
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}/diff${query}`,
    ).catch(error => {
      throw this.redactError(error)
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`读取 OpenCode diff 失败（HTTP ${response.status}）`)
    }
    const parsed = this.parseJson(response.body)
    const files = diffFiles(isRecord(parsed) && parsed.data !== undefined ? parsed.data : parsed)
    let added = 0
    let removed = 0
    const patches: string[] = []
    for (const file of files) {
      added += file.additions ?? 0
      removed += file.deletions ?? 0
      if (file.patch !== undefined && file.patch.length > 0) {
        patches.push(file.patch)
      } else {
        patches.push(`--- a/${file.file}\n+++ b/${file.file}`)
      }
    }
    return {
      patch: patches.join('\n'),
      added,
      removed,
    }
  }

  async childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<{ messages: ChatMessage[]; nextCursor?: string }> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const response = await this.request(
      'GET',
      `/api/session/${encodeURIComponent(req.childRef)}/message`,
    ).catch(error => {
      throw this.redactError(error)
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`读取子会话历史失败（HTTP ${response.status}）`)
    }
    const all = extractSessionMessages(this.parseJson(response.body))
    const offset =
      req.cursor !== undefined && /^\d+$/.test(req.cursor) ? Number.parseInt(req.cursor, 10) : 0
    const pageSize = 50
    const slice = all.slice(offset, offset + pageSize)
    const now = new Date().toISOString()
    const messages: ChatMessage[] = slice.map(item => ({
      id: item.id,
      role: item.role,
      text: item.text,
      at: item.createdAt ?? now,
    }))
    const nextOffset = offset + slice.length
    return {
      messages,
      ...(nextOffset < all.length ? { nextCursor: String(nextOffset) } : {}),
    }
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    if (this.sessionId === null) throw new Error('opencode session is not started')
    // 原生的 `always` 会持久写进项目（影响其他对话），本对话允许只回 `once` 并记在内存里。
    const reply = decision === 'session' ? 'once' : decision
    const pending = this.pendingApprovals.get(nativeRef)
    this.answeredRefs.add(nativeRef)
    if (decision === 'reject' && this.activeTurn !== null) this.activeTurn.rejected = true
    let response: { status: number; body: string }
    try {
      response = await this.request(
        'POST',
        `/api/session/${encodeURIComponent(this.sessionId)}/permission/${encodeURIComponent(nativeRef)}/reply`,
        { decision: reply },
      )
    } catch (error) {
      this.answeredRefs.delete(nativeRef)
      if (decision === 'reject' && this.activeTurn !== null) this.activeTurn.rejected = false
      throw this.confirmError(error)
    }
    if (response.status < 200 || response.status >= 300) {
      this.answeredRefs.delete(nativeRef)
      if (decision === 'reject' && this.activeTurn !== null) this.activeTurn.rejected = false
      // 服务端明确拒绝：确定未生效，允许用户重试。
      throw new AdapterConfirmError(
        'not-sent',
        `opencode permission reply failed with HTTP ${response.status}`,
      )
    }
    if (decision === 'session' && pending !== undefined) this.sessionRules.add(pending.ruleKey)
    this.pendingApprovals.delete(nativeRef)
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    const pending = this.pendingForms.get(nativeRef)
    if (pending === undefined) {
      throw new AdapterConfirmError('not-sent', '问题已失效或已被回答')
    }
    if (response.status === 'answered' && response.answers === undefined) {
      throw new AdapterConfirmError('not-sent', '问题回答缺少答案')
    }
    this.answeredForms.add(nativeRef)
    const path = `/api/session/${encodeURIComponent(pending.sessionID)}/form/${encodeURIComponent(pending.formID)}`
    let result: { status: number; body: string }
    try {
      if (response.status === 'cancelled') {
        result = await this.request('DELETE', path, { message: '用户取消' })
      } else {
        const answer = buildFormAnswer(pending.questions, response.answers ?? {})
        result = await this.request('POST', `${path}/reply`, { answer })
      }
    } catch (error) {
      this.answeredForms.delete(nativeRef)
      const confirm = this.confirmError(error)
      // 结果未知时 host 会记 expired、不再重试；丢掉本地 pending，避免原生回执再发一次撤销。
      if (confirm.delivery === 'unknown') this.pendingForms.delete(nativeRef)
      throw confirm
    }
    if (result.status < 200 || result.status >= 300) {
      this.answeredForms.delete(nativeRef)
      throw new AdapterConfirmError(
        'not-sent',
        `opencode form reply failed with HTTP ${result.status}`,
      )
    }
    this.pendingForms.delete(nativeRef)
  }

  private confirmError(error: unknown): AdapterConfirmError {
    if (error instanceof AdapterConfirmError) return error
    const message = this.redactText(describe(error))
    if (error instanceof OpencodeRequestError && !error.sent) {
      // 连接在发送前就被拒：确定未发出，host 会恢复 pending 供用户重试。
      return new AdapterConfirmError('not-sent', message)
    }
    return new AdapterConfirmError('unknown', message)
  }

  async catalog(): Promise<AdapterCatalog> {
    const [commandsRaw, agentsRaw, skillsRaw, mcpRaw, sessionRaw] = await Promise.all([
      this.getJson('/api/command'),
      this.getJson('/api/agent'),
      this.getJson('/api/skill'),
      this.getJson('/api/mcp'),
      this.sessionId === null
        ? Promise.resolve(undefined)
        : this.getJson(`/api/session/${encodeURIComponent(this.sessionId)}`),
    ])

    const commands: ChatCatalogCommand[] = []
    for (const item of dataArrayOf(commandsRaw)) {
      if (!isRecord(item)) continue
      const name = stringField(item.name)
      if (name === undefined) continue
      const description = stringField(item.description)
      commands.push({
        name: name.slice(0, 128),
        ...(description !== undefined ? { description: description.slice(0, 2000) } : {}),
      })
      if (commands.length >= 256) break
    }

    const agents: ChatCatalogAgent[] = []
    for (const item of dataArrayOf(agentsRaw)) {
      if (!isRecord(item)) continue
      if (item.hidden === true) continue
      if (item.mode === 'subagent') continue
      const id = stringField(item.id)
      const name = stringField(item.name) ?? id
      if (id === undefined || name === undefined) continue
      const description = stringField(item.description)
      agents.push({
        name: name.slice(0, 128),
        ...(description !== undefined ? { description: description.slice(0, 2000) } : {}),
        // 自定义 primary agent 不带 mode；只有可切换的引擎模式才公布 mode。
        ...(OPENCODE_CHAT_MODES.has(id) ? { mode: id } : {}),
      })
      if (agents.length >= 256) break
    }

    const skills: ChatCatalogSkill[] = []
    for (const item of dataArrayOf(skillsRaw)) {
      if (!isRecord(item)) continue
      const id = stringField(item.id)
      const name = stringField(item.name) ?? id
      if (name === undefined) continue
      const description = stringField(item.description)
      skills.push({
        name: name.slice(0, 128),
        ...(description !== undefined ? { description: description.slice(0, 2000) } : {}),
      })
      if (skills.length >= 256) break
    }

    const mcp: ChatCatalogMcp[] = []
    for (const item of dataArrayOf(mcpRaw)) {
      if (!isRecord(item)) continue
      const state = mcpStateOf(item)
      if (state === undefined) continue
      mcp.push(state)
      if (mcp.length >= 256) break
    }

    const sessionInfo = isRecord(sessionRaw) && isRecord(sessionRaw.data) ? sessionRaw.data : null
    const sessionModel = sessionInfo !== null ? modelRefOf(sessionInfo.model) : undefined
    const sessionAgent = sessionInfo !== null ? stringField(sessionInfo.agent) : undefined
    if (sessionModel !== undefined) this.noteCurrentModel(sessionModel, false)
    // 运行中切换的目标 agent 还没落到原生；先展示目标，下一轮发送前再落盘。
    if (sessionAgent !== undefined && this.pendingAgent === null) this.currentAgent = sessionAgent

    const model = sessionModel ?? this.currentModel
    const current: ChatCatalogCurrent = {
      model: (model?.id ?? this.runtime?.model ?? 'default').slice(0, 200),
      ...(model?.variant !== undefined ? { variant: model.variant.slice(0, 64) } : {}),
      ...(this.currentAgent !== null ? { agent: this.currentAgent.slice(0, 128) } : {}),
      mode: this.mode,
    }
    return {
      features: [...OPENCODE_CATALOG_FEATURES],
      commands,
      current,
      agents,
      skills,
      mcp,
    }
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.signal?.removeEventListener('abort', this.abortListener)
    this.activeTurn = null
    this.resolveIdleWaiters()
    this.pendingForms.clear()
    this.answeredForms.clear()
    this.queueItems.clear()
    this.clientQueueIds.clear()
    this.pendingQueueSends.length = 0
    this.explicitShells.clear()
    this.pendingShellCommands.length = 0
    this.sessionRules.clear()
    this.finishReasoning()
    this.stopAllShellPolls()
    this.clearCatalogTimer()
    this.destroyEventStream()
    if (this.child !== null && !this.childExited) {
      this.child.kill('SIGTERM')
      const exitedGracefully = await this.waitForExit(TERMINATE_GRACE_MS)
      if (!exitedGracefully) {
        this.child.kill('SIGKILL')
        await this.waitForExit(1_000)
      }
    }
    if (!this.exitedEmitted) this.emitExited(this.child?.exitCode ?? null)
    this.queue.close()
    await this.removeTempDir()
  }

  // -------------------------------------------------------------------------
  // 子进程与 HTTP
  // -------------------------------------------------------------------------

  private async spawnServer(options: EngineStartOptions): Promise<void> {
    const runtime = options.runtime
    const tempDir = this.tempDir as string
    const storageDir = this.familyDir ?? tempDir
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      ...(process.env.LANG !== undefined ? { LANG: process.env.LANG } : {}),
      ...(process.env.SHELL !== undefined ? { SHELL: process.env.SHELL } : {}),
      ...runtime.env,
      HOME: join(tempDir, 'home'),
      TMPDIR: join(tempDir, 'tmp'),
      XDG_CONFIG_HOME: join(storageDir, 'config'),
      XDG_DATA_HOME: join(storageDir, 'data'),
      XDG_STATE_HOME: join(storageDir, 'state'),
      XDG_CACHE_HOME: join(storageDir, 'cache'),
      OPENCODE_CONFIG_DIR: runtime.configDir,
      OPENCODE_CONFIG: join(runtime.configDir, 'opencode.json'),
      OPENCODE_DB: join(storageDir, 'state', 'opencode.db'),
      OPENCODE_SERVER_PASSWORD: this.serverPassword,
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_FILEWATCHER: '1',
      NO_PROXY: '*',
      no_proxy: '*',
    }

    const child = spawn(
      runtime.binPath,
      ['serve', '--hostname', '127.0.0.1', '--port', String(this.port)],
      { cwd: options.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    this.child = child
    child.stdout?.on('data', () => undefined)
    child.stderr?.on('data', data => {
      const text = typeof data === 'string' ? data : data.toString('utf8')
      this.stderrTail = `${this.stderrTail}${text}`.slice(-8_000)
    })
    child.once('error', error => {
      this.childExited = true
      this.failNetwork(`OpenCode 启动失败：${describe(error)}`)
      this.emitExited(null)
      this.queue.close()
    })
    child.once('exit', code => {
      this.childExited = true
      this.activeTurn = null
      this.resolveIdleWaiters()
      this.emitExited(code)
      this.queue.close()
    })
  }

  private async waitReady(): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (this.childExited) {
        throw new Error(`OpenCode 启动失败：${this.stderrTail.trim() || '进程已退出'}`)
      }
      try {
        const response = await this.request('GET', '/api/session')
        if (response.status >= 200 && response.status < 300) return
        if (response.status === 401 || response.status === 403) {
          throw new Error('OpenCode 鉴权失败（OPENCODE_SERVER_PASSWORD）')
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes('鉴权失败')) throw error
      }
      await delay(200)
    }
    throw new Error(`OpenCode 启动超时：${this.stderrTail.trim() || '未就绪'}`)
  }

  private async openEventStream(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: this.port,
          method: 'GET',
          path: `${API_PREFIX}/event`,
          headers: {
            ...this.authHeaders(),
            accept: 'text/event-stream',
          },
        },
        response => {
          this.sseRes = response
          if (response.statusCode !== 200) {
            response.resume()
            reject(new Error(`OpenCode 事件流连接失败（HTTP ${response.statusCode ?? 0}）`))
            return
          }
          response.setEncoding('utf8')
          let buffer = ''
          response.on('data', chunk => {
            buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
            let index = buffer.indexOf('\n')
            while (index !== -1) {
              const line = buffer.slice(0, index).replace(/\r$/, '')
              buffer = buffer.slice(index + 1)
              if (line.startsWith('data:')) {
                const payload = line.slice(5).trim()
                if (payload.length > 0) {
                  try {
                    const parsed: unknown = JSON.parse(payload)
                    if (this.reconcilingSse) {
                      this.bufferedSseEvents.push(parsed)
                    } else {
                      this.handleEvent(parsed)
                    }
                  } catch {
                    // 非 JSON 帧忽略。
                  }
                }
              }
              index = buffer.indexOf('\n')
            }
          })
          response.on('error', () => {
            if (!this.closing && !this.childExited) {
              void this.recoverEventStream('OpenCode 事件流异常中断')
            }
          })
          response.on('end', () => {
            if (!this.closing && !this.childExited) {
              void this.recoverEventStream('OpenCode 事件流已断开')
            }
          })
          resolve()
        },
      )
      request.on('error', error => reject(this.redactError(error)))
      request.end()
      this.sseReq = request
    })
  }

  /**
   * V8 SSE 断线重连与状态恢复：
   * 1. 重建 `/api/event` 连接，重连期间到达的新 SSE 帧先入缓冲队列；
   * 2. 并行拉取 session / message / permission / form / inbox 权威快照；
   * 3. 权威快照中已消失的未决 permission/form 发 cancelled（由 host 置 expired），
   *    新出现的按 ID + 状态/版本去重补齐；
   * 4. 放行缓冲的 SSE 帧。
   */
  private async recoverEventStream(fallbackMessage: string): Promise<void> {
    if (this.closing || this.childExited || this.reconnectingSse) return
    this.reconnectingSse = true
    this.reconcilingSse = true
    this.bufferedSseEvents = []
    this.destroyEventStream()

    let reconnected = false
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (this.closing || this.childExited) break
      await delay(50 * (attempt + 1))
      if (this.closing || this.childExited) break
      try {
        await this.openEventStream()
        reconnected = true
        break
      } catch {
        // 继续重试。
      }
    }

    if (!reconnected) {
      this.reconcilingSse = false
      this.reconnectingSse = false
      this.bufferedSseEvents = []
      if (!this.closing && !this.childExited) {
        this.failNetwork(fallbackMessage)
      }
      return
    }

    try {
      await this.reconcileAfterSseReconnect()
    } finally {
      this.reconcilingSse = false
      this.reconnectingSse = false
      const pending = this.bufferedSseEvents
      this.bufferedSseEvents = []
      for (const frame of pending) {
        if (this.closing || this.childExited) break
        this.handleEvent(frame)
      }
    }
  }

  private async reconcileAfterSseReconnect(): Promise<void> {
    const sessionId = this.sessionId
    if (sessionId === null || this.closing || this.childExited) return
    const encoded = encodeURIComponent(sessionId)
    const [sessionRes, messagesRes, permissionsRes, formsRes, inboxRes] = await Promise.all([
      this.request('GET', `/api/session/${encoded}`).catch(() => null),
      this.request('GET', `/api/session/${encoded}/message`).catch(() => null),
      this.request('GET', `/api/session/${encoded}/permission`).catch(() => null),
      this.request('GET', `/api/session/${encoded}/form`).catch(() => null),
      this.request('GET', `/api/session/${encoded}/inbox`).catch(() => null),
    ])

    if (this.closing || this.childExited) return

    // 1. Permission 对账：已消失的未决审批置 cancelled（host 转 expired），新增的按 id 去重。
    if (permissionsRes !== null && permissionsRes.status >= 200 && permissionsRes.status < 300) {
      const list = dataArrayOf(this.parseJson(permissionsRes.body))
      const activeIds = new Set<string>()
      for (const item of list) {
        if (!isRecord(item)) continue
        const id = stringField(item.id)
        if (id === undefined) continue
        activeIds.add(id)
        if (!this.pendingApprovals.has(id) && !this.answeredRefs.has(id)) {
          this.handlePermissionAsked(item)
        }
      }
      for (const existingId of [...this.pendingApprovals.keys()]) {
        if (!activeIds.has(existingId)) {
          this.pendingApprovals.delete(existingId)
          this.queue.push({ type: 'approval_cancelled', nativeRef: existingId })
        }
      }
    }

    // 2. Form（问题卡）对账：已消失的未决问题置 cancelled（host 转 expired），新增的按 id 去重。
    if (formsRes !== null && formsRes.status >= 200 && formsRes.status < 300) {
      const list = dataArrayOf(this.parseJson(formsRes.body))
      const activeFormIds = new Set<string>()
      for (const item of list) {
        if (!isRecord(item)) continue
        const form = isRecord(item.form) ? item.form : item
        const id = stringField(form.id)
        if (id === undefined) continue
        activeFormIds.add(id)
        if (!this.pendingForms.has(id) && !this.answeredForms.has(id)) {
          this.handleFormCreated({
            form: {
              ...form,
              sessionID: stringField(form.sessionID) ?? sessionId,
            },
          })
        }
      }
      for (const existingId of [...this.pendingForms.keys()]) {
        if (!activeFormIds.has(existingId)) {
          this.pendingForms.delete(existingId)
          this.queue.push({ type: 'question_cancelled', nativeRef: existingId })
        }
      }
    }

    // 3. Inbox（排队项）对账：按 inboxID + state/delivery 去重更新。
    if (inboxRes !== null && inboxRes.status >= 200 && inboxRes.status < 300) {
      const list = dataArrayOf(this.parseJson(inboxRes.body))
      const activeInboxIds = new Set<string>()
      let changed = false
      for (const item of list) {
        if (!isRecord(item)) continue
        const inboxID = stringField(item.id) ?? stringField(item.inboxID)
        if (inboxID === undefined) continue
        activeInboxIds.add(inboxID)
        const payload = isRecord(item.payload) ? item.payload : item
        const metadata = isRecord(payload.metadata) ? payload.metadata : {}
        const text = stringField(payload.text) ?? ''
        const delivery: QueueDelivery = stringField(item.delivery) === 'steer' ? 'steer' : 'queue'
        const rawState = stringField(item.state) ?? stringField(item.status)
        const state: QueueEntry['state'] =
          rawState === 'sending' ||
          rawState === 'delivered' ||
          rawState === 'cancelled' ||
          rawState === 'failed'
            ? rawState
            : 'queued'
        const existing = this.queueItems.get(inboxID)
        if (existing === undefined) {
          const clientMessageId = stringField(metadata.clientMessageId) ?? inboxID
          this.queueItems.set(inboxID, {
            inboxID,
            clientMessageId,
            preview: previewOf(text),
            delivery,
            state,
            version: 1,
          })
          this.clientQueueIds.set(clientMessageId, inboxID)
          changed = true
        } else if (existing.state !== state || existing.delivery !== delivery) {
          existing.state = state
          existing.delivery = delivery
          existing.version += 1
          changed = true
        }
      }
      for (const [inboxID, entry] of this.queueItems) {
        if (!activeInboxIds.has(inboxID) && entry.state === 'queued') {
          entry.state = 'delivered'
          entry.version += 1
          changed = true
        }
      }
      if (changed) this.emitQueue()
    }

    // 4. Message 对账：补齐断线期间新增的用户消息锚点，并在轮次已结束时恢复最新助手回复。
    let latestAssistantText: string | undefined
    if (messagesRes !== null && messagesRes.status >= 200 && messagesRes.status < 300) {
      const messages = extractSessionMessages(this.parseJson(messagesRes.body))
      for (const msg of messages) {
        if (msg.role === 'user' && !this.anchoredUserMessageIds.has(msg.id)) {
          this.anchoredUserMessageIds.add(msg.id)
          this.queue.push({
            type: 'message_anchor',
            role: 'user',
            nativeSession: sessionId,
            opencode: { messageId: msg.id },
          })
        }
        if (msg.role === 'assistant' && msg.text.length > 0) {
          latestAssistantText = msg.text
        }
      }
    }

    // 5. Session 状态对账：若断线期间轮次已完成（idle），补齐缺失文本并结束本地 turn。
    if (sessionRes !== null && sessionRes.status >= 200 && sessionRes.status < 300) {
      const parsed = this.parseJson(sessionRes.body)
      const info = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null
      if (info !== null) {
        const statusObj = isRecord(info.status) ? info.status : null
        const status =
          stringField(info.status) ?? (statusObj !== null ? stringField(statusObj.type) : undefined)
        if (status === 'idle' && this.activeTurn !== null) {
          if (this.activeTurn.text.length === 0 && latestAssistantText !== undefined) {
            this.activeTurn.text = latestAssistantText.slice(0, MAX_CHAT_TEXT_CHARS)
          }
          this.finishTurn('completed')
        }
      }
    }
  }

  private async preloadAnchoredMessages(sessionId: string): Promise<void> {
    const raw = await this.getJson(`/api/session/${encodeURIComponent(sessionId)}/message`)
    for (const msg of extractSessionMessages(raw)) {
      if (msg.role === 'user') this.anchoredUserMessageIds.add(msg.id)
    }
  }

  private async syncLatestUserAnchor(
    sessionId: string,
    clientMessageId?: string,
    responseBody?: string,
  ): Promise<void> {
    let messageId: string | undefined
    const raw = await this.getJson(`/api/session/${encodeURIComponent(sessionId)}/message`)
    const messages = extractSessionMessages(raw)
    for (const msg of messages) {
      if (msg.role === 'user' && !this.anchoredUserMessageIds.has(msg.id)) {
        messageId = msg.id
      }
    }
    if (messageId === undefined && responseBody !== undefined) {
      const parsed = this.parseJson(responseBody)
      const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null
      const directId =
        data !== null
          ? (stringField(data.id) ??
            (isRecord(data.message) ? stringField(data.message.id) : undefined))
          : undefined
      if (directId !== undefined && !this.anchoredUserMessageIds.has(directId)) {
        messageId = directId
      }
    }
    if (messageId === undefined) return
    this.anchoredUserMessageIds.add(messageId)
    this.queue.push({
      type: 'message_anchor',
      role: 'user',
      ...(clientMessageId !== undefined ? { clientMessageId } : {}),
      nativeSession: sessionId,
      opencode: { messageId },
    })
  }

  private destroyEventStream(): void {
    const response = this.sseRes
    this.sseRes = null
    if (response !== null) {
      response.removeAllListeners('data')
      response.removeAllListeners('end')
      response.removeAllListeners('error')
      response.destroy()
    }
    this.sseReq?.destroy()
    this.sseReq = null
  }

  private async resolveSession(resumeId: string | undefined): Promise<string> {
    if (resumeId !== undefined && resumeId.length > 0) {
      let existing: { status: number; body: string }
      try {
        existing = await this.request('GET', `/api/session/${encodeURIComponent(resumeId)}`)
      } catch (error) {
        throw new OpencodeStartError('network', `恢复 OpenCode 会话失败：${describe(error)}`)
      }
      if (existing.status >= 200 && existing.status < 300) {
        const parsed = this.parseJson(existing.body)
        const id = isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
        return id ?? resumeId
      }
      if (existing.status === 404) {
        // 当前临时 DB 设计下重启必然丢上下文（根治见 P3 持久化）；但要明确告诉用户，
        // 不能静默换成一个全新对话。
        const created = await this.createSession()
        this.queue.push({
          type: 'error',
          kind: 'engine',
          message: '引擎原有上下文已丢失，已开始新的上下文',
        })
        return created
      }
      if (existing.status === 401 || existing.status === 403) {
        throw new OpencodeStartError('auth', `OpenCode 鉴权失败（HTTP ${existing.status}）`)
      }
      // 5xx / 其他非 404 失败都不新建会话：上下文是否丢失未知，静默新建会丢历史。
      throw new OpencodeStartError('engine', `恢复 OpenCode 会话失败（HTTP ${existing.status}）`)
    }
    return this.createSession()
  }

  private async createSession(): Promise<string> {
    const runtime = this.runtime as EngineRuntime
    const response = await this.request('POST', '/api/session', {
      title: 'starhive',
      location: { directory: this.cwd },
      agent: this.mode,
      ...(runtime.model !== undefined
        ? { model: { id: runtime.model, providerID: 'magpie' } }
        : {}),
    })
    if (response.status === 401 || response.status === 403) {
      throw new OpencodeStartError('auth', `OpenCode 鉴权失败（HTTP ${response.status}）`)
    }
    if (response.status < 200 || response.status >= 300) {
      throw new OpencodeStartError('engine', `创建 OpenCode 会话失败（HTTP ${response.status}）`)
    }
    const parsed = this.parseJson(response.body)
    const id = isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
    if (id === undefined) throw new OpencodeStartError('engine', '创建 OpenCode 会话失败：响应缺少 session id')
    return id
  }

  private async applyMode(mode: ChatMode): Promise<void> {
    if (this.sessionId === null) return
    const response = await this.request(
      'POST',
      `/api/session/${encodeURIComponent(this.sessionId)}/agent`,
      { agent: mode },
    )
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`切换 OpenCode 模式失败（HTTP ${response.status}）`)
    }
  }

  private authHeaders(): Record<string, string> {
    const token = Buffer.from(`${SERVER_USERNAME}:${this.serverPassword}`, 'utf8').toString('base64')
    return {
      authorization: `Basic ${token}`,
      'x-opencode-directory': this.cwd,
    }
  }

  private request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      // 连接建立（或请求写完）之后出错算「可能已送达」，否则算「确定未发出」。
      let sent = false
      let settled = false
      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        if (error instanceof OpencodeRequestError) reject(error)
        else reject(new OpencodeRequestError(describe(error), sent))
      }
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: this.port,
          method,
          path,
          headers: {
            ...this.authHeaders(),
            ...(payload !== undefined
              ? {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }
              : {}),
          },
        },
        response => {
          sent = true
          const chunks: Buffer[] = []
          response.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
          response.on('end', () => {
            if (settled) return
            settled = true
            resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
          })
          response.on('error', fail)
        },
      )
      request.once('socket', socket => {
        if (socket.connecting) socket.once('connect', () => { sent = true })
        else sent = true
      })
      request.once('finish', () => { sent = true })
      request.setTimeout(30_000, () => request.destroy(new Error('OpenCode 请求超时')))
      request.on('error', fail)
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }

  private parseJson(body: string): unknown {
    if (body.length === 0) return null
    try {
      return JSON.parse(body)
    } catch {
      return null
    }
  }

  /** 读取只读目录端点；失败一律返回 undefined（目录缺项不阻断对话）。 */
  private async getJson(path: string): Promise<unknown> {
    try {
      const response = await this.request('GET', path)
      if (response.status < 200 || response.status >= 300) return undefined
      return this.parseJson(response.body)
    } catch {
      return undefined
    }
  }

  private async loadModelLimits(): Promise<void> {
    const raw = await this.getJson('/api/model')
    const list = dataArrayOf(raw)
    if (list.length === 0) return
    this.modelLimits.clear()
    for (const item of list) {
      if (!isRecord(item)) continue
      const id = stringField(item.id)
      if (id === undefined) continue
      const providerID = stringField(item.providerID)
      const limit = isRecord(item.limit) ? numberField(item.limit.context) : undefined
      if (limit === undefined || limit <= 0) continue
      const context = Math.trunc(limit)
      this.modelLimits.set(id, context)
      if (providerID !== undefined) this.modelLimits.set(`${providerID}/${id}`, context)
    }
  }

  private modelLimitFor(model: OpencodeModelRef | null): number | undefined {
    if (model === null) return undefined
    if (model.providerID !== undefined) {
      const byProvider = this.modelLimits.get(`${model.providerID}/${model.id}`)
      if (byProvider !== undefined) return byProvider
    }
    return this.modelLimits.get(model.id)
  }

  /** 记录当前模型；签名变化时发 model_changed（未确定模型时什么也不发）。 */
  private noteCurrentModel(model: OpencodeModelRef, emit: boolean): void {
    this.currentModel = model
    const signature = `${model.providerID ?? ''}/${model.id}#${model.variant ?? ''}`
    if (!emit || signature === this.lastModelSignature) return
    this.lastModelSignature = signature
    this.queue.push({
      type: 'model_changed',
      model: model.id.slice(0, 200),
      ...(model.variant !== undefined ? { variant: model.variant.slice(0, 64) } : {}),
    })
  }

  private async refreshSessionState(): Promise<void> {
    if (this.sessionId === null) return
    const raw = await this.getJson(`/api/session/${encodeURIComponent(this.sessionId)}`)
    const info = isRecord(raw) && isRecord(raw.data) ? raw.data : null
    const model = info !== null ? modelRefOf(info.model) : undefined
    if (model !== undefined) {
      this.noteCurrentModel(model, true)
    } else if (this.runtime?.model !== undefined) {
      this.noteCurrentModel({ id: this.runtime.model }, true)
    }
    const agent = info !== null ? stringField(info.agent) : undefined
    if (agent !== undefined) this.currentAgent = agent
  }

  private scheduleCatalogRefresh(): void {
    if (this.closing) return
    if (this.catalogTimer !== null) clearTimeout(this.catalogTimer)
    this.catalogTimer = setTimeout(() => {
      this.catalogTimer = null
      void this.refreshCatalogAndEmit()
    }, CATALOG_REFRESH_DEBOUNCE_MS)
    this.catalogTimer.unref()
  }

  private clearCatalogTimer(): void {
    if (this.catalogTimer !== null) {
      clearTimeout(this.catalogTimer)
      this.catalogTimer = null
    }
  }

  private async refreshCatalogAndEmit(): Promise<void> {
    if (this.closing) return
    if (this.catalogBusy) {
      this.catalogDirty = true
      return
    }
    this.catalogBusy = true
    try {
      const catalog = await this.catalog()
      if (!this.closing) this.queue.push({ type: 'catalog', catalog })
    } catch {
      // 目录读取失败不影响对话；host 仍可按需调用 catalog()。
    } finally {
      this.catalogBusy = false
      if (this.catalogDirty && !this.closing) {
        this.catalogDirty = false
        this.scheduleCatalogRefresh()
      }
    }
  }

  // -------------------------------------------------------------------------
  // shell 实时输出（按字节 cursor 增量读取）
  // -------------------------------------------------------------------------

  private startShellPoll(toolId: string, shellID: string): void {
    if (this.closing || this.shellPolls.has(toolId)) return
    const poll: ShellPoll = { shellID, cursor: 0, timer: null, stopped: false, outputText: '' }
    this.shellPolls.set(toolId, poll)
    this.scheduleShellPoll(toolId, 0)
  }

  private scheduleShellPoll(toolId: string, delayMs: number): void {
    const poll = this.shellPolls.get(toolId)
    if (poll === undefined || poll.stopped || this.closing) return
    if (poll.timer !== null) clearTimeout(poll.timer)
    poll.timer = setTimeout(() => {
      poll.timer = null
      void this.pollShell(toolId)
    }, delayMs)
    poll.timer.unref()
  }

  private async fetchShellOutputChunk(
    toolId: string,
    poll: ShellPoll,
    ignoreStopped = false,
  ): Promise<'more' | 'idle' | 'stop'> {
    if ((!ignoreStopped && poll.stopped) || this.closing) return 'stop'
    let response: { status: number; body: string }
    try {
      response = await this.request(
        'GET',
        `/api/shell/${encodeURIComponent(poll.shellID)}/output?cursor=${poll.cursor}&limit=${SHELL_OUTPUT_LIMIT_BYTES}`,
      )
    } catch {
      return 'stop'
    }
    if ((!ignoreStopped && poll.stopped) || this.closing) return 'stop'
    if (response.status < 200 || response.status >= 300) return 'stop'
    const parsed = this.parseJson(response.body)
    const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null
    if (data === null) return 'stop'
    const output = stringField(data.output) ?? ''
    const serverCursor = numberField(data.cursor)
    const nextCursor =
      serverCursor !== undefined ? Math.trunc(serverCursor) : poll.cursor + Buffer.byteLength(output, 'utf8')
    if (output.length > 0) {
      if (nextCursor <= poll.cursor) {
        // cursor 没有前进：不再重复发送相同字节。
        return 'stop'
      }
      const text = output.slice(0, MAX_CHAT_TEXT_CHARS)
      poll.cursor = nextCursor
      poll.outputText = `${poll.outputText}${text}`.slice(0, MAX_CHAT_TEXT_CHARS)
      this.queue.push({ type: 'tool_output', id: toolId, cursor: nextCursor, text })
    } else if (serverCursor !== undefined && nextCursor > poll.cursor) {
      poll.cursor = nextCursor
    }
    if (poll.cursor >= SHELL_OUTPUT_MAX_BYTES) return 'stop'
    return data.truncated === true ? 'more' : 'idle'
  }

  private async pollShell(toolId: string): Promise<void> {
    const poll = this.shellPolls.get(toolId)
    if (poll === undefined || poll.stopped || this.closing) return
    const state = await this.fetchShellOutputChunk(toolId, poll)
    if (poll.stopped || this.closing) return
    if (state === 'stop') {
      this.stopShellPoll(toolId)
      return
    }
    this.scheduleShellPoll(toolId, state === 'more' ? SHELL_OUTPUT_FAST_MS : SHELL_OUTPUT_POLL_MS)
  }

  private stopShellPoll(toolId: string): void {
    const poll = this.shellPolls.get(toolId)
    if (poll === undefined) return
    poll.stopped = true
    if (poll.timer !== null) clearTimeout(poll.timer)
    poll.timer = null
    this.shellPolls.delete(toolId)
  }

  private stopShellPollForShell(shellID: string): void {
    for (const [toolId, poll] of this.shellPolls) {
      if (poll.shellID === shellID) this.stopShellPoll(toolId)
    }
  }

  private stopAllShellPolls(): void {
    for (const toolId of [...this.shellPolls.keys()]) this.stopShellPoll(toolId)
  }

  /** `payload.shell` 的原生开始事件：用合成 tool id 呈现并开始字节 cursor 轮询。 */
  private handleExplicitShellStarted(data: Record<string, unknown>): void {
    const shell = isRecord(data.shell) ? data.shell : data
    const shellID = stringField(shell.id)
    const command = stringField(shell.command)
    if (shellID === undefined || command === undefined) return
    const index = this.pendingShellCommands.indexOf(command)
    if (index < 0) return
    this.pendingShellCommands.splice(index, 1)
    const toolId = `shell-${shellID}`
    this.explicitShells.set(shellID, { toolId, command, startedAt: Date.now() })
    this.queue.push({
      type: 'tool_call',
      id: toolId,
      name: 'shell',
      status: 'running',
      summary: truncate(`运行命令 ${command}`, MAX_SUMMARY_CHARS),
      input: truncate(JSON.stringify({ command }), MAX_CHAT_TEXT_CHARS),
      kind: 'shell',
      detail: { command: command.slice(0, MAX_CHAT_TEXT_CHARS) },
    })
    this.startShellPoll(toolId, shellID)
  }

  private handleShellEnded(data: Record<string, unknown>): void {
    const shell = isRecord(data.shell) ? data.shell : data
    const shellID = stringField(shell.id)
    if (shellID === undefined) return
    const explicit = this.explicitShells.get(shellID)
    const poll = explicit !== undefined ? this.shellPolls.get(explicit.toolId) : undefined
    this.stopShellPollForShell(shellID)
    if (explicit === undefined) return
    this.explicitShells.delete(shellID)
    const exit = nonNegativeIntField(shell.exit)
    const command = stringField(shell.command) ?? explicit.command
    void this.finishExplicitShell(explicit, poll, command, exit)
  }

  /**
   * 显式 shell 秒退时，`session.shell.ended` 可能早于首次轮询返回；
   * 结束前从当前 cursor 做最终补拉，避免短命令丢失输出。
   */
  private async finishExplicitShell(
    explicit: ExplicitShell,
    poll: ShellPoll | undefined,
    command: string,
    exit: number | undefined,
  ): Promise<void> {
    const finalPoll = poll ?? { shellID: explicit.toolId.slice('shell-'.length), cursor: 0, timer: null, stopped: true, outputText: '' }
    for (let round = 0; round < 4; round += 1) {
      if (this.closing) return
      const state = await this.fetchShellOutputChunk(explicit.toolId, finalPoll, true)
      if (state !== 'more') break
    }
    if (this.closing) return
    const output = finalPoll.outputText
    this.queue.push({
      type: 'tool_call',
      id: explicit.toolId,
      name: 'shell',
      status: exit === undefined || exit === 0 ? 'succeeded' : 'failed',
      summary: truncate(`运行命令 ${command}`, MAX_SUMMARY_CHARS),
      ...(output.length > 0 ? { output } : {}),
      kind: 'shell',
      detail: {
        command: command.slice(0, MAX_CHAT_TEXT_CHARS),
        ...(exit !== undefined ? { exitCode: exit } : {}),
      },
      durationMs: Math.max(0, Date.now() - explicit.startedAt),
    })
  }

  // -------------------------------------------------------------------------
  // 思考块 / 待办 / 用量
  // -------------------------------------------------------------------------

  private reasoningKey(data: Record<string, unknown>): string | undefined {
    const messageID = stringField(data.assistantMessageID)
    if (messageID === undefined) return undefined
    const ordinal = numberField(data.ordinal) ?? 0
    return `reason-${messageID}-${Math.trunc(ordinal)}`
  }

  private beginReasoning(key: string): ReasoningBlock {
    this.finishReasoning()
    const block: ReasoningBlock = { blockId: key, startedAt: Date.now(), hadDelta: false }
    this.reasoningBlock = block
    return block
  }

  private finishReasoning(): void {
    const block = this.reasoningBlock
    this.reasoningBlock = null
    if (block === null || !block.hadDelta) return
    this.queue.push({
      type: 'reasoning_end',
      blockId: block.blockId,
      durationMs: Math.max(0, Math.floor(Date.now() - block.startedAt)),
    })
  }

  private emitTodo(items: ChatTodoItem[] | undefined): void {
    if (items === undefined) return
    if (this.activeTurn === null) return
    this.queue.push({ type: 'todo', items })
  }

  private handleStepStarted(data: Record<string, unknown>): void {
    this.finishReasoning()
    const model = modelRefOf(data.model)
    if (model !== undefined) {
      this.stepModel = model
      this.noteCurrentModel(model, true)
    } else {
      this.stepModel = this.currentModel
    }
    const agent = stringField(data.agent)
    if (agent !== undefined && agent !== this.currentAgent && this.pendingAgent === null) {
      this.currentAgent = agent
      this.scheduleCatalogRefresh()
    }
  }

  private handleStepFinished(data: Record<string, unknown>): void {
    this.finishReasoning()
    const tokens = tokenUsageOf(data.tokens)
    if (tokens === undefined) return
    this.lastUsageTokens = tokens.total
    const model = this.stepModel ?? this.currentModel
    const limit = this.modelLimitFor(model)
    const usage: ChatUsageState = {
      turn: usageTurnOf(tokens),
      context: {
        usedTokens: tokens.total,
        ...(limit !== undefined ? { limitTokens: limit } : {}),
      },
      ...(model !== null ? { model: model.id.slice(0, 200) } : {}),
    }
    this.queue.push({ type: 'usage', ...usage })
  }

  private handleCompaction(
    phase: 'started' | 'completed' | 'failed',
    data: Record<string, unknown>,
  ): void {
    const trigger = data.reason === 'manual' ? 'manual' : 'auto'
    const preTokens = phase === 'started' ? this.lastUsageTokens : null
    this.queue.push({
      type: 'compaction',
      phase,
      trigger,
      ...(preTokens !== null ? { preTokens } : {}),
    })
  }

  // -------------------------------------------------------------------------
  // 事件映射
  // -------------------------------------------------------------------------

  private handleEvent(raw: unknown): void {
    if (!isRecord(raw)) return
    const type = stringField(raw.type)
    if (type === undefined) return
    const data = isRecord(raw.data) ? raw.data : {}
    const sessionID = stringField(data.sessionID)
    const fromRoot =
      sessionID === undefined || this.sessionId === null || sessionID === this.sessionId
    const childParent =
      sessionID !== undefined && this.sessionId !== null && sessionID !== this.sessionId
        ? this.childParents.get(sessionID)
        : undefined

    // 目录 / MCP / 模型来源变化的全局信号（不带 sessionID 也会到达）。
    if (CATALOG_SIGNAL_EVENTS.has(type)) {
      this.scheduleCatalogRefresh()
      if (type === 'model.updated' || type === 'provider.updated' || type === 'config.updated') {
        void this.loadModelLimits()
      }
    }

    if (type === 'session.model.selected') {
      if (!fromRoot) return
      const model = modelRefOf(data.model)
      if (model !== undefined) this.noteCurrentModel(model, true)
      this.scheduleCatalogRefresh()
      return
    }
    if (type === 'session.agent.selected') {
      if (!fromRoot) return
      const agent = stringField(data.agent)
      if (agent !== undefined && this.pendingAgent === null) {
        this.currentAgent = agent
        this.scheduleCatalogRefresh()
      }
      return
    }
    if (type === 'session.compaction.started') {
      if (fromRoot) this.handleCompaction('started', data)
      return
    }
    if (type === 'session.compaction.ended') {
      if (fromRoot) this.handleCompaction('completed', data)
      return
    }
    if (type === 'session.compaction.failed') {
      if (fromRoot) this.handleCompaction('failed', data)
      return
    }
    if (type === 'session.shell.started') {
      if (fromRoot) this.handleExplicitShellStarted(data)
      return
    }
    if (type === 'session.shell.ended') {
      if (fromRoot) this.handleShellEnded(data)
      return
    }

    if (type === 'permission.asked') {
      if (!fromRoot) return
      this.handlePermissionAsked(data)
      return
    }
    if (type === 'permission.replied') {
      if (!fromRoot) return
      this.handlePermissionReplied(data)
      return
    }
    // 表单可能来自子会话（ownerRef 记所属 sessionID），不能按 fromRoot 过滤。
    if (type === 'form.created') {
      this.handleFormCreated(data)
      return
    }
    if (type === 'form.replied') {
      this.handleFormReplied(data)
      return
    }
    if (type === 'form.cancelled') {
      this.handleFormCancelled(data)
      return
    }
    if (
      type === 'session.inbox.enqueued' ||
      type === 'session.inbox.delivered' ||
      type === 'session.inbox.cancelled' ||
      type === 'session.inbox.delivery.changed'
    ) {
      if (fromRoot) this.handleInboxEvent(type, data)
      return
    }
    if (type === 'session.error') {
      if (!fromRoot) return
      this.handleSessionError(data)
      return
    }
    if (type === 'session.idle') {
      if (!fromRoot) return
      this.finishTurn('completed')
      return
    }
    if (type === 'session.status') {
      if (!fromRoot) return
      const status = isRecord(data.status) ? data.status : null
      const state = stringField(data.status) ?? (status !== null ? stringField(status.type) : undefined)
      if (state === 'idle') this.finishTurn('completed')
      return
    }

    if (!fromRoot) {
      // 子会话：只做工具调用的父子关联，不混入父对话的文本/用量/待办。
      if (childParent === undefined) return
      switch (type) {
        case 'session.tool.input.started':
          this.handleToolInputStarted(data, childParent)
          break
        case 'session.tool.called':
          this.handleToolCalled(data, childParent)
          break
        case 'session.tool.progress':
          this.handleToolProgress(data, childParent)
          break
        case 'session.tool.success':
          this.handleToolFinished(data, 'succeeded', childParent)
          break
        case 'session.tool.failed':
          this.handleToolFinished(data, 'failed', childParent)
          break
        default:
          break
      }
      return
    }

    switch (type) {
      case 'session.step.started':
        this.handleStepStarted(data)
        this.resetTextPart()
        break
      case 'session.step.ended':
        this.handleStepFinished(data)
        break
      case 'session.step.failed':
        this.handleStepFinished(data)
        break
      case 'session.text.started':
        this.resetTextPart()
        break
      case 'session.text.delta':
        this.handleTextDelta(data)
        break
      case 'session.text.ended':
        this.handleTextEnded(data)
        break
      case 'session.reasoning.started':
        this.handleReasoningStarted(data)
        break
      case 'session.reasoning.delta':
        this.handleReasoningDelta(data)
        break
      case 'session.reasoning.ended':
        this.handleReasoningEnded(data)
        break
      case 'session.tool.input.started':
        this.handleToolInputStarted(data)
        break
      case 'session.tool.called':
        this.handleToolCalled(data)
        break
      case 'session.tool.progress':
        this.handleToolProgress(data)
        break
      case 'session.tool.success':
        this.handleToolFinished(data, 'succeeded')
        break
      case 'session.tool.failed':
        this.handleToolFinished(data, 'failed')
        break
      case 'session.diff':
        this.handleDiffEvent(data)
        break
      case 'session.execution.succeeded':
        this.finishTurn('completed')
        break
      case 'session.execution.started':
        // 排队项/插话落到引擎后可能没有本地 turn：由执行开始事件补一个。
        if (this.activeTurn === null) this.beginTurn()
        break
      case 'session.execution.interrupted':
        this.finishInterrupted()
        break
      case 'session.execution.failed':
        this.handleExecutionFailed(data)
        break
      default:
        break
    }
  }

  private resetTextPart(): void {
    const turn = this.activeTurn
    if (turn === null) return
    turn.partStart = turn.text.length
    turn.partText = ''
  }

  private handleTextDelta(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    const delta = stringField(data.delta)
    if (turn === null || delta === undefined) return
    const text = delta.slice(0, MAX_CHAT_DELTA_CHARS)
    if (text.length === 0) return
    turn.partText += text
    turn.text += text
    this.queue.push({ type: 'text_delta', text })
  }

  private handleTextEnded(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    const full = stringField(data.text)
    if (turn === null || full === undefined) return
    const prefix = turn.text.slice(0, turn.partStart)
    if (full.startsWith(turn.partText)) {
      const rest = full.slice(turn.partText.length)
      if (rest.length > 0) {
        this.queue.push({ type: 'text_delta', text: rest.slice(0, MAX_CHAT_DELTA_CHARS) })
      }
    }
    // 以 part 全文校正该段；前面步骤的文本保留。最终 assistant_message 会替换前端草稿。
    turn.partText = full
    turn.text = `${prefix}${full}`.slice(0, MAX_CHAT_TEXT_CHARS)
  }

  private handleReasoningStarted(data: Record<string, unknown>): void {
    if (this.activeTurn === null) return
    const key = this.reasoningKey(data)
    if (key === undefined) return
    this.beginReasoning(key)
  }

  private handleReasoningDelta(data: Record<string, unknown>): void {
    if (this.activeTurn === null) return
    const delta = stringField(data.delta)
    if (delta === undefined) return
    const text = delta.slice(0, MAX_CHAT_DELTA_CHARS)
    if (text.length === 0) return
    const key = this.reasoningKey(data)
    if (key === undefined) {
      this.queue.push({ type: 'reasoning_delta', text })
      return
    }
    const block =
      this.reasoningBlock !== null && this.reasoningBlock.blockId === key
        ? this.reasoningBlock
        : this.beginReasoning(key)
    block.hadDelta = true
    this.queue.push({ type: 'reasoning_delta', text, blockId: block.blockId })
  }

  private handleReasoningEnded(data: Record<string, unknown>): void {
    if (this.activeTurn === null) return
    const key = this.reasoningKey(data)
    const block = this.reasoningBlock
    if (block === null) return
    if (key !== undefined && block.blockId !== key) return
    const full = stringField(data.text)
    if (!block.hadDelta && full !== undefined && full.length > 0) {
      block.hadDelta = true
      this.queue.push({
        type: 'reasoning_delta',
        text: full.slice(0, MAX_CHAT_DELTA_CHARS),
        blockId: block.blockId,
      })
    }
    this.finishReasoning()
  }

  private handleToolInputStarted(data: Record<string, unknown>, parentId?: string): void {
    const turn = this.activeTurn
    const id = stringField(data.id)
    const name = stringField(data.name)
    if (turn === null || id === undefined || name === undefined) return
    this.toolNames.set(id, name)
    if (!this.toolStartedAt.has(id)) this.toolStartedAt.set(id, Date.now())
    this.queue.push({
      type: 'tool_call',
      id,
      name,
      status: 'started',
      summary: summariseTool(name, undefined),
      ...(parentId !== undefined ? { parentId } : {}),
    })
  }

  private handleToolCalled(data: Record<string, unknown>, parentId?: string): void {
    const turn = this.activeTurn
    const id = stringField(data.id)
    if (turn === null || id === undefined) return
    const name = this.toolNames.get(id) ?? 'tool'
    const input = data.input
    this.toolInputs.set(id, input)
    if (!this.toolStartedAt.has(id)) this.toolStartedAt.set(id, Date.now())
    const presentation = toolPresentation(name, input)
    if (parentId === undefined && isSubagentTool(name)) {
      const childSession = isRecord(input) ? stringField(input.sessionID) : undefined
      if (childSession !== undefined) this.bindChild(id, childSession)
    }
    const childRef = this.childRefFor(id)
    this.queue.push({
      type: 'tool_call',
      id,
      name,
      status: 'running',
      summary: summariseTool(name, input),
      ...(input !== undefined ? { input: truncate(JSON.stringify(input), MAX_CHAT_TEXT_CHARS) } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(childRef !== undefined ? { childRef } : {}),
    })
    if (parentId === undefined && name.toLowerCase() === 'todowrite') {
      this.emitTodo(todoItemsOf(isRecord(input) ? input.todos : undefined))
    }
  }

  private handleToolProgress(data: Record<string, unknown>, parentId?: string): void {
    const turn = this.activeTurn
    const id = stringField(data.id)
    if (turn === null || id === undefined) return
    const metadata = isRecord(data.metadata) ? data.metadata : {}
    const childSession = stringField(metadata.sessionID)
    if (parentId === undefined && childSession !== undefined) this.bindChild(id, childSession)
    const shellID = stringField(metadata.shellID)
    if (parentId === undefined && shellID !== undefined) this.startShellPoll(id, shellID)
  }

  private handleToolFinished(
    data: Record<string, unknown>,
    status: ChatToolStatus,
    parentId?: string,
  ): void {
    const turn = this.activeTurn
    const id = stringField(data.id)
    if (turn === null || id === undefined) return
    const name = this.toolNames.get(id) ?? 'tool'
    const input = this.toolInputs.get(id)
    const metadata = data.metadata
    const output = toolOutputOf(data)
    const presentation = toolPresentation(name, input, metadata)
    const startedAt = this.toolStartedAt.get(id)
    const durationMs =
      startedAt !== undefined ? Math.max(0, Math.floor(Date.now() - startedAt)) : undefined
    this.toolStartedAt.delete(id)
    this.stopShellPoll(id)
    const childSession = isRecord(metadata) ? stringField(metadata.sessionID) : undefined
    if (parentId === undefined && childSession !== undefined) this.bindChild(id, childSession)
    const childRef = this.childRefFor(id)
    if (parentId === undefined && isRecord(metadata)) {
      this.emitTodo(todoItemsOf(metadata.todos))
    }
    this.queue.push({
      type: 'tool_call',
      id,
      name,
      status,
      summary: summariseTool(name, input),
      ...(output !== undefined ? { output } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(childRef !== undefined ? { childRef } : {}),
    })
    if (parentId === undefined && status === 'succeeded') this.emitDiffs(diffFiles(metadata))
  }

  private childRefFor(toolId: string): string | undefined {
    for (const [childSession, parentId] of this.childParents) {
      if (parentId === toolId) return childSession
    }
    return undefined
  }

  /** 把子会话绑定到父工具调用，并在父卡上补发一次带 childRef 的更新。 */
  private bindChild(parentId: string, childSession: string): void {
    if (this.sessionId === null || childSession === this.sessionId) return
    const existing = this.childParents.get(childSession)
    this.childParents.set(childSession, parentId)
    if (existing === parentId) return
    const name = this.toolNames.get(parentId) ?? 'subagent'
    const input = this.toolInputs.get(parentId)
    const presentation = toolPresentation(name, input)
    this.queue.push({
      type: 'tool_call',
      id: parentId,
      name,
      status: 'running',
      summary: summariseTool(name, input),
      ...(input !== undefined ? { input: truncate(JSON.stringify(input), MAX_CHAT_TEXT_CHARS) } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
      childRef: childSession,
    })
  }

  private handleDiffEvent(data: Record<string, unknown>): void {
    const direct = diffFiles(data)
    if (direct.length > 0) {
      this.emitDiffs(direct)
      return
    }
    const nested = diffFiles(data.diff)
    if (nested.length > 0) this.emitDiffs(nested)
  }

  private emitDiffs(files: readonly OpencodeFileDiff[]): void {
    for (const file of files) {
      const patch = file.patch !== undefined ? file.patch.slice(0, MAX_CHAT_TEXT_CHARS) : undefined
      const key = `${file.file}\u0000${file.additions ?? 0}\u0000${file.deletions ?? 0}\u0000${patch?.slice(0, 64) ?? ''}`
      if (this.emittedDiffs.has(key)) continue
      this.emittedDiffs.add(key)
      this.queue.push({
        type: 'file_diff',
        path: file.file,
        added: file.additions ?? 0,
        removed: file.deletions ?? 0,
        ...(patch !== undefined ? { patch } : {}),
      })
    }
  }

  private handlePermissionAsked(data: Record<string, unknown>): void {
    const id = stringField(data.id)
    if (id === undefined) return
    const action = stringField(data.action) ?? 'tool'
    const resources = Array.isArray(data.resources)
      ? data.resources.filter((item): item is string => typeof item === 'string')
      : []
    const files = diffFiles(data.metadata)
    if (files.length > 0) this.emitDiffs(files)
    const choice = mapPermission(action, resources, files)
    if (this.sessionRules.has(choice.ruleKey)) {
      // 本对话已允许过同一规则：直接回 once；不打扰用户，也不回原生 always。
      void this.autoAnswerPermission(id, choice)
      return
    }
    this.pendingApprovals.set(id, choice)
    this.emitApproval(id, choice)
  }

  private emitApproval(id: string, choice: PermissionChoice): void {
    this.queue.push({
      type: 'approval',
      nativeRef: id,
      kind: choice.kind,
      tool: choice.tool,
      summary: choice.summary,
      ...(choice.target !== undefined ? { target: choice.target } : {}),
      ...(choice.command !== undefined ? { command: choice.command } : {}),
      choices: ['once', 'session', 'reject'],
    })
  }

  private async autoAnswerPermission(id: string, choice: PermissionChoice): Promise<void> {
    const sessionId = this.sessionId
    if (sessionId === null) return
    this.answeredRefs.add(id)
    try {
      const response = await this.request(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(id)}/reply`,
        { decision: 'once' },
      )
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`opencode permission reply failed with HTTP ${response.status}`)
      }
    } catch {
      // 自动回传失败：退回人工确认，避免引擎侧请求一直挂着。
      this.answeredRefs.delete(id)
      this.pendingApprovals.set(id, choice)
      this.emitApproval(id, choice)
    }
  }

  private handlePermissionReplied(data: Record<string, unknown>): void {
    const requestID = stringField(data.requestID)
    if (requestID === undefined) return
    this.pendingApprovals.delete(requestID)
    if (this.answeredRefs.delete(requestID)) return
    this.queue.push({ type: 'approval_cancelled', nativeRef: requestID })
  }

  // -------------------------------------------------------------------------
  // 问题卡（OpenCode form）
  // -------------------------------------------------------------------------

  private handleFormCreated(data: Record<string, unknown>): void {
    const form = isRecord(data.form) ? data.form : null
    if (form === null) return
    const formID = stringField(form.id)
    const sessionID = stringField(form.sessionID)
    if (formID === undefined || sessionID === undefined) return
    if (this.pendingForms.has(formID)) return
    const mapping = mapFormQuestions(form)
    if ('unsupported' in mapping) {
      this.queue.push({
        type: 'notice',
        level: 'warn',
        code: 'question_unsupported',
        message: truncate(`该问题卡暂不支持：${mapping.unsupported}`, 500),
      })
      void this.cancelForm(sessionID, formID)
      return
    }
    this.pendingForms.set(formID, { formID, sessionID, questions: mapping.questions })
    this.queue.push({
      type: 'question',
      nativeRef: formID,
      ownerRef: sessionID,
      questions: mapping.questions,
    })
  }

  private handleFormReplied(data: Record<string, unknown>): void {
    const formID = stringField(data.id)
    if (formID === undefined) return
    if (this.answeredForms.delete(formID)) {
      this.pendingForms.delete(formID)
      return
    }
    if (this.pendingForms.delete(formID)) {
      this.queue.push({ type: 'question_cancelled', nativeRef: formID })
    }
  }

  private handleFormCancelled(data: Record<string, unknown>): void {
    const formID = stringField(data.id)
    if (formID === undefined) return
    if (this.answeredForms.delete(formID)) {
      this.pendingForms.delete(formID)
      return
    }
    if (this.pendingForms.delete(formID)) {
      this.queue.push({ type: 'question_cancelled', nativeRef: formID })
    }
  }

  private async cancelForm(sessionID: string, formID: string): Promise<void> {
    try {
      await this.request(
        'DELETE',
        `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`,
        { message: '该问题卡暂不支持' },
      )
    } catch {
      // 原生表单取消是尽力而为；失败时不打断对话。
    }
  }

  // -------------------------------------------------------------------------
  // 排队（OpenCode inbox）
  // -------------------------------------------------------------------------

  private noteQueuedPrompt(
    body: string,
    payload: SendPayload,
    delivery: QueueDelivery,
  ): void {
    const parsed = this.parseJson(body)
    const inboxID =
      isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
    if (inboxID === undefined) return
    const clientMessageId = payload.clientMessageId ?? inboxID
    const preview = previewOf(payload.text)
    const existing = this.queueItems.get(inboxID)
    if (existing !== undefined) {
      existing.clientMessageId = clientMessageId
      existing.preview = preview
      existing.delivery = delivery
      this.clientQueueIds.set(clientMessageId, inboxID)
    } else {
      this.queueItems.set(inboxID, {
        inboxID,
        clientMessageId,
        preview,
        delivery,
        state: 'queued',
        version: 1,
      })
      this.clientQueueIds.set(clientMessageId, inboxID)
    }
    this.emitQueue()
  }

  private handleInboxEvent(type: string, data: Record<string, unknown>): void {
    const inboxID = stringField(data.inboxID)
    if (inboxID === undefined) return
    if (type === 'session.inbox.enqueued') {
      const item = isRecord(data.item) ? data.item : {}
      const payload = isRecord(item.payload) ? item.payload : {}
      const metadata = isRecord(payload.metadata) ? payload.metadata : {}
      const text = stringField(payload.text) ?? ''
      let delivery: QueueDelivery = stringField(item.delivery) === 'steer' ? 'steer' : 'queue'
      let preview = previewOf(text)
      let clientMessageId =
        stringField(metadata.clientMessageId) ?? this.clientQueueIds.get(inboxID)
      if (clientMessageId === undefined) {
        // 命令端点没有 metadata：按入队顺序认领 clientMessageId。
        const index = this.pendingQueueSends.findIndex(pending => pending.preview === preview)
        const pending =
          index >= 0
            ? this.pendingQueueSends.splice(index, 1)[0]
            : this.pendingQueueSends.shift()
        if (pending !== undefined) {
          clientMessageId = pending.clientMessageId
          delivery = pending.delivery
          preview = pending.preview
        }
      }
      const resolvedId = clientMessageId ?? inboxID
      const entry = this.queueItems.get(inboxID)
      if (entry === undefined) {
        this.queueItems.set(inboxID, {
          inboxID,
          clientMessageId: resolvedId,
          preview,
          delivery,
          state: 'queued',
          version: 1,
        })
      } else {
        entry.clientMessageId = resolvedId
        entry.preview = preview
        entry.delivery = delivery
        if (entry.state === 'delivered' || entry.state === 'cancelled') {
          entry.state = 'queued'
          entry.version += 1
        }
      }
      this.clientQueueIds.set(resolvedId, inboxID)
      this.trimQueue()
      this.emitQueue()
      return
    }
    const entry = this.queueItems.get(inboxID)
    if (entry === undefined) return
    if (type === 'session.inbox.delivered') {
      if (entry.state !== 'delivered') {
        entry.state = 'delivered'
        entry.version += 1
        this.emitQueue()
      }
      if (this.sessionId !== null) {
        void this.syncLatestUserAnchor(this.sessionId, entry.clientMessageId)
      }
      // 排队项开始执行时若没有本地 turn，补一个以接收后续文本/工具事件。
      if (this.activeTurn === null) this.beginTurn()
      return
    }
    if (type === 'session.inbox.cancelled') {
      if (entry.state !== 'cancelled') {
        entry.state = 'cancelled'
        entry.version += 1
        this.emitQueue()
      }
      return
    }
    const nextDelivery = stringField(data.delivery) === 'steer' ? 'steer' : 'queue'
    if (entry.delivery !== nextDelivery) {
      entry.delivery = nextDelivery
      entry.version += 1
      this.emitQueue()
    }
  }

  private queueEntryFor(clientMessageId: string): QueueEntry | undefined {
    const inboxID = this.clientQueueIds.get(clientMessageId)
    return inboxID !== undefined ? this.queueItems.get(inboxID) : undefined
  }

  private trimQueue(): void {
    while (this.queueItems.size > 64) {
      let victim: QueueEntry | undefined
      for (const entry of this.queueItems.values()) {
        if (entry.state !== 'queued' && entry.state !== 'sending') {
          victim = entry
          break
        }
      }
      if (victim === undefined) {
        const first = this.queueItems.values().next()
        if (first.done) return
        victim = first.value
      }
      this.queueItems.delete(victim.inboxID)
      if (this.clientQueueIds.get(victim.clientMessageId) === victim.inboxID) {
        this.clientQueueIds.delete(victim.clientMessageId)
      }
    }
  }

  private emitQueue(): void {
    const items = [...this.queueItems.values()].slice(-64).map(entry => {
      const actions: Array<'cancel' | 'steer' | 'replace'> =
        entry.state !== 'queued'
          ? []
          : entry.delivery === 'steer'
            ? ['cancel', 'replace']
            : ['cancel', 'steer', 'replace']
      return {
        clientMessageId: entry.clientMessageId.slice(0, 128),
        preview: entry.preview,
        delivery: entry.delivery,
        state: entry.state,
        version: entry.version,
        actions,
      }
    })
    this.queue.push({ type: 'queue', items })
  }

  private handleSessionError(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    if (turn === null) return
    const message = this.errorMessageOf(data)
    const kind = /auth|unauthor|api[-_ ]?key|credential/i.test(message) ? 'auth' : 'engine'
    if (!turn.errorEmitted) {
      turn.errorEmitted = true
      this.queue.push({ type: 'error', kind, message: this.redactText(message) })
    }
    this.finishTurn('failed')
  }

  private handleExecutionFailed(data: Record<string, unknown>): void {
    const turn = this.activeTurn
    if (turn === null) return
    const message = this.errorMessageOf(data)
    if (!turn.errorEmitted) {
      turn.errorEmitted = true
      this.queue.push({ type: 'error', kind: 'engine', message: this.redactText(message) })
    }
    this.finishTurn('failed')
  }

  private finishInterrupted(): void {
    const turn = this.activeTurn
    if (turn === null) return
    if (turn.rejected) {
      this.finishTurn('failed', 'rejected')
      return
    }
    this.finishTurn('interrupted', 'user_interrupt')
  }

  private finishTurn(
    state: 'completed' | 'interrupted' | 'failed',
    reason?: 'rejected' | 'host_restart' | 'engine_exit' | 'user_interrupt' | 'user_close',
  ): void {
    this.finishReasoning()
    this.stopAllShellPolls()
    const turn = this.activeTurn
    if (turn === null) return
    this.activeTurn = null
    this.resolveIdleWaiters()
    if (turn.text.length > 0) {
      this.queue.push({ type: 'assistant_message', text: turn.text })
    }
    this.queue.push({
      type: 'turn_finished',
      turnId: turn.id,
      state,
      ...(reason !== undefined ? { reason } : {}),
    })
    this.toolNames.clear()
    this.toolInputs.clear()
    this.toolStartedAt.clear()
  }

  private failActiveTurn(
    state: 'completed' | 'interrupted' | 'failed',
    kind: 'auth' | 'network' | 'engine' | 'unsupported' | 'internal',
    message: string,
  ): void {
    const turn = this.activeTurn
    if (turn === null) return
    this.queue.push({ type: 'error', kind, message: this.redactText(message) })
    this.finishTurn(state)
  }

  private failNetwork(message: string): void {
    if (this.networkErrorEmitted) return
    this.networkErrorEmitted = true
    this.queue.push({ type: 'error', kind: 'network', message: this.redactText(message) })
    this.finishTurn('failed')
  }

  private errorMessageOf(data: Record<string, unknown>): string {
    const error = data.error
    if (isRecord(error)) {
      const message = stringField(error.message)
      if (message !== undefined) return truncate(message, MAX_CHAT_TEXT_CHARS)
      if (isRecord(error.data)) {
        const nested = stringField(error.data.message)
        if (nested !== undefined) return truncate(nested, MAX_CHAT_TEXT_CHARS)
      }
    }
    const message = stringField(data.message)
    return message !== undefined ? truncate(message, MAX_CHAT_TEXT_CHARS) : 'OpenCode 执行失败'
  }

  private emitExited(code: number | null): void {
    if (this.exitedEmitted) return
    this.exitedEmitted = true
    this.queue.push({ type: 'exited', code })
  }

  // -------------------------------------------------------------------------
  // 收尾与脱敏
  // -------------------------------------------------------------------------

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.child === null || this.childExited) return Promise.resolve(true)
    const child = this.child
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        child.removeListener('exit', onExit)
        resolve(false)
      }, timeoutMs)
      const onExit = (): void => {
        clearTimeout(timer)
        resolve(true)
      }
      child.once('exit', onExit)
    })
  }

  private async terminateChild(): Promise<void> {
    if (this.child !== null && !this.childExited) {
      this.child.kill('SIGTERM')
      const exited = await this.waitForExit(TERMINATE_GRACE_MS)
      if (!exited) {
        this.child.kill('SIGKILL')
        await this.waitForExit(1_000)
      }
    }
    this.destroyEventStream()
  }

  private async removeTempDir(): Promise<void> {
    const dir = this.tempDir
    this.tempDir = null
    if (dir !== null) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }

  private redactText(text: string): string {
    let result = text
    for (const secret of this.secrets) {
      if (secret.length === 0) continue
      result = result.split(secret).join('[REDACTED]')
    }
    return result
  }

  private redactError(error: unknown): Error {
    if (error instanceof OpencodeStartError) {
      const message = this.redactText(error.message)
      if (message === error.message) return error
      return new OpencodeStartError(error.kind, message)
    }
    if (error instanceof Error) {
      const message = this.redactText(error.message)
      if (message === error.message) return error
      return new Error(message)
    }
    return new Error(this.redactText(String(error)))
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function responseErrorKind(status: number): 'auth' | 'network' | 'engine' | 'internal' {
  if (status === 401 || status === 403) return 'auth'
  if (status >= 500) return 'engine'
  return 'internal'
}

export function createOpenCodeAdapter(): EngineAdapter {
  return new OpencodeEngineAdapter()
}
