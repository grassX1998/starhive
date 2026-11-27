import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  MAX_CHAT_TEXT_CHARS,
  MAX_PATH_CHARS,
  type ChatApprovalDecision,
  type ChatAttachment,
  type ChatCatalogCommand,
  type ChatCatalogMcp,
  type ChatCatalogModel,
  type ChatCatalogSkill,
  type ChatChildHistoryResponse,
  type ChatMention,
  type ChatMode,
  type ChatQuestion,
  type ChatSendDelivery,
  type ChatTodoItem,
  type ChatToolDetail,
  type ChatToolStatus,
  type ChatUsageState,
} from '@starhive/protocol'

import type { AcpMcpServer, AdapterEvent, SendPayload } from '../../contracts.js'
import { resolveAgyBrainDir } from '../../host/planWatcher.js'
import {
  paginateChildHistoryEntries,
  sanitizeChildHistoryMessage,
  type ChildHistoryEntry,
} from '../shared/childHistory.js'
import { buildUnifiedDiff } from '../shared/diff.js'

export const AGY_ARGS = ['acp']
export const CLIENT_INFO = { name: 'starhive', version: '0.1.0' } as const
export const PROTOCOL_VERSION = 1
export const REQUEST_TIMEOUT_MS = 30_000
export const CLOSE_GRACE_MS = 2_000
export const SIGTERM_GRACE_MS = 1_000
export const STDERR_TAIL_CHARS = 4_096
export const SUMMARY_LIMIT = 200
export const OUTPUT_LIMIT = 256 * 1024
export const DIFF_LINE_LIMIT = 2_000
export const DIFF_CONTEXT_LINES = 3
export const MAX_DIFF_PATCH_CHARS = 8_192

/** 已公布的原生模式（A6）；`auto` 需要 OS 终端沙箱，不公布。 */
export const AGY_NATIVE_MODES = ['default', 'accept-edits', 'plan'] as const
/**
 * 公开的模式集合：原生三项 + 适配层 `bypassPermissions`（引擎无此模式，不发
 * `session/set_mode`，由本适配器对 `session/request_permission` 直接回 allow，
 * 等价 CLI `--dangerously-skip-permissions`）。
 */
export const AGY_MODES = [...AGY_NATIVE_MODES, 'bypassPermissions'] as const
/** A6+：公布的能力（完整覆盖 ACP 命令、Skills、Mentions、问题卡、队列/插话与中断、思考时长、计划清单、压缩、MCP 状态、子代理历史与导出）。 */
export const AGY_FEATURES = [
  'usage',
  'toolOutput',
  'reasoningEnd',
  'interrupt',
  'setModel',
  'steer',
  'queue',
  'queueCancel',
  'commands',
  'question',
  'todo',
  'skills',
  'mentions',
  'compact',
  'mcpStatus',
  'subagents',
  'childHistory',
  'export',
] as const
export const QUEUE_PREVIEW_LIMIT = 500
/** 首个非空白字符 `/` 前插入的零宽空格：agy 不再把它当作命令展开（实测）。 */
export const AGY_SLASH_ESCAPE = '\u200b'

export interface AgyQueuedItem {
  clientMessageId: string
  version: number
  preview: string
  delivery: ChatSendDelivery
  payload: SendPayload
  state: 'queued' | 'sending'
}

export interface PendingPermission {
  id: string | number
  allowOptionId: string | undefined
  rejectOptionId: string | undefined
}

export interface AgyPendingQuestion {
  toolCallId: string
  questions: ChatQuestion[]
}

export interface ToolState {
  name: string
  kind: string
  title: string
  rawInput: Record<string, unknown>
  path: string | undefined
  /** 已上报的状态（同状态的重复 update 不再发 tool_call）。 */
  reported: ChatToolStatus | undefined
}

export interface ActiveTurn {
  turnId: string
  text: string
  /** 当前负责本轮收尾的最新 session/prompt 世代号；每次 steer 接管递增。 */
  promptGen: number
  /** steer 写入窗口内，旧世代若抢先结算则暂存结果，写入失败回退时补发收尾。 */
  steerWindow?: {
    prevGen: number
    outcome?: { result: unknown; error: Error | undefined }
  }
}

export interface DiffSummary {
  path: string
  added: number
  removed: number
  patch: string
}

