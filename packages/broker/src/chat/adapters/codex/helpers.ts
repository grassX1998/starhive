import { readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatCatalogCommand,
  ChatCatalogMcp,
  ChatCatalogSkill,
  ChatMention,
  ChatMode,
  ChatQuestion,
  ChatSendDelivery,
  ChatTodoItem,
  ChatToolStatus,
} from '@starhive/protocol'

import type { AdapterCatalog, AdapterEvent, AdapterQuestionAnswer, SendPayload } from '../../contracts.js'

export const CODEX_APP_SERVER_ARGS = ['app-server', '--listen', 'stdio://']
export const CLIENT_INFO = { name: 'starhive', version: '0.1.0' } as const
export const REQUEST_TIMEOUT_MS = 15_000
export const SKILLS_TIMEOUT_MS = 3_000
export const CLOSE_GRACE_MS = 2_000
export const SIGTERM_GRACE_MS = 1_000
export const SECRET_MIN_LENGTH = 8
export const STDERR_TAIL_CHARS = 4_096
export const SUMMARY_LIMIT = 200

export const CODEX_FEATURES = [
  'commands',
  'skills',
  'compact',
  'compaction',
  'question',
  'todo',
  'usage',
  'toolOutput',
  'mentions',
  'subagents',
  'childHistory',
  'fork',
  'interrupt',
  'setModel',
  'reasoningEnd',
  'steer',
  'queue',
  'queueCancel',
  'mcpStatus',
  'mcpControl',
  'shell',
  'export',
  'stopTask',
] as const
export const CODEX_QUEUE_PREVIEW_LIMIT = 500
export const USER_INPUT_REQUEST = 'item/tool/requestUserInput'

export interface CodexQueuedItem {
  clientMessageId: string
  version: number
  preview: string
  delivery: ChatSendDelivery
  payload: SendPayload
  state: 'queued' | 'sending'
}

export function codexQueuePreview(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  return singleLine.length > CODEX_QUEUE_PREVIEW_LIMIT
    ? singleLine.slice(0, CODEX_QUEUE_PREVIEW_LIMIT)
    : singleLine
}

/** 解析 Codex `mcpServerStatus/list` 响应为协议 `ChatCatalogMcp[]`。 */
export function parseCodexMcpServerStatusList(result: unknown): ChatCatalogMcp[] {
  if (!isRecord(result)) return []
  const rawList = Array.isArray(result.data)
    ? result.data
    : Array.isArray(result.servers)
      ? result.servers
      : []
  const servers: ChatCatalogMcp[] = []
  const seen = new Set<string>()
  for (const item of rawList) {
    if (!isRecord(item)) continue
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 128) : ''
    if (name.length === 0 || seen.has(name)) continue
    seen.add(name)
    const rawStatus =
      typeof item.status === 'string'
        ? item.status.toLowerCase()
        : typeof item.authStatus === 'string'
          ? item.authStatus.toLowerCase()
          : ''
    const state: ChatCatalogMcp['state'] =
      rawStatus.includes('fail') || rawStatus.includes('error') || rawStatus.includes('unauth')
        ? 'failed'
        : rawStatus.includes('disabl')
          ? 'disabled'
          : (rawStatus.includes('connect') && !rawStatus.includes('connected')) ||
              rawStatus.includes('pend')
            ? 'pending'
            : 'connected'
    const toolsCount = Array.isArray(item.tools)
      ? item.tools.length
      : isRecord(item.tools)
        ? Object.keys(item.tools).length
        : undefined
    const errorText =
      typeof item.error === 'string' && item.error.trim().length > 0
        ? item.error.trim().slice(0, 500)
        : undefined
    servers.push({
      name,
      state,
      ...(toolsCount !== undefined ? { tools: toolsCount } : {}),
      ...(errorText !== undefined ? { error: errorText } : {}),
    })
    if (servers.length >= 256) break
  }
  return servers
}

export interface CodexPendingQuestion {
  id: string | number
  questions: ChatQuestion[]
  /** ChatQuestion.key → Codex 原生 question.id。 */
  keyToNativeId: Map<string, string>
}

