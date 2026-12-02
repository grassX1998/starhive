import { basename } from 'node:path'

import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatCatalogCommand,
  ChatCatalogMcp,
  ChatCatalogSkill,
  ChatMention,
  ChatMode,
  ChatQuestion,
  ChatTodoItem,
  ChatToolStatus,
} from '@starhive/protocol'

import type { AdapterCatalog, AdapterEvent, AdapterQuestionAnswer } from '../../contracts.js'
import { isRecord, truncate } from '../shared/parse.js'
import { formatPrompt } from '../shared/prompt.js'
import {
  CODEX_BUILTIN_COMMANDS,
  CODEX_FEATURES,
  COMMAND_APPROVAL,
  FILE_APPROVAL,
  LEGACY_EXEC_APPROVAL,
  LEGACY_PATCH_APPROVAL,
  SUMMARY_LIMIT,
  type CodexPendingQuestion,
  type CodexSkillEntry,
} from './helpers.js'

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
  const composed = formatPrompt(
    withRangedMentions,
    attachments.filter(attachment => attachment.kind !== 'image'),
    'agy',
  )
  if (composed.length > 0 || input.length === 0) input.push({ type: 'text', text: composed })
  return input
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