export interface ToolPresentation {
  summary: string
  kind?: string
  detail?: ChatToolDetail
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isAgyMode(mode: string): mode is ChatMode {
  return (AGY_MODES as readonly string[]).includes(mode)
}

/** 是否为 agy 引擎原生模式（可经 `session/set_mode` 下发；bypassPermissions 不是）。 */
export function isAgyNativeMode(mode: string): mode is ChatMode {
  return (AGY_NATIVE_MODES as readonly string[]).includes(mode)
}

export function modeOf(result: unknown): string | undefined {
  if (!isRecord(result) || !isRecord(result.modes)) return undefined
  return typeof result.modes.currentModeId === 'string' ? result.modes.currentModeId : undefined
}

export function supportsSystemPromptAppend(init: unknown): boolean {
  if (!isRecord(init) || !isRecord(init.agentCapabilities)) return false
  const meta = init.agentCapabilities._meta
  if (!isRecord(meta) || !isRecord(meta.antigravity)) return false
  const systemPrompt = meta.antigravity.systemPrompt
  return isRecord(systemPrompt) && systemPrompt.append === true
}

/**
 * 普通 prompt 的首个非空白字符为 `/` 时，在它前面插入 U+200B：agy 会忽略前导空白后展开命令
 * （`/plan`、`/compact`…绕过类型化 op，V5/A5），零宽空格让它按纯文本送达。
 */
export function escapeLeadingSlash(text: string): string {
  return text.replace(/^(\s*)\//, `$1${AGY_SLASH_ESCAPE}/`)
}

/** 格式化 @提及（文件路径与可选行范围）为清晰上下文引用。 */
export function formatAgyMentions(mentions: readonly ChatMention[] | undefined): string {
  if (mentions === undefined || mentions.length === 0) return ''
  const lines = mentions.map(item => {
    const range =
      item.startLine !== undefined
        ? `:${item.startLine}${item.endLine !== undefined ? `-${item.endLine}` : ''}`
        : ''
    return `- @${item.path}${range}`
  })
  return `引用的文件上下文：\n${lines.join('\n')}`
}

/** 组装发给 ACP `session/prompt` 的正文：显式命令保留前导 `/`，普通 prompt 转义前导 `/`。 */
export function buildAgySendText(payload: SendPayload): string {
  const nonImageAttachments = (payload.attachments ?? []).filter(item => item.kind !== 'image')
  const mentionBlock = formatAgyMentions(payload.mentions)
  if (payload.command !== undefined) {
    const rawName = payload.command.name.replace(/^\/+/, '')
    const args = payload.command.args?.trim()
    const commandLine = `/${rawName}${args !== undefined && args.length > 0 ? ` ${args}` : ''}`
    const withAttachments = formatPrompt(commandLine, nonImageAttachments)
    return mentionBlock.length > 0 ? `${withAttachments}\n\n${mentionBlock}` : withAttachments
  }
  const withAttachments = formatPrompt(payload.text, nonImageAttachments)
  const combined =
    mentionBlock.length > 0
      ? withAttachments.length > 0
        ? `${withAttachments}\n\n${mentionBlock}`
        : mentionBlock
      : withAttachments
  return escapeLeadingSlash(combined)
}

/** 从隔离配置目录 `<configDir>/.agents/skills/<name>/SKILL.md` 扫描已下发的 Skills。 */
export async function scanAgyDirectorySkills(configDir: string): Promise<ChatCatalogSkill[]> {
  if (configDir.length === 0) return []
  const skillsDir = join(configDir, '.agents', 'skills')
  let entries
  try {
    entries = await readdir(skillsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const skills: ChatCatalogSkill[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const content = await readFile(join(skillsDir, entry.name, 'SKILL.md'), 'utf8')
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)
      let name = entry.name
      let description: string | undefined
      if (fm?.[1] !== undefined) {
        const nameMatch = /^name:\s*(.+)$/m.exec(fm[1])
        if (nameMatch?.[1] !== undefined && nameMatch[1].trim().length > 0) {
          name = nameMatch[1].trim().replace(/^['"]|['"]$/g, '')
        }
        const descMatch = /^description:\s*(.+)$/m.exec(fm[1])
        if (descMatch?.[1] !== undefined && descMatch[1].trim().length > 0) {
          description = descMatch[1].trim().replace(/^['"]|['"]$/g, '')
        }
      }
      skills.push({
        name: name.slice(0, 128),
        ...(description !== undefined ? { description: description.slice(0, 2000) } : {}),
        source: 'global',
      })
      if (skills.length >= 256) break
    } catch {
      // 跳过无 SKILL.md 的目录
    }
  }
  return skills
}

/** 将会话注入的 ACP MCP 配置转为 catalog.mcp 状态列表。 */
export function buildAgyMcpCatalog(servers: readonly AcpMcpServer[] | undefined): ChatCatalogMcp[] {
  if (servers === undefined || servers.length === 0) return []
  return servers.slice(0, 256).map(server => ({
    name: server.name.slice(0, 128),
    state: 'connected' as const,
  }))
}

/** 从 invoke_subagent 的工具输出中提取子会话 conversationId（用作 childRef）。 */
export function extractAgySubagentRef(rawOutput: unknown, outputText: string | undefined): string | undefined {
  if (isRecord(rawOutput)) {
    const direct =
      stringField(rawOutput.conversationId) ??
      stringField(rawOutput.conversation_id) ??
      stringField(rawOutput.sessionId)
    if (direct !== undefined && /^[A-Za-z0-9_-]{8,128}$/.test(direct)) return direct
  }
  if (outputText !== undefined && outputText.length > 0) {
    const match =
      /(?:conversationId|conversation_id|conversation:\/\/)\s*[:="']?\s*([0-9a-f-]{16,64}|[A-Za-z0-9_-]{12,64})/i.exec(
        outputText,
      )
    if (match?.[1] !== undefined) return match[1]
  }
  return undefined
}

/** 解析 Antigravity 子会话 transcript.jsonl 为结构化 ChildHistoryEntry[]。 */
export function parseAgyTranscriptEntries(raw: string): ChildHistoryEntry[] {
  const entries: ChildHistoryEntry[] = []
  const fallbackIso = new Date().toISOString()
  let index = 0
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    const roleRaw =
      typeof parsed.role === 'string'
        ? parsed.role.toLowerCase()
        : typeof parsed.type === 'string'
          ? parsed.type.toLowerCase()
          : ''
    const role: 'user' | 'assistant' | null =
      roleRaw === 'user' || roleRaw === 'human'
        ? 'user'
        : roleRaw === 'assistant' || roleRaw === 'model' || roleRaw === 'agent'
          ? 'assistant'
          : null
    if (role === null) continue
    let text = ''
    if (typeof parsed.text === 'string') {
      text = parsed.text
    } else if (typeof parsed.content === 'string') {
      text = parsed.content
    } else if (Array.isArray(parsed.content)) {
      text = parsed.content
        .map(part => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
        .filter(part => part.length > 0)
        .join('\n')
    }
    const clean = text.trim()
    if (clean.length === 0) continue
    const at =
      typeof parsed.timestamp === 'string' || typeof parsed.timestamp === 'number'
        ? parsed.timestamp
        : typeof parsed.at === 'string' || typeof parsed.at === 'number'
          ? parsed.at
          : undefined
    const id = typeof parsed.id === 'string' ? parsed.id : `agy-child-${index}`
    const msg = sanitizeChildHistoryMessage({ id, role, text: clean, at }, index, fallbackIso)
    index += 1
    entries.push({
      message: msg,
      events: [{ type: 'message', message: msg }],
    })
  }
  return entries
}

/** 解析 ACP `available_commands_update.availableCommands`。 */
export function parseAvailableCommands(raw: unknown): ChatCatalogCommand[] {
  if (!Array.isArray(raw)) return []
  const commands: ChatCatalogCommand[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item)) continue
    const rawName = typeof item.name === 'string' ? item.name.trim().replace(/^\/+/, '') : ''
    if (rawName.length === 0) continue
    const name = rawName.slice(0, 128)
    if (seen.has(name)) continue
    seen.add(name)
    const description =
      typeof item.description === 'string' && item.description.trim().length > 0
        ? item.description.trim().slice(0, 2000)
        : undefined
    const input = isRecord(item.input) ? item.input : undefined
    const hint =
      input !== undefined && typeof input.hint === 'string' && input.hint.trim().length > 0
        ? input.hint.trim().slice(0, 2000)
        : undefined
    commands.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(hint !== undefined ? { args: hint } : {}),
    })
    if (commands.length >= 256) break
  }
  return commands
}

const AGY_QUESTION_BUDGET_BYTES = 6_400

function trimTextBudget(text: string, maxChars: number): string {
  const trimmed = text.trim()
  return trimmed.length > maxChars ? `${trimmed.slice(0, Math.max(1, maxChars - 1))}…` : trimmed
}

/** 解析 Antigravity `ask_question` 工具入参为标准 ChatQuestion[]（控制总字节 ≤ 8 KiB）。 */
export function buildAgyQuestions(rawInput: Record<string, unknown>): ChatQuestion[] | null {
  const rawList = rawInput.questions
  if (!Array.isArray(rawList) || rawList.length === 0) return null
  const slice = rawList.slice(0, 4)
  const buildWithCap = (questionCap: number, optionCap: number): ChatQuestion[] => {
    const result: ChatQuestion[] = []
    for (let index = 0; index < slice.length; index += 1) {
      const entry = slice[index]
      if (!isRecord(entry)) continue
      const qText = typeof entry.question === 'string' ? trimTextBudget(entry.question, questionCap) : ''
      if (qText.length === 0) continue
      const header =
        typeof entry.header === 'string' && entry.header.trim().length > 0
          ? trimTextBudget(entry.header, 120)
          : undefined
      const rawOptions = Array.isArray(entry.options) ? entry.options.slice(0, 8) : []
      const options: ChatQuestion['options'] = []
      const seenValues = new Set<string>()
      for (const rawOpt of rawOptions) {
        let label = ''
        let description: string | undefined
        if (typeof rawOpt === 'string') {
          label = trimTextBudget(rawOpt, optionCap)
        } else if (isRecord(rawOpt)) {
          if (typeof rawOpt.label === 'string') label = trimTextBudget(rawOpt.label, optionCap)
          if (typeof rawOpt.description === 'string' && rawOpt.description.trim().length > 0) {
            description = trimTextBudget(rawOpt.description, optionCap)
          }
        }
        if (label.length === 0 || seenValues.has(label)) continue
        seenValues.add(label)
        options.push({
          value: label,
          label,
          ...(description !== undefined ? { description } : {}),
        })
      }
      result.push({
        key: `q${index + 1}`,
        ...(header !== undefined ? { header } : {}),
        question: qText,
        multiSelect: entry.is_multi_select === true || entry.multiSelect === true,
        allowOther: true,
        required: true,
        options,
      })
    }
    return result
  }

  let built = buildWithCap(1200, 600)
  if (built.length === 0) return null
  if (Buffer.byteLength(JSON.stringify(built), 'utf8') > AGY_QUESTION_BUDGET_BYTES) {
    built = buildWithCap(400, 200)
  }
  if (Buffer.byteLength(JSON.stringify(built), 'utf8') > AGY_QUESTION_BUDGET_BYTES) {
    built = buildWithCap(160, 80)
  }
  return built.length > 0 ? built : null
}

/** 将问题卡选择格式化为下一轮发给 `agy` 的自然语言回复。 */
export function formatAgyQuestionAnswer(
  questions: readonly ChatQuestion[],
  answers: Record<string, string[]>,
): string {
  if (questions.length === 1) {
    const only = questions[0]!
    const values = answers[only.key] ?? []
    return values.join('；')
  }
  const lines: string[] = []
  questions.forEach((question, index) => {
    const values = answers[question.key]
    if (values === undefined || values.length === 0) return
    lines.push(`${index + 1}. ${question.header ?? question.question}：${values.join('；')}`)
  })
  return lines.join('\n')
}

/** 非图片附件按「路径（+行号）」拼到正文之后（正文在前，转义规则只看首字符）。 */
export function formatPrompt(text: string, attachments: readonly ChatAttachment[]): string {
  if (attachments.length === 0) return text
  const blocks = attachments.map(attachment => {
    const location =
      attachment.kind === 'selection' && attachment.startLine !== undefined
        ? `${attachment.path}:${attachment.startLine}${attachment.endLine !== undefined ? `-${attachment.endLine}` : ''}`
        : attachment.path
    if (attachment.text !== undefined && attachment.text.length > 0) {
      return `- ${location}\n\`\`\`\n${attachment.text}\n\`\`\``
    }
    return `- ${location}`
  })
  return `${text}\n\n附加的上下文：\n${blocks.join('\n')}`
}

/** 图片以 ACP image 内容块内联（base64；host 已校验路径与 MIME）。 */
export async function readImageBlocks(attachments: readonly ChatAttachment[]): Promise<unknown[]> {
  const blocks: unknown[] = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'image' || attachment.mimeType === undefined) continue
    const data = await readFile(attachment.path)
    blocks.push({ type: 'image', mimeType: attachment.mimeType, data: data.toString('base64') })
  }
  return blocks
}

