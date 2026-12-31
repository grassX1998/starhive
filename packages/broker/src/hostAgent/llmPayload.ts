import { createHash } from 'node:crypto'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { LlmMessage, LlmStreamRequest, LlmToolDefinition } from './types.js'

const DEFAULT_MAX_TOKENS = 8192

/**
 * 基于 hostId 派生稳定的脱敏 OpenAI `prompt_cache_key`（30 字符纯小写 ASCII）：
 * - 同一 hostId 跨轮完全确定性一致，提升 OpenAI 侧路由缓存亲和性；
 * - 单向 SHA-256 截断哈希，绝不泄露主机名、路径或项目名。
 */
export function deriveOpenAiPromptCacheKey(hostId: string): string {
  const normalized = hostId.trim()
  const hash = createHash('sha256')
    .update(`starhive:openai-prompt-cache-key:v1:${normalized}`, 'utf8')
    .digest('hex')
    .slice(0, 24)
  return `sh-hc-${hash}`
}

/** Anthropic Messages API 请求体中的 content 块（序列化用，仅内部使用）。 */
type AnthropicContentBlock = Record<string, unknown>

interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: string | AnthropicContentBlock[]
}

function appendAnthropicUserContent(
  out: AnthropicMessage[],
  content: string | AnthropicContentBlock[],
): void {
  const last = out[out.length - 1]
  if (last === undefined || last.role !== 'user') {
    out.push({ role: 'user', content })
    return
  }
  // 相邻 user 消息合并，避免违反 Anthropic 的 user/assistant 交替约束（如 tool_result 后紧跟插话）。
  const prev: AnthropicContentBlock[] =
    typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content
  const next: AnthropicContentBlock[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : content
  last.content = [...prev, ...next]
}

function attachAnthropicCacheControl(target: AnthropicMessage): void {
  if (typeof target.content === 'string') {
    target.content = [{ type: 'text', text: target.content, cache_control: { type: 'ephemeral' } }]
  } else if (target.content.length > 0) {
    const lastIdx = target.content.length - 1
    target.content = [
      ...target.content.slice(0, lastIdx),
      { ...target.content[lastIdx]!, cache_control: { type: 'ephemeral' } },
    ]
  }
}

export function buildAnthropicMessages(messages: readonly LlmMessage[]): unknown[] {
  const out: AnthropicMessage[] = []
  let compressedBreakpointIdx = -1
  for (const msg of messages) {
    if (msg.role === 'user') {
      const hasImages = msg.images !== undefined && msg.images.length > 0
      const hasDocs = msg.documents !== undefined && msg.documents.length > 0
      if (hasImages || hasDocs) {
        const blocks: AnthropicContentBlock[] = [
          ...(msg.images ?? []).map(img => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mimeType, data: img.base64Data },
          })),
          ...(msg.documents ?? []).map(doc => ({
            type: 'document',
            source: { type: 'base64', media_type: doc.mimeType, data: doc.base64Data },
          })),
        ]
        if (msg.content.trim().length > 0) blocks.push({ type: 'text', text: msg.content })
        appendAnthropicUserContent(out, blocks)
      } else {
        appendAnthropicUserContent(out, msg.content.length > 0 ? msg.content : ' ')
      }
      if (msg.cacheBreakpoint) compressedBreakpointIdx = out.length - 1
    } else if (msg.role === 'user_tool_results') {
      appendAnthropicUserContent(
        out,
        msg.results.map(result => ({
          type: 'tool_result',
          tool_use_id: result.callId,
          content: result.content.length > 0 ? result.content : '(empty)',
          ...(result.isError ? { is_error: true } : {}),
        })),
      )
    } else {
      const blocks: AnthropicContentBlock[] = []
      if (msg.text.length > 0) {
        blocks.push({ type: 'text', text: msg.text })
      }
      for (const call of msg.toolCalls) {
        blocks.push({
          type: 'tool_use',
          id: call.callId,
          name: call.name,
          input: call.input,
        })
      }
      if (blocks.length === 0) {
        blocks.push({ type: 'text', text: '(no output)' })
      }
      out.push({ role: 'assistant', content: blocks })
      if (msg.cacheBreakpoint) compressedBreakpointIdx = out.length - 1
    }
  }
  // Anthropic 最多支持 4 个断点：system + tools + 压缩段末尾 + 末条消息（仅多轮历史启用，避免单轮独立摘要误写缓存）
  const lastIdx = out.length >= 2 ? out.length - 1 : -1
  if (
    compressedBreakpointIdx >= 0 &&
    compressedBreakpointIdx < out.length - 1 &&
    compressedBreakpointIdx !== lastIdx
  ) {
    attachAnthropicCacheControl(out[compressedBreakpointIdx]!)
  }
  if (lastIdx >= 0) {
    attachAnthropicCacheControl(out[lastIdx]!)
  }
  return out
}

