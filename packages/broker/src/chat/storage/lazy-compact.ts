import { createHash } from 'node:crypto'

import type { ChatBlobRef, ChatStreamEvent } from '@starhive/protocol'

import { putChatBlob } from './blob-store.js'
import type { LoggedChatEvent } from './paths.js'

/** 普通非 edit tool_call.input 超过该字节数时改存 blob，事件里只带 inputRef。 */
export const CHAT_TOOL_INPUT_INLINE_BYTES = 1024

/** plan 类工具入参内联上限（前端 `extractAgentPlan` 需直接解析正文/文件路径）。 */
export const CHAT_TOOL_PLAN_INLINE_BYTES = 64 * 1024

/** 带 ArtifactMetadata 标记的文档工具入参内联上限（前端按需抽取产物摘要与反馈状态）。 */
export const CHAT_TOOL_ARTIFACT_META_INLINE_BYTES = 4 * 1024

/** Agent 间发送消息类工具入参内联上限（前端独立卡片直接展示接收者与消息正文）。 */
export const CHAT_TOOL_MESSAGE_INLINE_BYTES = 4 * 1024

/** tool_call.output 超过该字节数时改存 blob，事件里仅带 outputRef，不再带内联预览。 */
export const CHAT_TOOL_OUTPUT_INLINE_BYTES = 2 * 1024

const PLAN_TOOL_NAMES = new Set(['exit_plan_mode', 'exitplanmode', 'update_plan', 'update_steps'])
const MESSAGE_TOOL_NAMES = new Set([
  'sendmessage',
  'sendtosubtask',
  'taskmessage',
  'sendagentmessage',
  'sendpeermessage',
  'sendsubagentmessage',
  'messageagent',
])
const DELEGATION_TOOL_NAMES = new Set([
  'delegatetoprojecthost',
  'delegateprojecthost',
  'createsubtask',
  'spawnsubtask',
  'dispatchsubtask',
  'createtask',
  'dispatchtask',
  'spawntask',
  'sendtotask',
  'steertask',
  'steersubtask',
  'approveproposal',
  'delegate',
  'delegatetask',
  'delegatesubtask',
  'invokesubagent',
  'dispatchagent',
  'spawnagent',
  'runsubagent',
])
const EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'write_file',
  'edit_file',
  'create_file',
  'multiedit',
  'replace_file_content',
  'multi_replace_file_content',
])

function matchesCompactTailToolName(toolName: string, names: ReadonlySet<string>): boolean {
  const trimmed = toolName.trim()
  if (trimmed === '') return false
  const compact = (raw: string): string => raw.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (names.has(compact(trimmed))) return true
  const sep = Math.max(trimmed.lastIndexOf('__'), trimmed.lastIndexOf(':'), trimmed.lastIndexOf('/'))
  if (sep >= 0) {
    const tail = trimmed.slice(trimmed[sep] === '_' ? sep + 2 : sep + 1)
    if (names.has(compact(tail))) return true
  }
  const agyMcp = /^mcp_[^_]+_(.+)$/i.exec(trimmed)
  return agyMcp?.[1] !== undefined && names.has(compact(agyMcp[1]))
}

function isMessageToolName(toolName: string): boolean {
  return matchesCompactTailToolName(toolName, MESSAGE_TOOL_NAMES)
}

function isDelegationToolName(toolName: string): boolean {
  return matchesCompactTailToolName(toolName, DELEGATION_TOOL_NAMES)
}

/**
 * 判断 tool_call.input 是否应内联下发；返回 false 时由调用方转为 content-addressed blob（inputRef）。
 *
 * - plan 工具与短小文档 ArtifactMetadata 工具保留内联，保证计划栏零等待即可抽出；
 * - Agent 发送消息类与 Subtask/委派类工具在 4 KiB 内保留内联，保证独立卡片直接展示目标与指令正文；
 * - 所有 edit/write 工具及超过 1 KiB 的入参一律走 inputRef，避免事件流带入大文件源码/替换文本。
 */