export function contentText(content: unknown): string {
  if (!isRecord(content)) return ''
  return content.type === 'text' && typeof content.text === 'string' ? content.text : ''
}

export function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function withCwd(rawInput: Record<string, unknown>): { target?: string } {
  const cwd = stringField(rawInput.Cwd) ?? stringField(rawInput.cwd)
  return cwd !== undefined ? { target: cwd } : {}
}

/** ACP in_progress → pending（等审批）→ in_progress → completed|failed；非终态都是 running。 */
export function toolStatus(status: unknown): ChatToolStatus {
  if (status === 'completed') return 'succeeded'
  if (status === 'failed') return 'failed'
  return 'running'
}

/** ACP diff 内容（oldText 缺省 = 新文件）→ 精简上下文统一 diff 与增删行数（≤8 KiB）。 */
export function diffOf(item: Record<string, unknown>): DiffSummary {
  const path = item.path as string
  const oldText = typeof item.oldText === 'string' ? item.oldText : null
  const newText = typeof item.newText === 'string' ? item.newText : ''
  return buildUnifiedDiff(path, oldText, newText, {
    contextLines: DIFF_CONTEXT_LINES,
    lineLimit: DIFF_LINE_LIMIT,
    maxPatchChars: MAX_DIFF_PATCH_CHARS,
  })
}