export const CODEX_BUILTIN_COMMANDS: readonly ChatCatalogCommand[] = [
  { name: 'compact', description: '压缩当前对话上下文', source: 'builtin' },
  { name: 'review', description: '审查当前工作区改动或指定目标', source: 'builtin', args: '[说明或目标]' },
]

export interface CodexSkillEntry {
  name: string
  path: string
  description?: string
  source?: ChatCatalogSkill['source']
}

export const COMMAND_APPROVAL = 'item/commandExecution/requestApproval'
export const FILE_APPROVAL = 'item/fileChange/requestApproval'
export const LEGACY_EXEC_APPROVAL = 'execCommandApproval'
export const LEGACY_PATCH_APPROVAL = 'applyPatchApproval'

export interface ModeSettings {
  approvalPolicy: 'on-request' | 'never'
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  sandboxPolicy: Record<string, unknown>
}

/** 协议层三种 Codex 模式 → app-server 的审批策略与沙箱。 */
export const MODE_SETTINGS: Record<'read-only' | 'auto' | 'full-access', ModeSettings> = {
  'read-only': {
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
  },
  auto: {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
  },
  'full-access': {
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    sandboxPolicy: { type: 'dangerFullAccess' },
  },
}

export async function referencesModelCatalog(configDir: string): Promise<boolean> {
  try {
    const toml = await readFile(join(configDir, 'config.toml'), 'utf8')
    return /^\s*model_catalog_json\s*=/m.test(toml)
  } catch {
    return false
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function modeSettings(mode: ChatMode): ModeSettings {
  if (mode === 'read-only' || mode === 'auto' || mode === 'full-access') {
    return MODE_SETTINGS[mode]
  }
  throw new Error(`mode ${mode} is not supported by codex`)
}

/** 解析 Codex `skills/list` 响应，提取已启用技能（含绝对路径供 turn/start 的 SkillUserInput 使用）。 */
export function parseCodexSkillsList(result: unknown): CodexSkillEntry[] {
  if (!isRecord(result) || !Array.isArray(result.data)) return []
  const skills: CodexSkillEntry[] = []
  const seen = new Set<string>()
  for (const bucket of result.data) {
    if (!isRecord(bucket) || !Array.isArray(bucket.skills)) continue
    for (const raw of bucket.skills) {
      if (!isRecord(raw)) continue
      if (raw.enabled === false) continue
      const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 128) : ''
      const path = typeof raw.path === 'string' ? raw.path.trim() : ''
      if (name.length === 0 || path.length === 0 || seen.has(name)) continue
      seen.add(name)
      const iface = isRecord(raw.interface) ? raw.interface : undefined
      const rawDesc =
        (typeof iface?.shortDescription === 'string' && iface.shortDescription.trim().length > 0
          ? iface.shortDescription
          : typeof raw.shortDescription === 'string' && raw.shortDescription.trim().length > 0
            ? raw.shortDescription
            : typeof raw.description === 'string'
              ? raw.description
              : ''
        ).trim()
      const scope = typeof raw.scope === 'string' ? raw.scope : ''
      const source: ChatCatalogSkill['source'] | undefined =
        scope === 'system' || scope === 'admin'
          ? 'global'
          : scope === 'user' || scope === 'repo'
            ? 'device'
            : undefined
      skills.push({
        name,
        path,
        ...(rawDesc.length > 0 ? { description: rawDesc.slice(0, 2000) } : {}),
        ...(source !== undefined ? { source } : {}),
      })
      if (skills.length >= 256) return skills
    }
  }
  return skills
}

/** 合成 Codex chat.v3 catalog：内置命令 + 已启用技能（统一走 `/` 命令列表，同时公布 `skills`）。 */
export function buildCodexCatalog(
  skills: readonly CodexSkillEntry[],
  model?: string,
  mode?: ChatMode,
  mcpServers?: readonly ChatCatalogMcp[],
): AdapterCatalog {
  const catalogSkills: ChatCatalogSkill[] = skills.map(skill => ({
    name: skill.name,
    ...(skill.description !== undefined ? { description: skill.description } : {}),
    ...(skill.source !== undefined ? { source: skill.source } : {}),
  }))
  const commands: ChatCatalogCommand[] = []
  const seen = new Set<string>()
  for (const builtin of CODEX_BUILTIN_COMMANDS) {
    seen.add(builtin.name)
    commands.push({ ...builtin })
  }
  for (const skill of skills) {
    if (seen.has(skill.name)) continue
    seen.add(skill.name)
    commands.push({
      name: skill.name,
      ...(skill.description !== undefined ? { description: skill.description } : {}),
      source: 'skill',
    })
    if (commands.length >= 256) break
  }
  return {
    features: [...CODEX_FEATURES],
    commands,
    skills: catalogSkills.slice(0, 256),
    ...(mcpServers !== undefined && mcpServers.length > 0
      ? { mcp: mcpServers.slice(0, 256).map(item => ({ ...item })) }
      : {}),
    ...(model !== undefined || mode !== undefined
      ? {
          current: {
            model: (model ?? 'default').slice(0, 200),
            ...(mode !== undefined ? { mode } : {}),
          },
        }
      : {}),
  }
}

/** `/review [args]` → Codex `review/start` 的 ReviewTarget。 */
export function parseCodexReviewTarget(args?: string): Record<string, unknown> {
  const trimmed = args?.trim() ?? ''
  if (trimmed.length === 0) return { type: 'uncommittedChanges' }
  return { type: 'custom', instructions: trimmed }
}

/** 解析 Codex `item/tool/requestUserInput` 服务端请求为标准 ChatQuestion[]。 */
export function buildCodexQuestions(
  params: Record<string, unknown>,
): { questions: ChatQuestion[]; keyToNativeId: Map<string, string> } | null {
  if (!Array.isArray(params.questions) || params.questions.length === 0) return null
  const questions: ChatQuestion[] = []
  const keyToNativeId = new Map<string, string>()
  const usedKeys = new Set<string>()
  const slice = params.questions.slice(0, 4)
  for (let index = 0; index < slice.length; index += 1) {
    const raw = slice[index]
    if (!isRecord(raw)) continue
    const nativeId = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `q${index + 1}`
    const questionText = typeof raw.question === 'string' ? raw.question.trim().slice(0, 2000) : ''
    if (questionText.length === 0) continue
    const header =
      typeof raw.header === 'string' && raw.header.trim().length > 0
        ? raw.header.trim().slice(0, 200)
        : undefined
    let key = nativeId.length <= 128 && !usedKeys.has(nativeId) ? nativeId : `q${index + 1}`
    while (usedKeys.has(key)) key = `${key}_`
    usedKeys.add(key)
    keyToNativeId.set(key, nativeId)

    const rawOptions = Array.isArray(raw.options) ? raw.options.slice(0, 8) : []
    const options: ChatQuestion['options'] = []
    const seenLabels = new Set<string>()
    for (const rawOpt of rawOptions) {
      if (!isRecord(rawOpt)) continue
      const label = typeof rawOpt.label === 'string' ? rawOpt.label.trim().slice(0, 1000) : ''
      if (label.length === 0 || seenLabels.has(label)) continue
      seenLabels.add(label)
      const description =
        typeof rawOpt.description === 'string' && rawOpt.description.trim().length > 0
          ? rawOpt.description.trim().slice(0, 1000)
          : undefined
      options.push({
        value: label,
        label,
        ...(description !== undefined ? { description } : {}),
      })
    }
    questions.push({
      key,
      ...(header !== undefined ? { header } : {}),
      question: questionText,
      multiSelect: false,
      allowOther: raw.isOther === true || options.length === 0,
      required: true,
      options,
    })
  }
  return questions.length > 0 ? { questions, keyToNativeId } : null
}

/** 构造 Codex `ToolRequestUserInputResponse`。 */
export function formatCodexQuestionResponse(
  pending: CodexPendingQuestion,
  response: AdapterQuestionAnswer,
): { answers: Record<string, { answers: string[] }> } {
  if (response.status === 'cancelled') return { answers: {} }
  const answers: Record<string, { answers: string[] }> = {}
  for (const question of pending.questions) {
    const nativeId = pending.keyToNativeId.get(question.key) ?? question.key
    const values = response.answers?.[question.key]
    answers[nativeId] = { answers: values !== undefined ? [...values] : [] }
  }
  return { answers }
}

/**
 * app-server v2 UserInput：
 * - 图片走 `localImage{path}`（host 与引擎同机，由 codex 自行读取）；
 * - `@` 文件提及走原生 `mention{name, path}`，带行号范围时附加行号说明；
 * - 显式 `/<skill>` 命令或正文中手写的 `$skill` 转为原生 `skill{name, path}` 项；
 * - 文本与其余附件拼成一个 text 项；纯图片/技能消息按需省略空 text。
 */
export function buildUserInput(
  text: string,
  attachments: readonly ChatAttachment[],
  skillsMap?: ReadonlyMap<string, CodexSkillEntry>,
  explicitSkill?: CodexSkillEntry,
  mentions?: readonly ChatMention[],
): unknown[] {
  const input: unknown[] = attachments
    .filter(attachment => attachment.kind === 'image')
    .map(attachment => ({ type: 'localImage', path: attachment.path }))

  const rangedMentions: string[] = []
  if (mentions !== undefined && mentions.length > 0) {
    const seenPaths = new Set<string>()
    for (const mention of mentions) {
      const path = mention.path.trim()
      if (path.length === 0) continue
      if (!seenPaths.has(path)) {
        seenPaths.add(path)
        const name = basename(path) || path
        input.push({ type: 'mention', name, path })
      }
      if (mention.startLine !== undefined) {
        const range =
          mention.endLine !== undefined
            ? `${mention.startLine}-${mention.endLine}`
            : String(mention.startLine)
        rangedMentions.push(`- @${path}:${range}`)
      }
    }
  }

  const matchedSkills: CodexSkillEntry[] = []
  const seenSkills = new Set<string>()
  if (explicitSkill !== undefined) {
    seenSkills.add(explicitSkill.name)
    matchedSkills.push(explicitSkill)
  }
  if (skillsMap !== undefined && skillsMap.size > 0 && text.includes('$')) {
    const pattern = /(?:^|\s)\$([A-Za-z0-9_.:-]+)/g
    for (const match of text.matchAll(pattern)) {
      const name = match[1]
      if (name === undefined || seenSkills.has(name)) continue
      const entry = skillsMap.get(name)
      if (entry === undefined) continue
      seenSkills.add(name)
      matchedSkills.push(entry)
    }
  }
  for (const skill of matchedSkills) {
    input.push({ type: 'skill', name: skill.name, path: skill.path })
  }

  const baseText =
    explicitSkill !== undefined && text.trim().length === 0 ? `$${explicitSkill.name}` : text
  const withRangedMentions =
    rangedMentions.length > 0
      ? `${baseText}${baseText.length > 0 ? '\n\n' : ''}引用的代码行范围：\n${rangedMentions.join('\n')}`
      : baseText
  const composed = formatUserInput(
    withRangedMentions,
    attachments.filter(attachment => attachment.kind !== 'image'),
  )
  if (composed.length > 0 || input.length === 0) input.push({ type: 'text', text: composed })
  return input
}

/** 附件按「路径（+行号）」列表拼进文本；有内容时附 fenced 代码块。 */
function formatUserInput(text: string, attachments: readonly ChatAttachment[]): string {
  if (attachments.length === 0) return text
  const blocks = attachments.map(attachment => {
    const location = attachmentLocation(attachment)
    if (attachment.text !== undefined && attachment.text.length > 0) {
      return `- ${location}\n\`\`\`\n${attachment.text}\n\`\`\``
    }
    return `- ${location}`
  })
  return `${text}\n\n附加的上下文：\n${blocks.join('\n')}`
}

function attachmentLocation(attachment: ChatAttachment): string {
  if (attachment.kind === 'selection' && attachment.startLine !== undefined) {
    const end = attachment.endLine !== undefined ? `-${attachment.endLine}` : ''
    return `${attachment.path}:${attachment.startLine}${end}`
  }
  return attachment.path
}

export function toolStatus(status: unknown, completed: boolean): ChatToolStatus {
  if (status === 'completed') return 'succeeded'
  if (
    status === 'failed' ||
    status === 'declined' ||
    status === 'errored' ||
    status === 'interrupted'
  ) {
    return 'failed'
  }
  return completed ? 'succeeded' : 'running'
}

export function approvalChoices(available: unknown): ChatApprovalDecision[] {
  if (!Array.isArray(available)) return ['once', 'session', 'reject']
  const values = new Set(available.filter((value): value is string => typeof value === 'string'))
  const choices: ChatApprovalDecision[] = []
  if (values.has('accept') || values.has('approved')) choices.push('once')
  if (values.has('acceptForSession') || values.has('approved_for_session')) choices.push('session')
  if (
    values.has('decline') ||
    values.has('cancel') ||
    values.has('denied') ||
    values.has('abort')
  ) {
    choices.push('reject')
  }
  return choices.length > 0 ? choices : ['reject']
}

export function approvalResult(
  method: string,
  decision: ChatApprovalDecision,
): Record<string, unknown> {
  if (method === COMMAND_APPROVAL || method === FILE_APPROVAL) {
    return {
      decision:
        decision === 'once' ? 'accept' : decision === 'session' ? 'acceptForSession' : 'decline',
    }
  }
  // 旧版 execCommandApproval / applyPatchApproval 使用 ReviewDecision。
  return {
    decision:
      decision === 'once'
        ? 'approved'
        : decision === 'session'
          ? 'approved_for_session'
          : { denied: { rejection: '用户拒绝' } },
  }
}

export function buildCodexApproval(
  nativeRef: string,
  method: string,
  params: Record<string, unknown>,
): Extract<AdapterEvent, { type: 'approval' }> | null {
  if (method === COMMAND_APPROVAL) {
    const command = typeof params.command === 'string' ? params.command : undefined
    const writeStdin = params.kind === 'writeStdin'
    return {
      type: 'approval',
      nativeRef,
      kind: writeStdin ? 'other' : 'command',
      tool: writeStdin ? 'write_stdin' : 'exec_command',
      summary:
        command !== undefined ? `运行命令 ${truncate(command, SUMMARY_LIMIT)}` : '请求运行命令',
      ...(typeof params.cwd === 'string' && params.cwd.length > 0 ? { target: params.cwd } : {}),
      ...(command !== undefined ? { command } : {}),
      choices: approvalChoices(params.availableDecisions),
    }
  }
  if (method === FILE_APPROVAL) {
    const reason = typeof params.reason === 'string' ? params.reason : ''
    return {
      type: 'approval',
      nativeRef,
      kind: 'file',
      tool: 'apply_patch',
      summary: reason.length > 0 ? truncate(reason, SUMMARY_LIMIT) : '请求修改文件',
      ...(typeof params.grantRoot === 'string' && params.grantRoot.length > 0
        ? { target: params.grantRoot }
        : {}),
      choices: ['once', 'session', 'reject'],
    }
  }
  if (method === LEGACY_EXEC_APPROVAL) {
    const parts = Array.isArray(params.command)
      ? params.command.filter((part): part is string => typeof part === 'string')
      : []
    const command = parts.join(' ')
    return {
      type: 'approval',
      nativeRef,
      kind: 'command',
      tool: 'exec_command',
      summary:
        command.length > 0 ? `运行命令 ${truncate(command, SUMMARY_LIMIT)}` : '请求运行命令',
      ...(typeof params.cwd === 'string' && params.cwd.length > 0 ? { target: params.cwd } : {}),
      ...(command.length > 0 ? { command } : {}),
      choices: ['once', 'session', 'reject'],
    }
  }
  if (method === LEGACY_PATCH_APPROVAL) {
    const reason = typeof params.reason === 'string' ? params.reason : ''
    return {
      type: 'approval',
      nativeRef,
      kind: 'file',
      tool: 'apply_patch',
      summary: reason.length > 0 ? truncate(reason, SUMMARY_LIMIT) : '请求修改文件',
      ...(typeof params.grantRoot === 'string' && params.grantRoot.length > 0
        ? { target: params.grantRoot }
        : {}),
      choices: ['once', 'session', 'reject'],
    }
  }
  return null
}

/** 解析 Codex `turn/plan/updated` 通知的 plan 列表为标准 ChatTodoItem[]。 */
export function parseCodexPlanUpdate(params: Record<string, unknown>): ChatTodoItem[] | null {
  if (!Array.isArray(params.plan)) return null
  const items: ChatTodoItem[] = []
  for (const entry of params.plan) {
    if (!isRecord(entry)) continue
    const rawText =
      typeof entry.step === 'string'
        ? entry.step
        : typeof entry.text === 'string'
          ? entry.text
          : ''
    const trimmed = rawText.trim()
    if (trimmed.length === 0) continue
    const rawStatus = typeof entry.status === 'string' ? entry.status : ''
    const status: ChatTodoItem['status'] =
      rawStatus === 'completed'
        ? 'completed'
        : rawStatus === 'inProgress' || rawStatus === 'in_progress'
          ? 'in_progress'
          : 'pending'
    items.push({ text: truncate(trimmed, 2000), status })
    if (items.length >= 200) break
  }
  return items
}

export function extractErrorMessage(params: Record<string, unknown>): string | undefined {
  const error = isRecord(params.error) ? params.error : params
  return typeof error.message === 'string' ? error.message : undefined
}

export function extractTurnError(turn: Record<string, unknown>): string | undefined {
  if (!isRecord(turn.error)) return undefined
  return typeof turn.error.message === 'string' ? turn.error.message : undefined
}

/** 认证错误优先，其次网络，其余归 engine。 */
export function classifyError(message: string): 'auth' | 'network' | 'engine' {
  if (/(401|403|unauthor|invalid_api_key|authentication|api key|credential)/i.test(message)) {
    return 'auth'
  }
  if (
    /(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|socket|connection|fetch failed|stream disconnected|timeout)/i.test(
      message,
    )
  ) {
    return 'network'
  }
  return 'engine'
}

export function countDiff(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  return { added, removed }
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value
}

export function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? '' : text
  } catch {
    return ''
  }
}