export function shouldInlineToolInput(
  toolName: string,
  toolKind: string | undefined,
  input: string,
): boolean {
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9_]/g, '')
  const bytes = Buffer.byteLength(input, 'utf8')
  if (PLAN_TOOL_NAMES.has(normalized)) {
    return bytes <= CHAT_TOOL_PLAN_INLINE_BYTES
  }
  if (
    toolKind === 'message' ||
    toolKind === 'task' ||
    toolKind === 'agent' ||
    isMessageToolName(toolName) ||
    isDelegationToolName(toolName)
  ) {
    return bytes <= CHAT_TOOL_MESSAGE_INLINE_BYTES
  }
  if (
    bytes <= CHAT_TOOL_ARTIFACT_META_INLINE_BYTES &&
    (input.includes('ArtifactMetadata') ||
      input.includes('run_in_background') ||
      input.includes('IsDaemon'))
  ) {
    return true
  }
  if (toolKind === 'edit' || EDIT_TOOL_NAMES.has(normalized)) {
    return false
  }
  return bytes <= CHAT_TOOL_INPUT_INLINE_BYTES
}

interface ReasoningRun {
  blockId: string
  entries: LoggedChatEvent[]
  text: string
}

/**
 * 把历史 `events.jsonl` 中的冗余内联载荷（reasoning_delta 逐字块、file_diff.patch、
 * 大型或 edit 类 tool_call.input/output）透明降载为 per-chat blob 引用。
 *
 * - 内容寻址（SHA-256）：同一内容再次分页/重连回放时自动复用既有 blobId，不重复写盘；
 * - 若某个 blob 写入失败（如配额触顶），安全保留原事件不中断回放与历史加载。
 */
