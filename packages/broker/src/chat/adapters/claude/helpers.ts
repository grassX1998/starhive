import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, createReadStream, fstatSync, openSync, readSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

import { MAX_CHAT_DELTA_CHARS, MAX_CHAT_TEXT_CHARS } from '@starhive/protocol'
import type {
  ChatApprovalKind,
  ChatAttachment,
  ChatCatalogMcp,
  ChatMessage,
  ChatQuestion,
  ChatStreamEvent,
  ChatTodoItem,
  ChatToolDetail,
} from '@starhive/protocol'

import type { EngineRuntime, EngineStartOptions, SendPayload } from '../../contracts.js'
import type { ChildHistoryEntry } from '../shared/childHistory.js'
import { buildUnifiedDiff, splitDiffLines } from '../shared/diff.js'
import { CLAUDE_CHILD_REF_RE } from './types.js'

export const TOOL_DETAIL_TEXT_LIMIT = 4_000
export const QUEUE_PREVIEW_LIMIT = 500
export const QUESTION_TEXT_LIMIT = 4_000
export const TASK_OUTPUT_TAIL_BYTES = 64 * 1024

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

interface TranscriptEntry {
  id: string
  role: 'user' | 'assistant'
  parts: string[]
  pendingTextParts: string[]
  events: ChatStreamEvent[]
  at: string
  pendingTextAt?: string
  segmentSeq: number
}

export type BuiltQuestions =
  | { questions: ChatQuestion[]; questionEntries: Array<{ key: string; text: string }> }
  | { error: string }

export function controlResponseFrame(
  requestId: string,
  response: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response },
  }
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

export function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.trunc(value)
}

export function positiveInt(value: unknown): number | undefined {
  const parsed = nonNegativeInt(value)
  return parsed !== undefined && parsed > 0 ? parsed : undefined
}

export function nonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return value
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
  const details = isObject(usage['output_tokens_details']) ? usage['output_tokens_details'] : undefined
  return (
    (details !== undefined ? nonNegativeInt(details['thinking_tokens']) : undefined) ??
    nonNegativeInt(usage['thinking_tokens'])
  )
}

export function cacheWriteTokens(usage: Record<string, unknown>): number | undefined {
  const direct = nonNegativeInt(usage['cache_creation_input_tokens'])
  if (direct !== undefined) return direct
  const creation = isObject(usage['cache_creation']) ? usage['cache_creation'] : undefined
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

export function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

export function previewText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, QUEUE_PREVIEW_LIMIT)
}

export function resolveUserPath(path: string, cwd: string): string {
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return isAbsolute(path) ? path : resolve(cwd, path)
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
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
    if (!isObject(raw)) return { error: '问题不是对象' }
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
      if (!isObject(option)) return { error: '选项不是对象' }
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

export function buildArgs(options: EngineStartOptions, runtime: EngineRuntime): string[] {
  const args = [
    '--print',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool',
    'stdio',
    '--permission-mode',
    options.mode,
    '--allow-dangerously-skip-permissions',
    '--strict-mcp-config',
    '--await-initialize',
  ]
  if (runtime.model !== undefined) args.push('--model', runtime.model)
  if (options.forkFrom !== undefined) {
    args.push('--resume', options.forkFrom.resumeId, '--fork-session')
    if (options.forkFrom.prevUuid !== undefined && options.forkFrom.prevUuid.length > 0) {
      args.push('--resume-session-at', options.forkFrom.prevUuid)
    }
  } else if (options.resumeId !== undefined) {
    args.push('--resume', options.resumeId)
  }
  return args
}

export function isPlanFileInConfig(filePath: string, configDir: string): boolean {
  if (configDir.length === 0) return false
  const plansDir = resolve(configDir, 'plans')
  const resolved = isAbsolute(filePath) ? resolve(filePath) : resolve(configDir, filePath)
  return resolved.startsWith(`${plansDir}/`)
}

export async function readImageBlocks(attachments: ChatAttachment[]): Promise<unknown[]> {
  const blocks: unknown[] = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'image' || attachment.mimeType === undefined) continue
    const data = await readFile(attachment.path)
    blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: attachment.mimeType, data: data.toString('base64') },
    })
  }
  return blocks
}