export interface CodexTokenBucket {
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
}

export interface CodexTokenUsageParsed {
  last?: CodexTokenBucket
  total?: CodexTokenBucket
  limitTokens?: number
}

function nonNegIntField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function parseTokenBucket(src: Record<string, unknown>): CodexTokenBucket {
  const inputTokens = nonNegIntField(src.inputTokens)
  const outputTokens = nonNegIntField(src.outputTokens)
  const thinkingTokens = nonNegIntField(src.reasoningOutputTokens)
  const cacheReadTokens = nonNegIntField(src.cachedInputTokens)
  const cacheWriteTokens = nonNegIntField(src.cacheWriteInputTokens)
  const rawTotal = nonNegIntField(src.totalTokens)
  const totalTokens =
    rawTotal > 0 ? rawTotal : inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheWriteTokens
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  }
}

function parseRolloutTokenBucket(src: Record<string, unknown>): CodexTokenBucket {
  const inputTokens = nonNegIntField(src.input_tokens)
  const outputTokens = nonNegIntField(src.output_tokens)
  const thinkingTokens = nonNegIntField(src.reasoning_output_tokens)
  const cacheReadTokens = nonNegIntField(src.cached_input_tokens)
  const cacheWriteTokens = nonNegIntField(src.cache_write_input_tokens)
  const rawTotal = nonNegIntField(src.total_tokens)
  const totalTokens =
    rawTotal > 0 ? rawTotal : inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheWriteTokens
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  }
}

