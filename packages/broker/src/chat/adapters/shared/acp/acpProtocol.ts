import {
  MAX_CHAT_TEXT_CHARS,
  MAX_PATH_CHARS,
  type ChatApprovalDecision,
  type ChatQuestion,
  type ChatTodoItem,
  type ChatToolDetail,
  type ChatToolStatus,
  type ChatUsageState,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../../contracts.js'
import { buildUnifiedDiff } from '../diff.js'
import { isRecord, nonNegativeInt, stringField, truncate } from '../parse.js'

export const ACP_SUMMARY_LIMIT = 200
export const ACP_OUTPUT_LIMIT = 256 * 1024
export const ACP_DIFF_LINE_LIMIT = 2_000
export const ACP_DIFF_CONTEXT_LINES = 3
export const ACP_MAX_DIFF_PATCH_CHARS = 8_192

export interface PendingPermission {
  id: string | number
  allowOptionId: string | undefined
  rejectOptionId: string | undefined
}

export interface AcpPendingQuestion {
  toolCallId: string
  questions: ChatQuestion[]
}

export interface ToolState {
  name: string
  kind: string
  title: string
  rawInput: Record<string, unknown>
  path: string | undefined
  /** 工具首次出现时间（用于计算 durationMs）。 */
  startedAt: number
  /** 若为子代理工具，指向父 `invoke_subagent` 的工具 ID。 */
  parentId?: string
  /** 若为子代理工具，指向其子会话 ID。 */
  childConvId?: string
  /** `send_message` 工具是否已记录过唤醒子代理的基线（避免后续更新重复触发）。 */
  sentMessageToChild?: boolean
  /** 已上报的状态（同状态的重复 update 不再发 tool_call）。 */
  reported: ChatToolStatus | undefined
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

const ACP_QUESTION_BUDGET_BYTES = 6_400

function trimTextBudget(text: string, maxChars: number): string {
  const trimmed = text.trim()
  return trimmed.length > maxChars ? `${trimmed.slice(0, Math.max(1, maxChars - 1))}…` : trimmed
}

/** 解析 ACP `ask_question` 工具入参为标准 ChatQuestion[]（控制总字节 ≤ 8 KiB）。 */
export function buildAcpQuestions(rawInput: Record<string, unknown>): ChatQuestion[] | null {
  const rawList = rawInput.questions
  if (!Array.isArray(rawList) || rawList.length === 0) return null
  const slice = rawList.slice(0, 4)
  const buildWithCap = (questionCap: number, optionCap: number): ChatQuestion[] => {
    const result: ChatQuestion[] = []
    for (let index = 0; index < slice.length; index += 1) {
      const entry = slice[index]
      if (!isRecord(entry)) continue
      const qText =
        typeof entry.question === 'string' ? trimTextBudget(entry.question, questionCap) : ''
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
  if (Buffer.byteLength(JSON.stringify(built), 'utf8') > ACP_QUESTION_BUDGET_BYTES) {
    built = buildWithCap(400, 200)
  }
  if (Buffer.byteLength(JSON.stringify(built), 'utf8') > ACP_QUESTION_BUDGET_BYTES) {
    built = buildWithCap(160, 80)
  }
  return built.length > 0 ? built : null
}

/** 将问题卡选择格式化为下一轮发给 ACP 引擎的自然语言回复。 */
export function formatAcpQuestionAnswer(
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
    contextLines: ACP_DIFF_CONTEXT_LINES,
    lineLimit: ACP_DIFF_LINE_LIMIT,
    maxPatchChars: ACP_MAX_DIFF_PATCH_CHARS,
  })
}

/** 识别长程后台原语（run_workflow / swarm / schedule）的展示文案与类别。 */
export function bgPrimitivePresentation(state: ToolState): ToolPresentation | null {
  const lower = state.name.toLowerCase()
  const input = state.rawInput
  if (lower === 'run_workflow') {
    const desc =
      stringField(input.Description) ??
      stringField(input.description) ??
      stringField(input.ScriptPath) ??
      (state.title.length > 0 ? state.title : '后台工作流')
    return { summary: truncate(`运行工作流 ${desc}`, ACP_SUMMARY_LIMIT), kind: 'workflow' }
  }
  if (lower === 'swarm') {
    const action = (stringField(input.action) ?? '').toLowerCase()
    const name = stringField(input.name) ?? stringField(input.title)
    if (action === 'add') {
      return {
        summary: truncate(
          name !== undefined ? `启动协作代理 ${name}` : '启动协作代理',
          ACP_SUMMARY_LIMIT,
        ),
        kind: 'swarm',
      }
    }
    if (action === 'kill') {
      return {
        summary: truncate(
          name !== undefined ? `终止协作代理 ${name}` : '终止协作代理',
          ACP_SUMMARY_LIMIT,
        ),
        kind: 'swarm',
      }
    }
    return {
      summary: truncate(
        state.title.length > 0 ? state.title : `协作群组 ${action || 'swarm'}`,
        ACP_SUMMARY_LIMIT,
      ),
      kind: 'swarm',
    }
  }
  if (lower === 'schedule') {
    const cron = stringField(input.CronExpression) ?? stringField(input.cronExpression)
    const duration =
      typeof input.DurationSeconds === 'number' && Number.isFinite(input.DurationSeconds)
        ? `${input.DurationSeconds}s`
        : undefined
    const prompt = stringField(input.Prompt) ?? stringField(input.prompt)
    const desc = cron ?? duration ?? prompt ?? (state.title.length > 0 ? state.title : '定时任务')
    return { summary: truncate(`定时任务 ${desc}`, ACP_SUMMARY_LIMIT), kind: 'schedule' }
  }
  return null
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
    const firstLine = preview
      ?.split(/\r?\n/)
      .map(line => line.trim())
      .find(line => line.length > 0)
    const head = target !== undefined ? `发送消息给 ${target}` : '发送消息'
    return {
      summary: firstLine !== undefined ? truncate(`${head}：${firstLine}`, ACP_SUMMARY_LIMIT) : head,
      kind: 'message',
    }
  }
  if (lowerName === 'update_steps') {
    const rawSteps = Array.isArray(input.steps) ? input.steps.filter(isRecord) : []
    const valid = rawSteps.filter(
      s => (stringField(s.title) ?? stringField(s.content) ?? stringField(s.text)) !== undefined,
    )
    if (valid.length === 0) return { summary: '更新执行步骤', kind: 'steps' }
    const done = valid.filter(s => {
      const st = typeof s.status === 'string' ? s.status.toLowerCase() : ''
      return st === 'done' || st === 'completed'
    }).length
    const active = valid.find(s => {
      const st = typeof s.status === 'string' ? s.status.toLowerCase() : ''
      return st === 'in_progress' || st === 'inprogress'
    })
    const activeTitle =
      active !== undefined
        ? (stringField(active.title) ?? stringField(active.content) ?? stringField(active.text))
        : undefined
    const head = `执行步骤 · ${done}/${valid.length}`
    return {
      summary:
        activeTitle !== undefined ? truncate(`${head} · ${activeTitle}`, ACP_SUMMARY_LIMIT) : head,
      kind: 'steps',
    }
  }
  if (lowerName === 'exit_plan_mode') {
    const planText = stringField(input.plan)
    const firstLine = planText
      ?.split(/\r?\n/)
      .map(line => line.trim())
      .find(line => line.length > 0)
    const heading = firstLine?.replace(/^#{1,6}\s+/, '').trim()
    const cleanHeading =
      heading !== undefined && heading.length > 0 ? truncate(heading, 120) : undefined
    return {
      summary: cleanHeading !== undefined ? `提交执行计划：${cleanHeading}` : '提交执行计划',
      kind: 'plan',
    }
  }
  const bgPres = bgPrimitivePresentation(state)
  if (bgPres !== null) return bgPres
  if (state.name === 'invoke_subagent' || state.kind === 'subagent' || state.kind === 'task') {
    const promptFirstLine = (stringField(input.Prompt) ?? stringField(input.prompt))
      ?.split(/\r?\n/)
      .map(line => line.trim().replace(/^#{1,6}\s+/, '').trim())
      .find(line => line.length >= 2 && !/^(?:<!--|-->|```|<\/?[a-z_][a-z0-9_-]*>)/i.test(line))
    const promptShort =
      promptFirstLine !== undefined ? truncate(promptFirstLine, 60) : undefined
    const rawDesc =
      stringField(input.Role) ??
      stringField(input.role) ??
      stringField(input.description) ??
      promptShort ??
      (title.length > 0 ? title : undefined)
    const cleanDesc =
      rawDesc !== undefined &&
      !/^(?:子代理|子代理任务|委派子任务|invoke_subagent|subagent|agent|task)$/i.test(rawDesc.trim())
        ? rawDesc.trim()
        : undefined
    const subagentType =
      stringField(input.TypeName) ??
      stringField(input.typeName) ??
      stringField(input.type_name) ??
      stringField(input.subagent_type)
    const summary =
      cleanDesc !== undefined
        ? `委派子任务 ${cleanDesc}`
        : subagentType !== undefined
          ? `委派子任务 ${subagentType}`
          : '委派子任务'
    const detailDesc = cleanDesc ?? subagentType ?? '子代理任务'
    return {
      summary,
      kind: 'task',
      detail: {
        description: detailDesc.slice(0, MAX_CHAT_TEXT_CHARS),
        ...(subagentType !== undefined && subagentType.length <= 128 ? { subagentType } : {}),
      },
    }
  }
  switch (state.kind) {
    case 'execute': {
      const command =
        stringField(input.CommandLine) ??
        stringField(input.command) ??
        (title.length > 0 ? title : undefined)
      if (command === undefined) return { summary: '运行命令', kind: 'shell' }
      const cwd = stringField(input.Cwd) ?? stringField(input.cwd)
      const exitCode =
        isRecord(rawOutput) &&
        typeof rawOutput.exit_code === 'number' &&
        Number.isSafeInteger(rawOutput.exit_code)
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
      return {
        summary: `读取文件 ${path}`,
        kind: 'read',
        detail: { path: path.slice(0, MAX_PATH_CHARS) },
      }
    }
    case 'search': {
      const pattern =
        stringField(input.Query) ?? stringField(input.Pattern) ?? stringField(input.query)
      if (pattern === undefined) return { summary: title.length > 0 ? title : '搜索', kind: 'search' }
      return {
        summary: `搜索 ${pattern}`,
        kind: 'search',
        detail: { pattern: pattern.slice(0, MAX_CHAT_TEXT_CHARS) },
      }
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
export function toolOutput(
  rawOutput: unknown,
  content: Record<string, unknown>[],
): string | undefined {
  if (isRecord(rawOutput) && typeof rawOutput.output === 'string' && rawOutput.output.length > 0) {
    return truncate(rawOutput.output, ACP_OUTPUT_LIMIT)
  }
  const texts = content
    .filter(item => item.type === 'content')
    .map(item => contentText(item.content))
    .filter(text => text.length > 0)
  return texts.length > 0 ? truncate(texts.join('\n'), ACP_OUTPUT_LIMIT) : undefined
}

export function usageFromResult(
  usage: Record<string, unknown>,
): Pick<ChatUsageState, 'turn'> | undefined {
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

/** 解析 ACP `sessionUpdate: 'plan'` 的 entries 为标准 ChatTodoItem[]。 */
export function parseAcpPlanEntries(raw: unknown): ChatTodoItem[] {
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
          : rawStatus === 'skipped' ||
              rawStatus === 'failed' ||
              rawStatus === 'cancelled' ||
              rawStatus === 'canceled'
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

export interface ParsedAcpPermission {
  allowOptionId: string | undefined
  rejectOptionId: string | undefined
  approval: Extract<AdapterEvent, { type: 'approval' }> | null
}

/** 解析 ACP `session/request_permission` 参数为审批选项与归一化 approval 事件。 */
export function parseAcpPermissionRequest(
  key: string,
  params: Record<string, unknown>,
  fallbackToolPath: (toolCallId: string) => string | undefined,
  redact: (text: string) => string,
): ParsedAcpPermission {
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
  const name =
    typeof toolCall.name === 'string' && toolCall.name.length > 0 ? toolCall.name : 'tool'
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
      summary: redact(truncate(summary, ACP_SUMMARY_LIMIT)),
      ...(kind === 'command' ? withCwd(rawInput) : path !== undefined ? { target: path } : {}),
      ...(command !== undefined ? { command: redact(command) } : {}),
      choices,
    },
  }
}

/** 根据 ACP `tool_call` / `tool_call_update` 刷新当前工具状态。 */
export function buildAcpToolState(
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
