import {
  DEFAULT_AGY_MODEL,
  MAX_CHAT_TEXT_CHARS,
  MAX_PATH_CHARS,
  type ChatApprovalDecision,
  type ChatCatalogCommand,
  type ChatCatalogModel,
  type ChatQuestion,
  type ChatTodoItem,
  type ChatToolStatus,
  type ChatUsageState,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { buildUnifiedDiff } from '../shared/diff.js'
import { classifyAdapterError } from '../shared/errors.js'
import {
  isRecord,
  nonNegativeInt,
  stringField,
  truncate,
} from '../shared/parse.js'
import {
  DIFF_CONTEXT_LINES,
  DIFF_LINE_LIMIT,
  MAX_DIFF_PATCH_CHARS,
  OUTPUT_LIMIT,
  SUMMARY_LIMIT,
  bgPrimitivePresentation,
  type DiffSummary,
  type ToolPresentation,
  type ToolState,
} from './helpers.js'
import { isAgyColdStartModelWarning, isAgyTransientTurnWarning } from './retry.js'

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

export function contentText(content: unknown): string {
  if (!isRecord(content)) return ''
  return content.type === 'text' && typeof content.text === 'string' ? content.text : ''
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
  const lowerName = state.name.toLowerCase()
  if (
    lowerName === 'send_message' ||
    lowerName === 'send_to_subtask' ||
    lowerName.endsWith('_send_to_subtask') ||
    lowerName.endsWith('__send_to_subtask') ||
    lowerName.endsWith('__send_message')
  ) {
    const target =
      stringField(input.Recipient) ??
      stringField(input.recipient) ??
      stringField(input.chatId) ??
      stringField(input.linkId)
    const preview =
      stringField(input.Message) ?? stringField(input.message) ?? stringField(input.instruction)
    const firstLine = preview?.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0)
    const head = target !== undefined ? `发送消息给 ${target}` : '发送消息'
    return {
      summary: firstLine !== undefined ? truncate(`${head}：${firstLine}`, SUMMARY_LIMIT) : head,
      kind: 'message',
    }
  }
  if (lowerName === 'update_steps') {
    const rawSteps = Array.isArray(input.steps) ? input.steps.filter(isRecord) : []
    const valid = rawSteps.filter(s => (stringField(s.title) ?? stringField(s.content) ?? stringField(s.text)) !== undefined)
    if (valid.length === 0) return { summary: '更新执行步骤', kind: 'steps' }
    const done = valid.filter(s => {
      const st = typeof s.status === 'string' ? s.status.toLowerCase() : ''
      return st === 'done' || st === 'completed'
    }).length
    const active = valid.find(s => {
      const st = typeof s.status === 'string' ? s.status.toLowerCase() : ''
      return st === 'in_progress' || st === 'inprogress'
    })
    const activeTitle = active !== undefined ? (stringField(active.title) ?? stringField(active.content) ?? stringField(active.text)) : undefined
    const head = `执行步骤 · ${done}/${valid.length}`
    return { summary: activeTitle !== undefined ? truncate(`${head} · ${activeTitle}`, SUMMARY_LIMIT) : head, kind: 'steps' }
  }
  if (lowerName === 'exit_plan_mode') {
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
  const bgPres = bgPrimitivePresentation(state)
  if (bgPres !== null) return bgPres
  if (state.name === 'invoke_subagent' || state.kind === 'subagent' || state.kind === 'task') {
    const description =
      stringField(input.Role) ??
      stringField(input.role) ??
      stringField(input.description) ??
      (title.length > 0 ? title : '子代理任务')
    const subagentType =
      stringField(input.TypeName) ??
      stringField(input.typeName) ??
      stringField(input.type_name) ??
      stringField(input.subagent_type)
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
      const exitCode =
        isRecord(rawOutput) && typeof rawOutput.exit_code === 'number' && Number.isSafeInteger(rawOutput.exit_code)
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

const AGY_PLACEHOLDER_MODEL_PATTERN = /^(?:none|unspecified|null|undefined)$/i
const AGY_NO_EFFORT_SUFFIX_MODEL_PATTERN = /(?:^|-)orchestrator(?:$|-)|-(?:minimal|low|medium|high|xhigh|max)$/i

/** 规范化 ACP 模型标识：去除空白并过滤空串与 None/unspecified 等占位值。 */
export function normalizeAgyModelId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length === 0 || AGY_PLACEHOLDER_MODEL_PATTERN.test(trimmed) ? undefined : trimmed.slice(0, 200)
}

/** config_option_update 只给基础模型与思考档；空目录冷启动时避免对 orchestrator 等无 effort 后缀模型误拼 `-${level}`。 */
export function currentModelFromOptions(options: unknown, models: readonly ChatCatalogModel[]): string | undefined {
  if (!Array.isArray(options)) return undefined
  const valueOf = (id: string): string | undefined => {
    const option = options.find(item => isRecord(item) && item.id === id)
    return isRecord(option) && typeof option.currentValue === 'string' ? option.currentValue : undefined
  }
  const base = normalizeAgyModelId(valueOf('model'))
  if (base === undefined) return undefined
  const level = normalizeAgyModelId(valueOf('thought_level'))
  if (models.length === 0) return level === undefined || AGY_NO_EFFORT_SUFFIX_MODEL_PATTERN.test(base) ? base : `${base}-${level}`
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
    const rawStatus = typeof entry.status === 'string' ? entry.status.toLowerCase() : ''
    const status: ChatTodoItem['status'] =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'inprogress'
          ? 'in_progress'
          : rawStatus === 'skipped' || rawStatus === 'failed' || rawStatus === 'cancelled' || rawStatus === 'canceled'
            ? 'cancelled'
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
  if (
    /(log ?in|sign ?in|logged out|not logged|authenticat|credential|unauthori[sz]ed|oauth|re-?auth|token (expired|invalid))/i.test(
      text,
    )
  ) {
    return 'auth'
  }
  return 'other'
}

/** 已有正文/usage 时，尾部 `⚠` 行命中已知上游/引擎错误特征才视为引擎中断（避免误伤助手正常提示）。 */
const AGY_KNOWN_TRAILING_WARNING_PATTERN =
  /\b(?:NOT_FOUND|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL|RESOURCE_EXHAUSTED|PERMISSION_DENIED|UNAUTHENTICATED)\b|\b(?:code|HTTP|status)\s*(?:401|403|404|408|425|429|5\d\d)\b|service unavailable|bad gateway|gateway timeout|internal error|overloaded|temporar(?:il)?y unavailable|timed? ?out|connection (?:reset|closed|refused|error)/i

/**
 * 提取本轮末尾的 `agy` 引擎 `⚠` 告警与前置正文：
 * - 无 usage 且整段以 `⚠` 开头：沿用 A2 全量兜底；
 * - 已有 usage 或前置正文：检查最后一行非空文本是否以 `⚠` 开头且命中已知上游/引擎错误模式。
 */
export function extractTrailingAgyWarning(
  text: string,
  hasUsage: boolean,
): { warning: string; prefix: string } | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return null
  if (!hasUsage && trimmed.startsWith('⚠')) {
    return { warning: trimmed, prefix: '' }
  }
  const lines = text.split(/\r?\n/)
  let lastIndex = lines.length - 1
  while (lastIndex >= 0 && lines[lastIndex]!.trim().length === 0) lastIndex -= 1
  if (lastIndex < 0) return null
  const lastLine = lines[lastIndex]!.trim()
  if (!lastLine.startsWith('⚠')) return null
  const isKnown =
    isAgyTransientTurnWarning(lastLine) ||
    classifyWarning(lastLine) !== 'other' ||
    AGY_KNOWN_TRAILING_WARNING_PATTERN.test(lastLine)
  if (!isKnown) return null
  const prefix = lines.slice(0, lastIndex).join('\n').trimEnd()
  return { warning: lastLine, prefix }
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
  const command =
    toolKind === 'execute'
      ? (stringField(rawInput.CommandLine) ?? stringField(rawInput.command))
      : undefined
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
    startedAt: previous?.startedAt ?? Date.now(),
    ...(previous?.parentId !== undefined ? { parentId: previous.parentId } : {}),
    ...(previous?.childConvId !== undefined ? { childConvId: previous.childConvId } : {}),
    ...(previous?.sentMessageToChild === true ? { sentMessageToChild: true } : {}),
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
    const id = normalizeAgyModelId(entry.modelId)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    models.push({
      id,
      ...(typeof entry.name === 'string' && entry.name.length > 0 ? { label: entry.name.slice(0, 200) } : {}),
      ...(id === DEFAULT_AGY_MODEL ? { default: true } : {}),
    })
    if (models.length >= 256) break
  }
  const currentModel = normalizeAgyModelId(rawModels.currentModelId)
  if (currentModel !== undefined && !seen.has(currentModel) && models.length < 256) {
    models.push({ id: currentModel })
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
      kind: classifyAdapterError(input.error.message),
      message: input.redact(input.error.message),
    })
    return { state: 'failed', events }
  }
  if (input.stopReason === 'cancelled') return { state: 'interrupted', events }
  if (input.stopReason === 'refusal') {
    events.push({ type: 'error', kind: 'engine', message: 'agy 拒绝了本轮请求' })
    return { state: 'failed', events }
  }
  const trailing = extractTrailingAgyWarning(input.text, input.hasUsage)
  if (trailing !== null) {
    // A2 + 中途上游错误：agy 不报 JSON-RPC 错误，而是输出 ⚠ 告警文本并正常 end_turn。
    const warning = input.redact(trailing.warning).slice(0, 2000)
    const kind = classifyWarning(warning)
    if (kind === 'quota') {
      events.push({ type: 'error', kind: 'engine', message: warning })
      events.push({ type: 'notice', level: 'warn', code: 'agy_quota', message: warning })
    } else if (kind === 'auth') {
      events.push({ type: 'error', kind: 'auth', message: warning })
    } else if (isAgyColdStartModelWarning(warning)) {
      events.push({
        type: 'error',
        kind: 'engine',
        message: `Antigravity 模型目录冷启动未就绪（多次重试后仍失败）：${warning}`,
      })
    } else {
      const errorKind =
        isAgyTransientTurnWarning(warning) || classifyAdapterError(warning) === 'network'
          ? 'network'
          : 'engine'
      events.push({ type: 'error', kind: errorKind, message: warning })
    }
    return { state: 'failed', events }
  }
  return { state: 'completed', events }
}