/** ACP 工具 kind → chat.v3 kind/detail（detail 必须与协议 schema 完全匹配）。 */
export function toolPresentation(
  state: ToolState,
  rawOutput: unknown,
  diff: DiffSummary | undefined,
): ToolPresentation {
  const input = state.rawInput
  const title = state.title
  if (state.name.toLowerCase() === 'exit_plan_mode') {
    const planText = stringField(input.plan)
    const firstLine = planText
      ?.split(/\r?\n/)
      .map(line => line.trim())
      .find(line => line.length > 0)
    const heading = firstLine?.replace(/^#{1,6}\s+/, '').trim()
    const cleanHeading = heading !== undefined && heading.length > 0 ? truncate(heading, 120) : undefined
    return {
      summary: cleanHeading !== undefined ? `提交执行计划：${cleanHeading}` : '提交执行计划',
      kind: 'plan',
    }
  }
  if (state.name === 'invoke_subagent' || state.kind === 'subagent' || state.kind === 'task') {
    const description =
      stringField(input.Role) ??
      stringField(input.description) ??
      (title.length > 0 ? title : '子代理任务')
    const subagentType = stringField(input.TypeName) ?? stringField(input.subagent_type)
    return {
      summary: `委派子任务 ${description}`,
      kind: 'task',
      detail: {
        description: description.slice(0, MAX_CHAT_TEXT_CHARS),
        ...(subagentType !== undefined && subagentType.length <= 128 ? { subagentType } : {}),
      },
    }
  }
  switch (state.kind) {
    case 'execute': {
      const command = stringField(input.CommandLine) ?? stringField(input.command) ?? (title.length > 0 ? title : undefined)
      if (command === undefined) return { summary: '运行命令', kind: 'shell' }
      const cwd = stringField(input.Cwd) ?? stringField(input.cwd)
      const exitCode = isRecord(rawOutput) && typeof rawOutput.exit_code === 'number' && Number.isSafeInteger(rawOutput.exit_code)
        ? rawOutput.exit_code
        : undefined
      return {
        summary: `运行命令 ${command}`,
        kind: 'shell',
        detail: {
          command: command.slice(0, MAX_CHAT_TEXT_CHARS),
          ...(cwd !== undefined && cwd.length <= MAX_PATH_CHARS ? { cwd } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        },
      }
    }
    case 'edit':
    case 'delete':
    case 'move': {
      const path = diff?.path ?? state.path
      const kind = state.name === 'write_file' ? 'write' : 'edit'
      if (path === undefined) return { summary: title.length > 0 ? title : '修改文件', kind }
      return {
        summary: `${kind === 'write' ? '写入文件' : '修改文件'} ${path}`,
        kind,
        detail: {
          path: path.slice(0, MAX_PATH_CHARS),
          ...(diff !== undefined ? { added: diff.added, removed: diff.removed } : {}),
        },
      }
    }
    case 'read': {
      const path = state.path
      if (path === undefined) return { summary: title.length > 0 ? title : '读取文件', kind: 'read' }
      return { summary: `读取文件 ${path}`, kind: 'read', detail: { path: path.slice(0, MAX_PATH_CHARS) } }
    }
    case 'search': {
      const pattern = stringField(input.Query) ?? stringField(input.Pattern) ?? stringField(input.query)
      if (pattern === undefined) return { summary: title.length > 0 ? title : '搜索', kind: 'search' }
      return { summary: `搜索 ${pattern}`, kind: 'search', detail: { pattern: pattern.slice(0, MAX_CHAT_TEXT_CHARS) } }
    }
    case 'fetch': {
      const url = stringField(input.Url) ?? stringField(input.url)
      if (url === undefined) return { summary: title.length > 0 ? title : '访问网页', kind: 'web' }
      return { summary: `访问 ${url}`, kind: 'web', detail: { url: url.slice(0, 4096) } }
    }
    default:
      return { summary: title.length > 0 ? title : `调用工具 ${state.name}` }
  }
}

/** `rawOutput.output` 优先，其次 content 里的文本块。 */
export function toolOutput(rawOutput: unknown, content: Record<string, unknown>[]): string | undefined {
  if (isRecord(rawOutput) && typeof rawOutput.output === 'string' && rawOutput.output.length > 0) {
    return truncate(rawOutput.output, OUTPUT_LIMIT)
  }
  const texts = content
    .filter(item => item.type === 'content')
    .map(item => contentText(item.content))
    .filter(text => text.length > 0)
  return texts.length > 0 ? truncate(texts.join('\n'), OUTPUT_LIMIT) : undefined
}

export function usageFromResult(usage: Record<string, unknown>): Pick<ChatUsageState, 'turn'> | undefined {
  const turn: NonNullable<ChatUsageState['turn']> = {}
  const pairs: Array<[keyof NonNullable<ChatUsageState['turn']>, unknown]> = [
    ['inputTokens', usage.inputTokens],
    ['outputTokens', usage.outputTokens],
    ['thinkingTokens', usage.thoughtTokens],
    ['cacheReadTokens', usage.cachedReadTokens],
    ['cacheWriteTokens', usage.cachedWriteTokens],
    ['totalTokens', usage.totalTokens],
  ]
  for (const [key, value] of pairs) {
    const parsed = nonNegativeInt(value)
    if (parsed !== undefined) turn[key] = parsed
  }
  return Object.keys(turn).length > 0 ? { turn } : undefined
}

/**
 * config_option_update 只给基础模型（`gemini-3.8-flash`）与思考档（`low`）；目录里是组合 id
 * （`gemini-3.8-flash-low`）。组合在目录里优先，否则基础 id 在目录里时用基础 id。
 */
export function currentModelFromOptions(options: unknown, models: readonly ChatCatalogModel[]): string | undefined {
  if (!Array.isArray(options)) return undefined
  const valueOf = (id: string): string | undefined => {
    const option = options.find(item => isRecord(item) && item.id === id)
    return isRecord(option) && typeof option.currentValue === 'string' ? option.currentValue : undefined
  }
  const base = valueOf('model')
  if (base === undefined) return undefined
  const level = valueOf('thought_level')
  const ids = new Set(models.map(model => model.id))
  if (level !== undefined && ids.has(`${base}-${level}`)) return `${base}-${level}`
  return ids.has(base) ? base : undefined
}

/** 解析 ACP `sessionUpdate: 'plan'` 的 entries 为标准 ChatTodoItem[]。 */
export function parseAgyPlanEntries(raw: unknown): ChatTodoItem[] {
  if (!Array.isArray(raw)) return []
  const items: ChatTodoItem[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const rawText = stringField(entry.content) ?? stringField(entry.text) ?? stringField(entry.title)
    if (rawText === undefined) continue
    const trimmed = rawText.trim()
    if (trimmed.length === 0) continue
    const text = truncate(trimmed, 2000)
    const rawStatus = typeof entry.status === 'string' ? entry.status : ''
    const status: ChatTodoItem['status'] =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'inProgress'
          ? 'in_progress'
          : 'pending'
    const rawId = typeof entry.id === 'string' ? entry.id.trim() : ''
    items.push({
      ...(rawId.length > 0 && rawId.length <= 128 ? { id: rawId } : {}),
      text,
      status,
    })
    if (items.length >= 200) break
  }
  return items
}

/** A2：`⚠` 文本归类（配额优先于登录，配额提示里也会提到订阅）。 */
export function classifyWarning(text: string): 'quota' | 'auth' | 'other' {
  if (/(quota|rate.?limit|limit (reached|exceeded)|resets in|exhausted)/i.test(text)) return 'quota'
  if (/(log ?in|sign ?in|logged out|not logged|authenticat|credential|unauthori[sz]ed|oauth|re-?auth|token (expired|invalid))/i.test(text)) {
    return 'auth'
  }
  return 'other'
}

/** 认证错误优先，其次网络，其余归 engine。 */
export function classifyError(message: string): 'auth' | 'network' | 'engine' {
  if (/(401|403|unauthori[sz]ed|authenticat|credential|not logged)/i.test(message)) return 'auth'
  if (/(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|socket|fetch failed|timeout|超时)/i.test(message)) {
    return 'network'
  }
  return 'engine'
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value
}

export function queuePreview(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  return truncate(singleLine, QUEUE_PREVIEW_LIMIT)
}

export function composeAgyInstructions(
  base: string | undefined,
  planDir: string | undefined,
  taskEnv?: Readonly<Record<string, string>>,
): string {
  const parts: string[] = []
  if (base !== undefined && base.length > 0) parts.push(base)
  if (planDir !== undefined && planDir.length > 0) {
    parts.push(`当前 Starhive 会话共享计划目录（STARHIVE_PLAN_DIR）：${planDir}`)
  }
  if (taskEnv?.STARHIVE_TASK_MODE === '1') {
    const branch = taskEnv.STARHIVE_TASK_BRANCH ?? ''
    const baseBranch = taskEnv.STARHIVE_TASK_BASE_BRANCH ?? ''
    const promptFlag = taskEnv.STARHIVE_TASK_DELIVERY_PROMPT === '1' ? '开启' : '关闭'
    parts.push(
      `当前为 Starhive Task Worktree 会话（STARHIVE_TASK_MODE=1，分支：${branch} → ${baseBranch}，收尾交付确认：${promptFlag}；可使用 \`starhive-task\` 执行安全推送/建 PR/查 CI 日志）。`,
    )
  }
  return parts.join('\n\n')
}

export function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? '' : text
  } catch {
    return ''
  }
}