export function buildAnthropicTools(
  tools: readonly LlmToolDefinition[],
  omitCacheControl?: boolean,
): unknown[] {
  return tools.map((tool, index) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
    ...(omitCacheControl !== true && index === tools.length - 1
      ? { cache_control: { type: 'ephemeral' } }
      : {}),
  }))
}

export function buildAnthropicPayload(
  route: ResolvedHostLlmRoute,
  req: LlmStreamRequest,
): Record<string, unknown> {
  return {
    model: route.model,
    max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
    ...(req.systemPrefix.trim().length > 0
      ? {
          system: [
            {
              type: 'text',
              text: req.systemPrefix,
              cache_control: { type: 'ephemeral' },
            },
          ],
        }
      : {}),
    messages: buildAnthropicMessages(req.messages),
    ...(req.tools.length > 0
      ? {
          tools: buildAnthropicTools(req.tools, req.omitToolCacheControl),
          tool_choice: req.toolChoiceNone === true ? { type: 'none' } : { type: 'auto' },
        }
      : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
  }
}

export function buildOpenAiMessages(systemPrefix: string, messages: readonly LlmMessage[]): unknown[] {
  const out: unknown[] =
    systemPrefix.trim().length > 0 ? [{ role: 'system', content: systemPrefix }] : []
  for (const msg of messages) {
    if (msg.role === 'user') {
      if (msg.images !== undefined && msg.images.length > 0) {
        const parts: unknown[] = []
        if (msg.content.trim().length > 0) {
          parts.push({ type: 'text', text: msg.content })
        }
        for (const img of msg.images) {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64Data}` },
          })
        }
        out.push({ role: 'user', content: parts })
      } else {
        out.push({ role: 'user', content: msg.content })
      }
    } else if (msg.role === 'user_tool_results') {
      for (const result of msg.results) {
        out.push({
          role: 'tool',
          tool_call_id: result.callId,
          content: result.content,
        })
      }
    } else {
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content:
          msg.text.length > 0 ? msg.text : msg.toolCalls.length > 0 ? null : '(no output)',
      }
      if (msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map(call => ({
          id: call.callId,
          type: 'function',
          function: {
            name: call.name,
            arguments: call.rawInputJson,
          },
        }))
      }
      out.push(entry)
    }
  }
  return out
}

export function buildOpenAiPayload(
  route: ResolvedHostLlmRoute,
  req: LlmStreamRequest,
): Record<string, unknown> {
  const trimmedKey = req.promptCacheKey?.trim()
  const promptCacheKey =
    trimmedKey !== undefined && trimmedKey.length > 0
      ? trimmedKey
      : req.hostId !== undefined && req.hostId.trim().length > 0
        ? deriveOpenAiPromptCacheKey(req.hostId)
        : undefined
  return {
    model: route.model,
    max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
    stream_options: { include_usage: true },
    ...(promptCacheKey !== undefined ? { prompt_cache_key: promptCacheKey } : {}),
    messages: buildOpenAiMessages(req.systemPrefix, req.messages),
    ...(req.tools.length > 0
      ? {
          tools: req.tools.map(tool => ({
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.inputSchema,
            },
          })),
          tool_choice: req.toolChoiceNone === true ? 'none' : 'auto',
        }
      : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
  }
}