function formatLineRange(attachment: ChatAttachment): string {
  const { startLine, endLine } = attachment
  if (startLine === undefined) return ''
  if (endLine !== undefined && endLine !== startLine) return `（第 ${startLine}-${endLine} 行）`
  return `（第 ${startLine} 行）`
}

export function composeUserText(text: string, allAttachments: ChatAttachment[]): string {
  const attachments = allAttachments.filter(attachment => attachment.kind !== 'image')
  if (attachments.length === 0) return text
  const blocks = attachments.map(attachment => {
    const label = attachment.kind === 'selection' ? '选区' : '文件'
    const lines = formatLineRange(attachment)
    const header = `[附加${label}：${attachment.path}${lines}]`
    if (attachment.text === undefined || attachment.text.length === 0) return header
    return `${header}\n\`\`\`\n${attachment.text}\n\`\`\``
  })
  return `${blocks.join('\n\n')}\n\n${text}`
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

/** 读取后台任务 output_file 尾部（有界 ≤64 KiB），失败或空文件返回 undefined。 */
export function readTaskOutputTail(filePath: string): string | undefined {
  if (filePath.length === 0) return undefined
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const size = fstatSync(fd).size
    if (size <= 0) return undefined
    const readLen = Math.min(size, TASK_OUTPUT_TAIL_BYTES)
    const offset = Math.max(0, size - readLen)
    const buf = Buffer.allocUnsafe(readLen)
    const bytes = readSync(fd, buf, 0, readLen, offset)
    if (bytes <= 0) return undefined
    const text = buf.subarray(0, bytes).toString('utf8').trimEnd()
    return text.length > 0 ? text : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore close error
      }
    }
  }
}

export async function locateSubagentTranscript(
  configDir: string,
  sessionId: string,
  agentId: string,
): Promise<string | undefined> {
  const projectsDir = join(configDir, 'projects')
  let entries: Array<{ name: string; isDirectory(): boolean }>
  try {
    entries = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(projectsDir, entry.name, sessionId, 'subagents', `agent-${agentId}.jsonl`)
    try {
      if ((await stat(candidate)).isFile()) return candidate
    } catch {
      // 不在这个项目目录下。
    }
  }
  return undefined
}

function transcriptUserText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim().length > 0 ? content : undefined
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const block of content) {
    if (isObject(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      if (block['text'].trim().length > 0) texts.push(block['text'])
    }
  }
  return texts.length > 0 ? texts.join('\n\n') : undefined
}

const SUBAGENT_REASONING_MAX_CHARS = Math.min(16_000, MAX_CHAT_DELTA_CHARS)

type ToolCallStreamEvent = Extract<ChatStreamEvent, { type: 'tool_call' }>

function transcriptTimestamp(value: unknown): string {
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    if (!Number.isNaN(ms)) return new Date(ms).toISOString()
  }
  return new Date().toISOString()
}

function transcriptTimestampMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

function extractNestedChildRef(
  toolName: string,
  toolUseResult: Record<string, unknown> | undefined,
  sessionId: string | undefined,
): string | undefined {
  if (sessionId === undefined || toolUseResult === undefined) return undefined
  if (toolName !== 'Agent' && toolName !== 'Task') return undefined
  const nestedAgentId = stringField(toolUseResult, 'agentId')
  if (nestedAgentId === undefined) return undefined
  const candidate = `${sessionId}:${nestedAgentId}`
  return CLAUDE_CHILD_REF_RE.test(candidate) ? candidate : undefined
}