export interface ParsedAgyPermission {
  allowOptionId: string | undefined
  rejectOptionId: string | undefined
  approval: Extract<AdapterEvent, { type: 'approval' }> | null
}

/** 解析 ACP `session/request_permission` 参数为审批选项与归一化 approval 事件。 */
export function parseAgyPermissionRequest(
  key: string,
  params: Record<string, unknown>,
  fallbackToolPath: (toolCallId: string) => string | undefined,
  redact: (text: string) => string,
): ParsedAgyPermission {
  const options = Array.isArray(params.options) ? params.options.filter(isRecord) : []
  const optionOf = (kind: string): string | undefined => {
    const option = options.find(item => item.kind === kind && typeof item.optionId === 'string')
    return option?.optionId as string | undefined
  }
  const allowOptionId = optionOf('allow_once')
  const rejectOptionId = optionOf('reject_once')
  if (allowOptionId === undefined && rejectOptionId === undefined) {
    return { allowOptionId, rejectOptionId, approval: null }
  }

  const toolCall = isRecord(params.toolCall) ? params.toolCall : {}
  const rawInput = isRecord(toolCall.rawInput)
    ? toolCall.rawInput
    : isRecord(toolCall.args)
      ? toolCall.args
      : {}
  const toolKind = typeof toolCall.kind === 'string' ? toolCall.kind : 'other'
  const name = typeof toolCall.name === 'string' && toolCall.name.length > 0 ? toolCall.name : 'tool'
  const title = typeof toolCall.title === 'string' ? toolCall.title : ''
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations.filter(isRecord) : []
  const path =
    locations.map(item => item.path).find((value): value is string => typeof value === 'string') ??
    stringField(rawInput.Path) ??
    fallbackToolPath(String(toolCall.toolCallId))
  const command = toolKind === 'execute' ? stringField(rawInput.CommandLine) : undefined
  const choices: ChatApprovalDecision[] = []
  if (allowOptionId !== undefined) choices.push('once')
  if (rejectOptionId !== undefined) choices.push('reject')

  const kind =
    toolKind === 'execute'
      ? 'command'
      : toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move'
        ? 'file'
        : 'tool'
  const summary =
    command !== undefined
      ? `运行命令 ${command}`
      : kind === 'file' && path !== undefined
        ? `修改文件 ${path}`
        : title.length > 0
          ? title
          : `调用工具 ${name}`

  return {
    allowOptionId,
    rejectOptionId,
    approval: {
      type: 'approval',
      nativeRef: key,
      kind,
      tool: truncate(name, 128),
      summary: redact(truncate(summary, SUMMARY_LIMIT)),
      ...(kind === 'command' ? withCwd(rawInput) : path !== undefined ? { target: path } : {}),
      ...(command !== undefined ? { command: redact(command) } : {}),
      choices,
    },
  }
}