export function zeroCodexTokenBucket(): CodexTokenBucket {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  }
}

/** 计算两个累计桶之间的本轮增量（按字段截断为 >= 0，防止异常倒退出现负数）。 */
export function diffCodexTokenBucket(
  current: CodexTokenBucket,
  previous: CodexTokenBucket,
): CodexTokenBucket {
  const inputTokens = Math.max(0, current.inputTokens - previous.inputTokens)
  const outputTokens = Math.max(0, current.outputTokens - previous.outputTokens)
  const thinkingTokens = Math.max(0, current.thinkingTokens - previous.thinkingTokens)
  const cacheReadTokens = Math.max(0, current.cacheReadTokens - previous.cacheReadTokens)
  const cacheWriteTokens = Math.max(0, current.cacheWriteTokens - previous.cacheWriteTokens)
  const rawTotal = Math.max(0, current.totalTokens - previous.totalTokens)
  const totalTokens =
    rawTotal > 0 ? rawTotal : inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheWriteTokens
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  }
}

const MAX_CODEX_ROLLOUT_BYTES = 64 * 1024 * 1024

/**
 * 读取 Codex 子线程 rollout JSONL 中最新一条 `event_msg(token_count).info.total_token_usage`。
 * 当 app-server 未向客户端转发子线程 `thread/tokenUsage/updated` 通知时，用作兜底对账来源。
 */
