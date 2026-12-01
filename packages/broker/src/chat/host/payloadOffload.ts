import { createHash } from 'node:crypto'

import {
  MAX_CHAT_TEXT_CHARS,
  type ChatBlobRef,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import type { AdapterEvent } from '../contracts.js'
import { CHAT_TOOL_OUTPUT_INLINE_BYTES, shouldInlineToolInput } from '../log.js'
import { CHAT_REASONING_BUFFER_MAX_BYTES } from './types.js'

interface BufferedReasoningBlock {
  text: string
  bytes: number
  startedAt: number
}

interface CachedToolInput {
  hash: string
  inputRef?: ChatBlobRef
}

export interface HostPayloadOffloaderContext {
  logger: Logger
  record: (event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)) => Promise<void>
  putBlobToChat: (
    bytes: Uint8Array,
    mime: string,
    source?: { seq?: number; requestId?: string },
  ) => Promise<ChatBlobRef>
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 思考块内存缓冲与大载荷（reasoning / file_diff / tool input & output）blob 懒加载外置器。 */
export class HostPayloadOffloader {
  private readonly activeReasoning = new Map<string, BufferedReasoningBlock>()
  private activeUnnamedBlockId: string | null = null
  private unnamedBlockCounter = 0
  private readonly toolInputCache = new Map<string, CachedToolInput>()

  constructor(private readonly ctx: HostPayloadOffloaderContext) {}

  clearToolInputCache(): void {
    this.toolInputCache.clear()
  }

  async onReasoningDelta(
    event: Extract<AdapterEvent, { type: 'reasoning_delta' }>,
  ): Promise<void> {
    let blockId = event.blockId
    if (blockId === undefined) {
      if (this.activeUnnamedBlockId === null) {
        this.unnamedBlockCounter += 1
        this.activeUnnamedBlockId = `r-${this.unnamedBlockCounter}`
      }
      blockId = this.activeUnnamedBlockId
    }
    let buffered = this.activeReasoning.get(blockId)
    const isFirstChunk = buffered === undefined
    if (buffered === undefined) {
      buffered = { text: '', bytes: 0, startedAt: Date.now() }
      this.activeReasoning.set(blockId, buffered)
    }
    if (buffered.bytes < CHAT_REASONING_BUFFER_MAX_BYTES && event.text.length > 0) {
      const remaining = CHAT_REASONING_BUFFER_MAX_BYTES - buffered.bytes
      const deltaBytes = Buffer.byteLength(event.text, 'utf8')
      if (deltaBytes <= remaining) {
        buffered.text += event.text
        buffered.bytes += deltaBytes
      } else {
        const clipped = Buffer.from(event.text, 'utf8')
          .subarray(0, remaining)
          .toString('utf8')
          .replace(/\uFFFD$/, '')
        buffered.text += clipped
        buffered.bytes = CHAT_REASONING_BUFFER_MAX_BYTES
      }
    }
    if (isFirstChunk) {
      await this.ctx.record({ type: 'reasoning_start', blockId })
    }
  }

  async flushAllActiveReasoning(): Promise<void> {
    if (this.activeReasoning.size === 0) return
    const blockIds = [...this.activeReasoning.keys()]
    this.activeUnnamedBlockId = null
    for (const blockId of blockIds) {
      await this.flushReasoningBlock(blockId)
    }
  }

  async flushReasoningBlock(blockId: string, durationMs?: number): Promise<void> {
    const entry = this.activeReasoning.get(blockId)
    this.activeReasoning.delete(blockId)
    if (this.activeUnnamedBlockId === blockId) {
      this.activeUnnamedBlockId = null
    }
    const text = entry?.text ?? ''
    const elapsed =
      durationMs !== undefined
        ? Math.max(0, Math.round(durationMs))
        : entry !== undefined
          ? Math.max(0, Date.now() - entry.startedAt)
          : 0
    if (text.length === 0) {
      if (durationMs !== undefined || entry !== undefined) {
        await this.ctx.record({ type: 'reasoning_end', blockId, durationMs: elapsed })
      }
      return
    }
    let textRef: ChatBlobRef | undefined
    try {
      textRef = await this.ctx.putBlobToChat(
        Buffer.from(text, 'utf8'),
        'text/plain; charset=utf-8',
      )
    } catch (error) {
      this.ctx.logger.warn(`failed to store reasoning as blob: ${(error as Error).message}`)
    }
    await this.ctx.record({
      type: 'reasoning_end',
      blockId,
      durationMs: elapsed,
      ...(textRef !== undefined ? { textRef } : {}),
    })
  }

  async buildFileDiffEvent(
    event: Extract<AdapterEvent, { type: 'file_diff' }>,
  ): Promise<ChatStreamEvent> {
    if (event.patch !== undefined && event.patch.length > 0) {
      try {
        const patchRef = await this.ctx.putBlobToChat(
          Buffer.from(event.patch, 'utf8'),
          'text/x-diff; charset=utf-8',
        )
        return {
          type: 'file_diff',
          path: event.path,
          added: event.added,
          removed: event.removed,
          patchRef,
        }
      } catch (error) {
        this.ctx.logger.warn(`failed to store file_diff patch as blob: ${(error as Error).message}`)
      }
    }
    return {
      type: 'file_diff',
      path: event.path,
      added: event.added,
      removed: event.removed,
      ...(event.patch !== undefined ? { patch: event.patch.slice(0, MAX_CHAT_TEXT_CHARS) } : {}),
    }
  }

  /**
   * 归一化 tool_call：
   * - edit/大体积入参存为 inputRef，同一 tool_call 后续状态复用哈希/引用；
   * - >2 KiB 输出存为 outputRef 并省略内联输出；
   * - 其余 v3 关联字段原样透传（detail 由 protocol schema 校验）。
   */
  async buildToolCallEvent(
    event: Extract<AdapterEvent, { type: 'tool_call' }>,
  ): Promise<ChatStreamEvent> {
    let input: string | undefined
    let inputRef: ChatBlobRef | undefined
    if (event.input !== undefined) {
      const hash = sha256Text(event.input)
      const cached = this.toolInputCache.get(event.id)
      if (cached !== undefined && cached.hash === hash) {
        if (cached.inputRef !== undefined) inputRef = cached.inputRef
      } else if (shouldInlineToolInput(event.name, event.kind, event.input)) {
        input = event.input.slice(0, MAX_CHAT_TEXT_CHARS)
        this.toolInputCache.set(event.id, { hash })
      } else {
        try {
          inputRef = await this.ctx.putBlobToChat(
            Buffer.from(event.input, 'utf8'),
            'application/json; charset=utf-8',
          )
          this.toolInputCache.set(event.id, { hash, inputRef })
        } catch (error) {
          this.ctx.logger.warn(`failed to store tool input as blob: ${(error as Error).message}`)
          input = event.input.slice(0, MAX_CHAT_TEXT_CHARS)
          this.toolInputCache.set(event.id, { hash })
        }
      }
    }

    let output = event.output
    let outputRef: ChatBlobRef | undefined
    if (output !== undefined && Buffer.byteLength(output, 'utf8') > CHAT_TOOL_OUTPUT_INLINE_BYTES) {
      try {
        outputRef = await this.ctx.putBlobToChat(
          Buffer.from(output, 'utf8'),
          'text/plain; charset=utf-8',
        )
        output = undefined
      } catch (error) {
        this.ctx.logger.warn(`failed to store tool output as blob: ${(error as Error).message}`)
      }
    }
    if (output !== undefined && output.length > MAX_CHAT_TEXT_CHARS) {
      output = output.slice(0, MAX_CHAT_TEXT_CHARS)
    }

    return {
      type: 'tool_call',
      id: event.id,
      name: event.name.slice(0, 128),
      status: event.status,
      summary: event.summary.slice(0, MAX_CHAT_TEXT_CHARS),
      ...(input !== undefined ? { input } : {}),
      ...(inputRef !== undefined ? { inputRef } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(event.kind !== undefined ? { kind: event.kind } : {}),
      ...(event.parentId !== undefined ? { parentId: event.parentId } : {}),
      ...(event.childRef !== undefined ? { childRef: event.childRef } : {}),
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...(outputRef !== undefined ? { outputRef } : {}),
    }
  }
}
