import type { HostAgentUsage } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { describeError } from '../agentConfig/modelTest.js'
import {
  openHostLlmStreamResponse,
  redactHostLlmMessage,
  resolveHostLlmSecrets,
} from './llmTransport.js'
import {
  createStreamAbortGuard,
  iterateSseLines,
  type StreamAbortGuard,
} from './sseStream.js'
import {
  HostLlmError,
  logToolContractAnomaly,
  type HostLlmErrorOptions,
} from './toolContractGuard.js'
import type {
  LlmMessage,
  LlmStreamRequest,
  LlmStreamResponse,
  LlmToolCall,
  LlmToolDefinition,
} from './types.js'

const DEFAULT_MAX_TOKENS = 8192
const DEFAULT_TIMEOUT_MS = 120_000

export { HostLlmError, type HostLlmErrorOptions }

export type HostLlmFetch = typeof fetch

/** Anthropic Messages API 请求体中的 content 块（序列化用，仅内部使用）。 */
type AnthropicContentBlock = Record<string, unknown>

interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: string | AnthropicContentBlock[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function describeErrorWithCause(error: unknown): string {
  const base = describeError(error)
  if (error instanceof Error && error.cause !== undefined) {
    return `${base} (${describeError(error.cause)})`
  }
  return base
}

function assertHttpEndpointUrl(endpointUrl: string): void {
  let parsed: URL
  try { parsed = new URL(endpointUrl) } catch { throw new HostLlmError(`无效的 LLM 端点 URL`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new HostLlmError(`不受支持的 LLM 端点协议：${parsed.protocol}`)
}

function parseToolInputJson(raw: string, toolName: string): Record<string, unknown> {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return {}
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch {
    throw new HostLlmError(`LLM 流提前中断或参数损坏：工具 "${toolName}" 的参数不是合法 JSON`)
  }
  if (!isPlainObject(parsed)) throw new HostLlmError(`LLM 工具调用参数非法：工具 "${toolName}" 的参数必须为 JSON 对象`)
  return parsed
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

function buildAnthropicMessages(messages: readonly LlmMessage[]): unknown[] {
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
  // Anthropic 最多支持 4 个断点：system + tools + 压缩段末尾 + 倒数第二条稳定消息
  const penultimateIdx = out.length >= 2 ? out.length - 2 : -1
  if (compressedBreakpointIdx >= 0 && compressedBreakpointIdx < out.length - 1 && compressedBreakpointIdx !== penultimateIdx) {
    attachAnthropicCacheControl(out[compressedBreakpointIdx]!)
  }
  if (penultimateIdx >= 0) {
    attachAnthropicCacheControl(out[penultimateIdx]!)
  }
  return out
}

function buildAnthropicTools(tools: readonly LlmToolDefinition[]): unknown[] {
  return tools.map((tool, index) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
    ...(index === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }))
}

async function streamAnthropic(
  route: ResolvedHostLlmRoute,
  req: LlmStreamRequest,
  fetchImpl: HostLlmFetch | undefined,
  guard: StreamAbortGuard,
  timeoutMs: number,
  secrets: readonly string[],
): Promise<LlmStreamResponse> {
  const payload: Record<string, unknown> = {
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
    ...(req.tools.length > 0 ? { tools: buildAnthropicTools(req.tools) } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
  }

  const response = await openHostLlmStreamResponse(
    route,
    {
      'content-type': 'application/json',
      'x-api-key': route.apiKey,
      'anthropic-version': '2023-06-01',
    },
    JSON.stringify(payload),
    req,
    fetchImpl,
    guard,
    timeoutMs,
  )

  try {
    if (!response.ok || response.body === null) {
      const errText = await guard.race(response.text()).catch(() => '')
      throw new HostLlmError(
        redactHostLlmMessage(`HTTP ${response.status}: ${errText.slice(0, 500)}`, secrets),
        response.status,
      )
    }

  let text = ''
  let reasoning = ''
  let stopReason: LlmStreamResponse['stopReason'] = 'unknown'
  let sawTerminal = false
  const usage: HostAgentUsage = { inputTokens: 0, outputTokens: 0 }
  const activeTools = new Map<
    number,
    { callId: string; name: string; initialJson: string; deltaJson: string }
  >()
  const finishedTools: LlmToolCall[] = []

  const finalizeTool = (tool: {
    callId: string
    name: string
    initialJson: string
    deltaJson: string
  }): void => {
    const raw = tool.deltaJson.trim().length > 0 ? tool.deltaJson : tool.initialJson
    const rawInputJson = raw.trim().length > 0 ? raw : '{}'
    finishedTools.push({
      callId: tool.callId,
      name: tool.name,
      input: parseToolInputJson(rawInputJson, tool.name),
      rawInputJson,
    })
  }

  for await (const frame of iterateSseLines(response.body, guard)) {
    if (frame.data === '[DONE]') {
      sawTerminal = true
      break
    }
    let parsedRaw: unknown
    try {
      parsedRaw = JSON.parse(frame.data)
    } catch {
      continue
    }
    if (!isPlainObject(parsedRaw)) continue
    const parsed = parsedRaw
    const eventType = typeof parsed.type === 'string' ? parsed.type : frame.event
    if (eventType === 'message_start') {
      const msg = isPlainObject(parsed.message) ? parsed.message : undefined
      const u = isPlainObject(msg?.usage) ? msg.usage : undefined
      if (u !== undefined) {
        if (typeof u.input_tokens === 'number') usage.inputTokens = u.input_tokens
        if (typeof u.cache_read_input_tokens === 'number') {
          usage.cacheReadTokens = u.cache_read_input_tokens
        }
        if (typeof u.cache_creation_input_tokens === 'number') {
          usage.cacheWriteTokens = u.cache_creation_input_tokens
        }
      }
    } else if (eventType === 'content_block_start') {
      const index = typeof parsed.index === 'number' ? parsed.index : -1
      const block = isPlainObject(parsed.content_block) ? parsed.content_block : undefined
      if (block?.type === 'tool_use' && index >= 0) {
        const callId = nonEmptyTrimmed(block.id) ?? `call_${index}`
        const name = nonEmptyTrimmed(block.name) ?? 'unknown'
        const initialJson =
          isPlainObject(block.input) && Object.keys(block.input).length > 0
            ? JSON.stringify(block.input)
            : ''
        activeTools.set(index, { callId, name, initialJson, deltaJson: '' })
      } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        text += block.text
        req.onTextDelta?.(block.text)
      } else if (
        block?.type === 'thinking' &&
        typeof block.thinking === 'string' &&
        block.thinking.length > 0
      ) {
        reasoning += block.thinking
        req.onReasoningDelta?.(block.thinking)
      }
    } else if (eventType === 'content_block_delta') {
      const index = typeof parsed.index === 'number' ? parsed.index : -1
      const delta = isPlainObject(parsed.delta) ? parsed.delta : undefined
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        text += delta.text
        req.onTextDelta?.(delta.text)
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        reasoning += delta.thinking
        req.onReasoningDelta?.(delta.thinking)
      } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const current = activeTools.get(index)
        if (current !== undefined) {
          current.deltaJson += delta.partial_json
        }
      }
    } else if (eventType === 'content_block_stop') {
      const index = typeof parsed.index === 'number' ? parsed.index : -1
      const tool = activeTools.get(index)
      if (tool !== undefined) {
        activeTools.delete(index)
        finalizeTool(tool)
      }
    } else if (eventType === 'message_delta') {
      const delta = isPlainObject(parsed.delta) ? parsed.delta : undefined
      if (typeof delta?.stop_reason === 'string' && delta.stop_reason.length > 0) {
        sawTerminal = true
        if (delta.stop_reason === 'tool_use') stopReason = 'tool_use'
        else if (delta.stop_reason === 'end_turn' || delta.stop_reason === 'stop_sequence') {
          stopReason = 'end_turn'
        } else if (delta.stop_reason === 'max_tokens') stopReason = 'max_tokens'
      }
      const u = isPlainObject(parsed.usage) ? parsed.usage : undefined
      if (u !== undefined) {
        if (typeof u.input_tokens === 'number') usage.inputTokens = u.input_tokens
        if (typeof u.output_tokens === 'number') usage.outputTokens = u.output_tokens
        if (typeof u.cache_read_input_tokens === 'number') {
          usage.cacheReadTokens = u.cache_read_input_tokens
        }
        if (typeof u.cache_creation_input_tokens === 'number') {
          usage.cacheWriteTokens = u.cache_creation_input_tokens
        }
      }
    } else if (eventType === 'message_stop') {
      sawTerminal = true
    } else if (eventType === 'error') {
      const errObj = isPlainObject(parsed.error) ? parsed.error : undefined
      const errMsg = typeof errObj?.message === 'string' ? errObj.message : frame.data
      throw new HostLlmError(redactHostLlmMessage(errMsg, secrets))
    }
  }

  if (activeTools.size > 0) {
    throw new HostLlmError('LLM 流提前中断：存在未闭合的工具调用块')
  }
  if (!sawTerminal) {
    throw new HostLlmError('LLM 流提前中断：未收到 Anthropic 终结信号（message_stop/stop_reason）')
  }
  if (stopReason === 'unknown') {
    stopReason = finishedTools.length > 0 ? 'tool_use' : 'end_turn'
  }
  return {
    text,
    ...(reasoning.trim().length > 0 ? { reasoning } : {}),
    toolCalls: finishedTools,
    stopReason,
    usage,
  }
  } finally {
    response.dispose()
  }
}

function buildOpenAiMessages(systemPrefix: string, messages: readonly LlmMessage[]): unknown[] {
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

async function streamOpenAiChat(
  route: ResolvedHostLlmRoute,
  req: LlmStreamRequest,
  fetchImpl: HostLlmFetch | undefined,
  guard: StreamAbortGuard,
  timeoutMs: number,
  secrets: readonly string[],
): Promise<LlmStreamResponse> {
  const payload: Record<string, unknown> = {
    model: route.model,
    max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
    stream_options: { include_usage: true },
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
        }
      : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
  }

  const response = await openHostLlmStreamResponse(
    route,
    {
      'content-type': 'application/json',
      authorization: `Bearer ${route.apiKey}`,
    },
    JSON.stringify(payload),
    req,
    fetchImpl,
    guard,
    timeoutMs,
  )

  try {
    if (!response.ok || response.body === null) {
      const errText = await guard.race(response.text()).catch(() => '')
      throw new HostLlmError(
        redactHostLlmMessage(`HTTP ${response.status}: ${errText.slice(0, 500)}`, secrets),
        response.status,
      )
    }

  let text = ''
  let reasoning = ''
  let stopReason: LlmStreamResponse['stopReason'] = 'unknown'
  let sawTerminal = false
  const usage: HostAgentUsage = { inputTokens: 0, outputTokens: 0 }
  const toolAcc = new Map<number, { callId: string; name: string; rawJson: string }>()

  for await (const frame of iterateSseLines(response.body, guard)) {
    if (frame.data === '[DONE]') {
      sawTerminal = true
      break
    }
    let parsedRaw: unknown
    try {
      parsedRaw = JSON.parse(frame.data)
    } catch {
      continue
    }
    if (!isPlainObject(parsedRaw)) continue
    const parsed = parsedRaw

    if (parsed.error !== undefined) {
      const errObj = isPlainObject(parsed.error) ? parsed.error : undefined
      const errMsg =
        typeof errObj?.message === 'string'
          ? errObj.message
          : typeof parsed.error === 'string'
            ? parsed.error
            : frame.data
      throw new HostLlmError(redactHostLlmMessage(errMsg, secrets))
    }

    const u = isPlainObject(parsed.usage) ? parsed.usage : undefined
    if (u !== undefined) {
      if (typeof u.prompt_tokens === 'number') usage.inputTokens = u.prompt_tokens
      if (typeof u.completion_tokens === 'number') usage.outputTokens = u.completion_tokens
      const details = isPlainObject(u.prompt_tokens_details) ? u.prompt_tokens_details : undefined
      const cached = [details?.cached_tokens, u.prompt_cache_hit_tokens, u.cached_tokens, u.cache_read_input_tokens]
        .find((v): v is number => typeof v === 'number')
      if (cached !== undefined) usage.cacheReadTokens = cached
    }
    const choices = Array.isArray(parsed.choices) ? parsed.choices : undefined
    const choice = choices !== undefined && isPlainObject(choices[0]) ? choices[0] : undefined
    if (choice === undefined) continue
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      sawTerminal = true
      if (choice.finish_reason === 'tool_calls') stopReason = 'tool_use'
      else if (choice.finish_reason === 'stop') stopReason = 'end_turn'
      else if (choice.finish_reason === 'length') stopReason = 'max_tokens'
    }

    const delta = isPlainObject(choice.delta) ? choice.delta : undefined
    const reasoningChunk =
      typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0
        ? delta.reasoning_content
        : typeof delta?.reasoning === 'string' && delta.reasoning.length > 0
          ? delta.reasoning
          : ''
    if (reasoningChunk.length > 0) {
      reasoning += reasoningChunk
      req.onReasoningDelta?.(reasoningChunk)
    }
    if (typeof delta?.content === 'string' && delta.content.length > 0) {
      text += delta.content
      req.onTextDelta?.(delta.content)
    }
    const deltaCalls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : undefined
    if (deltaCalls !== undefined) {
      for (const item of deltaCalls) {
        if (!isPlainObject(item)) continue
        const idValue = nonEmptyTrimmed(item.id)
        const index =
          typeof item.index === 'number' ? item.index : idValue !== null ? toolAcc.size : 0
        const current = toolAcc.get(index) ?? {
          callId: idValue ?? `call_${index}`,
          name: '',
          rawJson: '',
        }
        if (idValue !== null) current.callId = idValue
        const fn = isPlainObject(item.function) ? item.function : undefined
        if (typeof fn?.name === 'string') current.name += fn.name
        if (typeof fn?.arguments === 'string') current.rawJson += fn.arguments
        toolAcc.set(index, current)
      }
    }
  }

  if (!sawTerminal) {
    throw new HostLlmError('LLM 流提前中断：未收到 OpenAI 终结信号（finish_reason/[DONE]）')
  }

  const finishedTools: LlmToolCall[] = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, item]) => {
      const name = nonEmptyTrimmed(item.name)
      if (name === null) {
        throw new HostLlmError('LLM 流提前中断：工具调用缺少工具名称')
      }
      const rawInputJson = item.rawJson.trim().length > 0 ? item.rawJson : '{}'
      return {
        callId: nonEmptyTrimmed(item.callId) ?? `call_${index}`,
        name,
        input: parseToolInputJson(rawInputJson, name),
        rawInputJson,
      }
    })
  if (stopReason === 'unknown') {
    stopReason = finishedTools.length > 0 ? 'tool_use' : 'end_turn'
  }
  return {
    text,
    ...(reasoning.trim().length > 0 ? { reasoning } : {}),
    toolCalls: finishedTools,
    stopReason,
    usage,
  }
  } finally {
    response.dispose()
  }
}