export async function readCodexRolloutTokenUsage(
  rolloutPath: string,
): Promise<CodexTokenBucket | null> {
  if (rolloutPath.length === 0) return null
  try {
    const info = await stat(rolloutPath)
    if (!info.isFile() || info.size === 0 || info.size > MAX_CODEX_ROLLOUT_BYTES) return null
    const content = await readFile(rolloutPath, 'utf8')
    const lines = content.split('\n')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]
      if (line === undefined || !line.includes('"token_count"')) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRecord(parsed) || parsed.type !== 'event_msg') continue
      const payload = isRecord(parsed.payload) ? parsed.payload : null
      if (payload === null || payload.type !== 'token_count') continue
      const tokenInfo = isRecord(payload.info) ? payload.info : null
      const total = tokenInfo !== null && isRecord(tokenInfo.total_token_usage)
        ? tokenInfo.total_token_usage
        : null
      if (total === null) continue
      const bucket = parseRolloutTokenBucket(total)
      if (bucket.totalTokens > 0) return bucket
    }
    return null
  } catch {
    return null
  }
}

/** 计算单轮结算时的 usage 事件（与已提交累计桶做增量差值）。 */
export function buildCodexTurnUsageEvent(
  parsed: CodexTokenUsageParsed,
  committedTotal: CodexTokenBucket | null,
  model: string | undefined,
): { event?: Extract<AdapterEvent, { type: 'usage' }>; nextCommitted: CodexTokenBucket | null } {
  const turn =
    committedTotal !== null &&
    parsed.total !== undefined &&
    parsed.total.totalTokens >= committedTotal.totalTokens
      ? diffCodexTokenBucket(parsed.total, committedTotal)
      : (parsed.last ?? parsed.total)
  const usedTokens = (parsed.last ?? parsed.total)?.totalTokens
  const context =
    usedTokens !== undefined || parsed.limitTokens !== undefined
      ? {
          usedTokens: usedTokens ?? 0,
          ...(parsed.limitTokens !== undefined ? { limitTokens: parsed.limitTokens } : {}),
        }
      : undefined
  const event: Extract<AdapterEvent, { type: 'usage' }> | undefined =
    turn !== undefined && turn.totalTokens > 0
      ? {
          type: 'usage',
          turn,
          ...(context !== undefined ? { context } : {}),
          ...(model !== undefined ? { model } : {}),
        }
      : undefined
  return {
    ...(event !== undefined ? { event } : {}),
    nextCommitted: parsed.total ?? committedTotal,
  }
}

