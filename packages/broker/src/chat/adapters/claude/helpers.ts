import { createHash } from 'node:crypto'
import { closeSync, createReadStream, fstatSync, openSync, readSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

import { MAX_CHAT_DELTA_CHARS, MAX_CHAT_TEXT_CHARS } from '@starhive/protocol'
import type { ChatMessage, ChatStreamEvent } from '@starhive/protocol'

import type { EngineRuntime, EngineStartOptions } from '../../contracts.js'
import type { ChildHistoryEntry } from '../shared/childHistory.js'
import { isRecord } from '../shared/parse.js'
import {
  TOOL_DETAIL_TEXT_LIMIT,
  computeFileDiff,
  contentToText,
  describeTool,
  stringField,
  stringifyTruncated,
  summarizeToolCall,
  truncate,
} from './protocol.js'
import { CLAUDE_CHILD_REF_RE } from './types.js'

export {
  QUEUE_PREVIEW_LIMIT,
  QUESTION_TEXT_LIMIT,
  TOOL_DETAIL_TEXT_LIMIT,
  approvalKey,
  blockIndex,
  buildClaudeQuestions,
  buildSendText,
  cacheWriteTokens,
  computeFileDiff,
  contentToText,
  controlResponseFrame,
  describeApproval,
  describeTool,
  elapsedMs,
  errorMessage,
  isObject,
  mcpState,
  mcpToolCount,
  nonNegativeInt,
  nonNegativeNumber,
  parentToolUseId,
  positiveInt,
  previewText,
  splitLines,
  stringArray,
  stringField,
  stringifyFull,
  stringifyTruncated,
  substituteEnv,
  sumTokens,
  summarizeToolCall,
  summarizeToolResult,
  thinkingTokens,
  todoStatus,
  truncate,
  type ApprovalDescription,
  type BuiltQuestions,
  type ToolDetail,
} from './protocol.js'

export const TASK_OUTPUT_TAIL_BYTES = 64 * 1024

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

export function resolveUserPath(path: string, cwd: string): string {
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return isAbsolute(path) ? path : resolve(cwd, path)
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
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
  if (
    runtime.env.STARHIVE_TASK_MODE === '1' &&
    runtime.env.STARHIVE_TASK_DELIVERY_MODE !== 'none' &&
    runtime.env.STARHIVE_TASK_DELIVERY_MODE !== 'local-merge' &&
    runtime.taskDeliveryBrief !== undefined &&
    runtime.taskDeliveryBrief.length > 0
  ) {
    args.push('--append-system-prompt', runtime.taskDeliveryBrief)
  }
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
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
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
    if (!isRecord(parsed) || parsed['isMeta'] === true) continue
    const type = parsed['type']
    if (type !== 'user' && type !== 'assistant') continue
    const message = parsed['message']
    if (!isRecord(message)) continue
    const at = transcriptTimestamp(parsed['timestamp'])
    const atMs = transcriptTimestampMs(parsed['timestamp'])
    const uuid = stringField(parsed, 'uuid')
    const fallbackId = `line-${entries.length}`
    const id = uuid !== undefined && uuid.length <= 128 ? uuid : fallbackId

    if (type === 'user') {
      const content = message['content']
      const toolUseResult = isRecord(parsed['tool_use_result']) ? parsed['tool_use_result'] : undefined
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isRecord(block) || block['type'] !== 'tool_result') continue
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
      if (!isRecord(block)) continue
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
        const input = isRecord(block['input']) ? block['input'] : {}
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

export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}