export async function compactLoggedEventsForLazy(
  root: string,
  chatId: string,
  entries: readonly LoggedChatEvent[],
): Promise<LoggedChatEvent[]> {
  if (entries.length === 0) return []

  const result: LoggedChatEvent[] = []
  const activeReasoning = new Map<string, ReasoningRun>()
  const blobCache = new Map<string, ChatBlobRef>()
  let unnamedCounter = 0

  const putDeduplicatedBlob = async (
    bytes: Buffer,
    mime: string,
    seq: number,
  ): Promise<ChatBlobRef> => {
    const hash = createHash('sha256').update(bytes).digest('hex')
    const cached = blobCache.get(`${mime}\0${hash}`)
    if (cached !== undefined) return cached
    const ref = await putChatBlob(root, chatId, bytes, mime, { seq })
    blobCache.set(`${mime}\0${hash}`, ref)
    return ref
  }

  const flushRun = async (runKey: string, endEntry?: LoggedChatEvent): Promise<void> => {
    const run = activeReasoning.get(runKey)
    if (run !== undefined) activeReasoning.delete(runKey)

    if (endEntry !== undefined && endEntry.event.type === 'reasoning_end') {
      if (run === undefined || run.text.length === 0 || endEntry.event.textRef !== undefined) {
        if (run !== undefined && run.entries.length > 0) result.push(...run.entries)
        result.push(endEntry)
        return
      }
      try {
        const textRef = await putDeduplicatedBlob(
          Buffer.from(run.text, 'utf8'),
          'text/plain; charset=utf-8',
          endEntry.seq,
        )
        result.push({
          seq: endEntry.seq,
          event: { ...endEntry.event, textRef },
        })
      } catch {
        result.push(...run.entries, endEntry)
      }
      return
    }

    if (run === undefined || run.entries.length === 0) return
    const lastEntry = run.entries[run.entries.length - 1]!
    if (run.text.length === 0) {
      result.push(...run.entries)
      return
    }
    try {
      const textRef = await putDeduplicatedBlob(
        Buffer.from(run.text, 'utf8'),
        'text/plain; charset=utf-8',
        lastEntry.seq,
      )
      result.push({
        seq: lastEntry.seq,
        event: {
          type: 'reasoning_end',
          blockId: run.blockId,
          durationMs: 0,
          textRef,
        },
      })
    } catch {
      result.push(...run.entries)
    }
  }

  const flushUnnamedBefore = async (seq: number): Promise<void> => {
    for (const [key, run] of [...activeReasoning]) {
      if (key.startsWith('unnamed:') && run.entries[run.entries.length - 1]!.seq < seq) {
        await flushRun(key)
      }
    }
  }

  for (const entry of entries) {
    const ev = entry.event
    if (ev.type === 'reasoning_delta') {
      const blockId = ev.blockId
      let runKey: string
      let resolvedBlockId: string
      if (blockId !== undefined) {
        runKey = `block:${blockId}`
        resolvedBlockId = blockId
      } else {
        const lastKey = [...activeReasoning.keys()].find(k => k.startsWith('unnamed:'))
        if (lastKey !== undefined) {
          runKey = lastKey
          resolvedBlockId = activeReasoning.get(lastKey)!.blockId
        } else {
          unnamedCounter += 1
          resolvedBlockId = `legacy-${entry.seq}-${unnamedCounter}`
          runKey = `unnamed:${resolvedBlockId}`
        }
      }
      const existing = activeReasoning.get(runKey)
      if (existing !== undefined) {
        existing.entries.push(entry)
        existing.text += ev.text
      } else {
        activeReasoning.set(runKey, {
          blockId: resolvedBlockId,
          entries: [entry],
          text: ev.text,
        })
      }
      continue
    }

    if (ev.type === 'reasoning_end') {
      await flushUnnamedBefore(entry.seq)
      await flushRun(`block:${ev.blockId}`, entry)
      continue
    }

    // 非 reasoning 事件到来前：把无名 delta 段先行刷盘（具名 block 等待其匹配的 reasoning_end）。
    await flushUnnamedBefore(entry.seq)
    if (
      ev.type === 'message' ||
      ev.type === 'turn_state' ||
      ev.type === 'snapshot'
    ) {
      for (const key of [...activeReasoning.keys()]) {
        await flushRun(key)
      }
    }

    if (ev.type === 'file_diff') {
      if (ev.patchRef !== undefined) {
        if (ev.patch !== undefined) {
          const { patch: _patch, ...rest } = ev
          result.push({ seq: entry.seq, event: rest })
        } else {
          result.push(entry)
        }
        continue
      }
      if (ev.patch !== undefined && ev.patch.length > 0) {
        try {
          const patchRef = await putDeduplicatedBlob(
            Buffer.from(ev.patch, 'utf8'),
            'text/x-diff; charset=utf-8',
            entry.seq,
          )
          const { patch: _patch, ...rest } = ev
          result.push({ seq: entry.seq, event: { ...rest, patchRef } })
        } catch {
          result.push(entry)
        }
        continue
      }
      result.push(entry)
      continue
    }

    if (ev.type === 'tool_call') {
      let nextEvent: Extract<ChatStreamEvent, { type: 'tool_call' }> = { ...ev }
      let changed = false

      if (nextEvent.inputRef !== undefined) {
        if (nextEvent.input !== undefined) {
          delete nextEvent.input
          changed = true
        }
      } else if (
        nextEvent.input !== undefined &&
        !shouldInlineToolInput(nextEvent.name, nextEvent.kind, nextEvent.input)
      ) {
        try {
          const inputRef = await putDeduplicatedBlob(
            Buffer.from(nextEvent.input, 'utf8'),
            'application/json; charset=utf-8',
            entry.seq,
          )
          delete nextEvent.input
          nextEvent = { ...nextEvent, inputRef }
          changed = true
        } catch {
          // 写入失败回退原 input
        }
      }

      if (nextEvent.outputRef !== undefined) {
        if (nextEvent.output !== undefined) {
          delete nextEvent.output
          changed = true
        }
      } else if (
        nextEvent.output !== undefined &&
        Buffer.byteLength(nextEvent.output, 'utf8') > CHAT_TOOL_OUTPUT_INLINE_BYTES
      ) {
        try {
          const outputRef = await putDeduplicatedBlob(
            Buffer.from(nextEvent.output, 'utf8'),
            'text/plain; charset=utf-8',
            entry.seq,
          )
          delete nextEvent.output
          nextEvent = { ...nextEvent, outputRef }
          changed = true
        } catch {
          // 写入失败回退原 output
        }
      }

      result.push(changed ? { seq: entry.seq, event: nextEvent } : entry)
      continue
    }

    result.push(entry)
  }

  for (const key of [...activeReasoning.keys()]) {
    await flushRun(key)
  }

  return result
}