/** 根据 ACP `tool_call` / `tool_call_update` 刷新当前工具状态。 */
export function buildAgyToolState(
  update: Record<string, unknown>,
  previous: ToolState | undefined,
): ToolState {
  const rawInput = isRecord(update.rawInput)
    ? update.rawInput
    : isRecord(update.args)
      ? update.args
      : (previous?.rawInput ?? {})
  const locations = Array.isArray(update.locations) ? update.locations.filter(isRecord) : []
  const location = locations.find(item => typeof item.path === 'string')
  return {
    name:
      typeof update.name === 'string' && update.name.length > 0
        ? update.name
        : (previous?.name ?? 'tool'),
    kind:
      typeof update.kind === 'string' && update.kind.length > 0
        ? update.kind
        : (previous?.kind ?? 'other'),
    title:
      typeof update.title === 'string' && update.title.length > 0
        ? update.title
        : (previous?.title ?? ''),
    rawInput,
    path:
      typeof location?.path === 'string'
        ? location.path
        : (previous?.path ?? stringField(rawInput.Path)),
    reported: previous?.reported,
  }
}

/** 从 ACP `session/new` / `session/resume` 响应中提取模型列表与当前模型。 */
export function parseAgySessionModels(result: unknown): {
  models: ChatCatalogModel[]
  currentModel: string | undefined
} {
  const record = isRecord(result) ? result : {}
  const rawModels = isRecord(record.models) ? record.models : {}
  const available = Array.isArray(rawModels.availableModels)
    ? rawModels.availableModels.filter(isRecord)
    : []
  const seen = new Set<string>()
  const models: ChatCatalogModel[] = []
  for (const entry of available) {
    const id = typeof entry.modelId === 'string' ? entry.modelId.slice(0, 200) : ''
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    models.push({
      id,
      ...(typeof entry.name === 'string' && entry.name.length > 0
        ? { label: entry.name.slice(0, 200) }
        : {}),
    })
    if (models.length >= 256) break
  }
  let currentModel: string | undefined
  if (typeof rawModels.currentModelId === 'string' && rawModels.currentModelId.length > 0) {
    currentModel = rawModels.currentModelId.slice(0, 200)
    if (!seen.has(currentModel) && models.length < 256) models.push({ id: currentModel })
  }
  return { models, currentModel }
}