/**
 * 解析 Codex app-server `thread/tokenUsage/updated` 通知。
 * - `last` 对应最近一次请求；`total` 为线程累计。
 * - `cachedInputTokens` 按 prompt cache 命中映射为 `cacheReadTokens`；Codex 不提供 cacheWrite。
 */
export function parseCodexTokenUsage(params: unknown): CodexTokenUsageParsed | null {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return null
  const record = params as Record<string, unknown>
  const tokenUsage =
    typeof record.tokenUsage === 'object' && record.tokenUsage !== null && !Array.isArray(record.tokenUsage)
      ? (record.tokenUsage as Record<string, unknown>)
      : record
  const last =
    typeof tokenUsage.last === 'object' && tokenUsage.last !== null && !Array.isArray(tokenUsage.last)
      ? parseTokenBucket(tokenUsage.last as Record<string, unknown>)
      : undefined
  const total =
    typeof tokenUsage.total === 'object' && tokenUsage.total !== null && !Array.isArray(tokenUsage.total)
      ? parseTokenBucket(tokenUsage.total as Record<string, unknown>)
      : undefined
  if (last === undefined && total === undefined) return null

  const limitRaw = tokenUsage.modelContextWindow
  const limitTokens =
    typeof limitRaw === 'number' && Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.floor(limitRaw)
      : undefined

  return {
    ...(last !== undefined ? { last } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(limitTokens !== undefined ? { limitTokens } : {}),
  }
}