export async function readSubagentTranscriptEntries(
  file: string,
  sessionId?: string,
): Promise<ChildHistoryEntry[]> {
  const entries: TranscriptEntry[] = []
  const byMessageId = new Map<string, TranscriptEntry>()
  const toolCallsById = new Map<string, { event: ToolCallStreamEvent; startedAtMs?: number }>()
  let reasoningSeq = 0
  let fallbackToolSeq = 0

  const flushAssistantText = (entry: TranscriptEntry): void => {
    if (entry.pendingTextParts.length === 0) return
    const joined = entry.pendingTextParts.join('\n\n').trim()
    const at = entry.pendingTextAt ?? entry.at
    entry.pendingTextParts = []
    entry.pendingTextAt = undefined
    if (joined.length === 0) return
    entry.segmentSeq += 1
    const segId = entry.segmentSeq === 1 ? entry.id : `${entry.id}-t${entry.segmentSeq}`
    entry.events.push({
      type: 'message',
      message: {
        id: segId.slice(0, 128),
        role: 'assistant',
        text: joined.slice(0, MAX_CHAT_TEXT_CHARS),
        at,
      },
    })
  }

  const lines = createInterface({
    input: createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  })
  for await (const line of lines) {
    if (!line.includes('"user"') && !line.includes('"assistant"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObject(parsed) || parsed['isMeta'] === true) continue
    const type = parsed['type']
    if (type !== 'user' && type !== 'assistant') continue
    const message = parsed['message']
    if (!isObject(message)) continue
    const at = transcriptTimestamp(parsed['timestamp'])
    const atMs = transcriptTimestampMs(parsed['timestamp'])
    const uuid = stringField(parsed, 'uuid')
    const fallbackId = `line-${entries.length}`
    const id = uuid !== undefined && uuid.length <= 128 ? uuid : fallbackId

    if (type === 'user') {
      const content = message['content']
      const toolUseResult = isObject(parsed['tool_use_result']) ? parsed['tool_use_result'] : undefined
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObject(block) || block['type'] !== 'tool_result') continue
          const toolUseId = stringField(block, 'tool_use_id')
          if (toolUseId === undefined) continue
          const tracked = toolCallsById.get(toolUseId)
          if (tracked === undefined) continue
          const failed = block['is_error'] === true
          tracked.event.status = failed ? 'failed' : 'succeeded'
          const rawOutput = contentToText(block['content']).trimEnd()
          if (rawOutput.length > 0) {
            tracked.event.output = truncate(rawOutput, TOOL_DETAIL_TEXT_LIMIT)
          }
          if (atMs !== undefined && tracked.startedAtMs !== undefined && atMs >= tracked.startedAtMs) {
            tracked.event.durationMs = Math.round(atMs - tracked.startedAtMs)
          }
          const nestedRef = extractNestedChildRef(tracked.event.name, toolUseResult, sessionId)
          if (nestedRef !== undefined) {
            tracked.event.childRef = nestedRef
          }
        }
      }
      const text = transcriptUserText(content)
      if (text === undefined) continue
      entries.push({
        id,
        role: 'user',
        parts: [text],
        pendingTextParts: [],
        events: [],
        at,
        segmentSeq: 0,
      })
      continue
    }

    const messageId = stringField(message, 'id')
    let target = messageId !== undefined ? byMessageId.get(messageId) : undefined
    if (target === undefined) {
      target = { id, role: 'assistant', parts: [], pendingTextParts: [], events: [], at, segmentSeq: 0 }
      entries.push(target)
      if (messageId !== undefined) byMessageId.set(messageId, target)
    }

    const content = message['content']
    if (typeof content === 'string') {
      if (content.trim().length > 0) {
        target.parts.push(content)
        target.pendingTextParts.push(content)
        target.pendingTextAt = at
      }
      continue
    }
    if (!Array.isArray(content)) continue

    for (const block of content) {
      if (!isObject(block)) continue
      const blockType = block['type']
      if (blockType === 'thinking') {
        const thinking =
          typeof block['thinking'] === 'string'
            ? block['thinking']
            : typeof block['text'] === 'string'
              ? block['text']
              : ''
        const trimmed = thinking.trim()
        if (trimmed.length > 0) {
          flushAssistantText(target)
          reasoningSeq += 1
          target.events.push({
            type: 'reasoning_delta',
            text: truncate(trimmed, SUBAGENT_REASONING_MAX_CHARS),
            blockId: `sub-reason-${reasoningSeq}`,
          })
        }
        continue
      }
      if (blockType === 'text' && typeof block['text'] === 'string' && block['text'].trim().length > 0) {
        target.parts.push(block['text'])
        target.pendingTextParts.push(block['text'])
        target.pendingTextAt = at
        continue
      }
      if (blockType === 'tool_use' && typeof block['name'] === 'string' && block['name'].length > 0) {
        flushAssistantText(target)
        const rawName = block['name']
        const input = isObject(block['input']) ? block['input'] : {}
        const summary = summarizeToolCall(rawName, input)
        target.parts.push(`[${rawName}] ${summary}`)
        const rawToolId = stringField(block, 'id')
        fallbackToolSeq += 1
        const toolId = (rawToolId ?? `sub-tool-${fallbackToolSeq}`).slice(0, 128)
        const described = describeTool(rawName, input)
        const toolEvent: ToolCallStreamEvent = {
          type: 'tool_call',
          id: toolId,
          name: rawName.slice(0, 128),
          status: 'running',
          summary: summary.slice(0, MAX_CHAT_TEXT_CHARS),
          input: stringifyTruncated(input),
          ...(described.kind !== undefined ? { kind: described.kind } : {}),
          ...(described.detail !== undefined ? { detail: described.detail } : {}),
        }
        target.events.push(toolEvent)
        toolCallsById.set(toolId, { event: toolEvent, ...(atMs !== undefined ? { startedAtMs: atMs } : {}) })
        const diff = computeFileDiff(rawName, input)
        if (diff !== undefined) {
          target.events.push({
            type: 'file_diff',
            path: diff.path,
            added: diff.added,
            removed: diff.removed,
            ...(diff.patch !== undefined ? { patch: diff.patch.slice(0, MAX_CHAT_TEXT_CHARS) } : {}),
          })
        }
      }
    }
  }

  const result: ChildHistoryEntry[] = []
  for (const entry of entries) {
    if (entry.role === 'assistant') flushAssistantText(entry)
    if (entry.parts.length === 0 && entry.events.length === 0) continue
    const fallbackMessage: ChatMessage | undefined =
      entry.parts.length > 0
        ? {
            id: entry.id,
            role: entry.role,
            text: entry.parts.join('\n\n').slice(0, MAX_CHAT_TEXT_CHARS),
            at: entry.at,
          }
        : undefined
    const events: ChatStreamEvent[] = [...entry.events]
    if (entry.role === 'user' && fallbackMessage !== undefined) {
      events.push({ type: 'message', message: fallbackMessage })
    }
    result.push({
      ...(fallbackMessage !== undefined ? { message: fallbackMessage } : {}),
      events,
    })
  }
  return result
}