/** 根据 ACP turn 返回结果与错误判定轮次结束状态与需补发的错误/提示事件。 */
export function resolveAgyTurnOutcome(input: {
  text: string
  stopReason: string | undefined
  hasUsage: boolean
  error: Error | undefined
  interruptingForSend: boolean
  redact: (text: string) => string
}): { state: 'completed' | 'interrupted' | 'failed'; events: AdapterEvent[] } {
  const events: AdapterEvent[] = []
  if (input.error !== undefined) {
    if (input.interruptingForSend) return { state: 'interrupted', events }
    events.push({
      type: 'error',
      kind: classifyError(input.error.message),
      message: input.redact(input.error.message),
    })
    return { state: 'failed', events }
  }
  if (input.stopReason === 'cancelled') return { state: 'interrupted', events }
  if (input.stopReason === 'refusal') {
    events.push({ type: 'error', kind: 'engine', message: 'agy 拒绝了本轮请求' })
    return { state: 'failed', events }
  }
  if (!input.hasUsage && input.text.trimStart().startsWith('⚠')) {
    // A2：未登录 / 配额耗尽不报 JSON-RPC 错误，只有 ⚠ 文本 + 无 usage 的 end_turn。
    const warning = input.redact(input.text.trim()).slice(0, 2000)
    const kind = classifyWarning(warning)
    if (kind === 'quota') {
      events.push({ type: 'error', kind: 'engine', message: warning })
      events.push({ type: 'notice', level: 'warn', code: 'agy_quota', message: warning })
    } else {
      events.push({ type: 'error', kind: kind === 'auth' ? 'auth' : 'engine', message: warning })
    }
    return { state: 'failed', events }
  }
  return { state: 'completed', events }
}

/** 构造 ACP `session/prompt` 载荷块（文本 + 图片附件），空载荷抛错。 */
export async function buildAgyPromptBlocks(payload: SendPayload): Promise<unknown[]> {
  const attachments = payload.attachments ?? []
  const prompt: unknown[] = []
  const text = buildAgySendText(payload)
  if (text.length > 0) prompt.push({ type: 'text', text })
  prompt.push(...(await readImageBlocks(attachments)))
  if (prompt.length === 0) throw new Error('agy prompt is empty')
  return prompt
}

/** 读取并分页返回 Antigravity 子会话历史。 */
export async function readAgyChildHistory(req: {
  childRef: string
  cursor?: string
}): Promise<ChatChildHistoryResponse> {
  const brainDir = resolveAgyBrainDir(req.childRef)
  if (brainDir === undefined) return { messages: [] }
  const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
  let raw: string
  try {
    raw = await readFile(transcriptPath, 'utf8')
  } catch {
    return { messages: [] }
  }
  return paginateChildHistoryEntries(parseAgyTranscriptEntries(raw), req.cursor)
}