/**
 * 极简内置流式 LLM 客户端（零重型 SDK 依赖）。
 * 按 `ResolvedHostLlmRoute.protocol` 路由至 `anthropic-messages` 或 `openai-chat`，
 * 并遵循统一 Provider 代理策略（`direct` / `auto` / `proxy` + HTTP CONNECT / SOCKS5）。
 */
export async function streamHostLlm(
  route: ResolvedHostLlmRoute,
  req: LlmStreamRequest,
  fetchImpl?: HostLlmFetch,
): Promise<LlmStreamResponse> {
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const guard = createStreamAbortGuard(req.signal, timeoutMs)
  const secrets = resolveHostLlmSecrets(route, req.proxyEnv)

  try {
    assertHttpEndpointUrl(route.endpointUrl)
    if (route.protocol === 'anthropic-messages') {
      return await streamAnthropic(route, req, fetchImpl, guard, timeoutMs, secrets)
    }
    return await streamOpenAiChat(route, req, fetchImpl, guard, timeoutMs, secrets)
  } catch (error) {
    const safeMsg = redactHostLlmMessage(describeErrorWithCause(error), secrets)
    if (req.signal?.aborted) {
      const abortErr = new Error(safeMsg)
      abortErr.name = 'AbortError'
      throw abortErr
    }
    logToolContractAnomaly(req.logger, {
      providerId: route.providerId,
      model: route.model,
      protocol: route.protocol,
      origin: req.origin ?? 'unknown',
      sentToolsCount: req.tools.length,
      returnedToolCallsCount: 0,
      cacheReadTokens: 0,
      stopReason: 'unknown',
      reason: 'llm_stream_error',
    })
    if (error instanceof HostLlmError) throw error
    throw new HostLlmError(safeMsg)
  } finally {
    guard.dispose()
  }
}