export async function readSubagentTranscript(file: string): Promise<ChatMessage[]> {
  const entries = await readSubagentTranscriptEntries(file)
  return entries
    .map(entry => entry.message)
    .filter((message): message is ChatMessage => message !== undefined)
}

export function computeFileDiff(
  name: string,
  input: unknown,
): { path: string; added: number; removed: number; patch?: string } | undefined {
  if (!isObject(input)) return undefined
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
      if (!isObject(edit)) continue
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

export function classifyError(text: string): 'auth' | 'network' | 'engine' {
  if (
    /(authentication|authorization|unauthorized|forbidden|invalid[ _-]?(api[ _-]?)?(key|token)|api[ _-]?key|401|403|billing|credit|permission denied)/i.test(
      text,
    )
  ) {
    return 'auth'
  }
  if (
    /(network|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|socket|timed? ?out|DNS)/i.test(
      text,
    )
  ) {
    return 'network'
  }
  return 'engine'
}

export function substituteEnv(value: unknown, env: Record<string, string>): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][0-9A-Za-z_]*)\}/g, (whole, name: string) => {
      const replacement = env[name]
      return replacement !== undefined ? replacement : whole
    })
  }
  if (Array.isArray(value)) return value.map(item => substituteEnv(item, env))
  if (isObject(value)) {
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
        if (isObject(block) && typeof block['text'] === 'string') return block['text']
        return ''
      })
      .filter(text => text.length > 0)
      .join('\n')
  }
  return isObject(content) ? stringifyFull(content) : ''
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

export function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text
}

export function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

export function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise<boolean>(resolve => {
    const onExit = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      child.off('close', onExit)
      resolve(false)
    }, timeoutMs)
    child.once('close', onExit)
  })
}
