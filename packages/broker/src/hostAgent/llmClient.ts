import type { HostAgentUsage } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { describeError } from '../agentConfig/modelTest.js'
import { buildAnthropicPayload, buildOpenAiPayload } from './llmPayload.js'
import {
  openHostLlmStreamResponse,
  redactHostLlmMessage,
  resolveHostLlmSecrets,
} from './llmTransport.js'
import {
  DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  createStreamAbortGuard,
  isStreamTimeoutError,
  iterateSseLines,
  type IterateSseLinesHooks,
  type StreamAbortGuard,
  type StreamAbortSource,
} from './sseStream.js'
import {
  HostLlmError,
  logToolContractAnomaly,
  responseMetaToDiagnosticFields,
  type HostLlmErrorOptions,
} from './toolContractGuard.js'
import type {
  LlmResponseMeta,
  LlmStreamRequest,
  LlmStreamResponse,
  LlmToolCall,
} from './types.js'

/** 单次流式调用已持续超过此阈值仍超时（如长思考后中途静默）时不再自动重试，避免白耗多轮时间。 */
export const LONG_TIMEOUT_NO_RETRY_MS = 180_000

export {
  DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  HostLlmError,
  type HostLlmErrorOptions,
}

export type HostLlmFetch = typeof fetch

interface StreamTelemetry {
  startedAtMs: number
  firstFrameMs?: number
  lastFrameAtMs?: number
  lastChunkAtMs?: number
  receivedBytes: number
  receivedFrames: number
  textChars: number
  reasoningChars: number
  activeToolsCount: number
}

function createTelemetryHooks(telemetry: StreamTelemetry): IterateSseLinesHooks {
  return {
    onChunkBytes: byteLength => {
      telemetry.receivedBytes += byteLength
      telemetry.lastChunkAtMs = Date.now()
    },
    onFrame: () => {
      const now = Date.now()
      telemetry.receivedFrames += 1
      if (telemetry.firstFrameMs === undefined) {
        telemetry.firstFrameMs = Math.max(0, now - telemetry.startedAtMs)
      }
      telemetry.lastFrameAtMs = now
    },
  }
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
    throw new HostLlmError(`LLM 流提前中断或参数损坏：工具 "${toolName}" 的参数不是合法 JSON`, {
      code: 'upstream_eof',
      retryable: true,
    })
  }
  if (!isPlainObject(parsed)) throw new HostLlmError(`LLM 工具调用参数非法：工具 "${toolName}" 的参数必须为 JSON 对象`)
  return parsed
}

function hasResponseMeta(meta: LlmResponseMeta): boolean {
  return (
    meta.responseModel !== undefined ||
    meta.responseId !== undefined ||
    meta.clientRequestId !== undefined ||
    meta.diagnosticHeaders !== undefined
  )
}

function snapshotResponseMeta(meta: LlmResponseMeta): LlmResponseMeta | undefined {
  return hasResponseMeta(meta) ? { ...meta } : undefined
}

async function streamAnthropic(
  route: ResolvedHostLlmRoute,
  req: LlmStreamRequest,
  fetchImpl: HostLlmFetch | undefined,
  guard: StreamAbortGuard,
  connectTimeoutMs: number,
  secrets: readonly string[],
  metaSink: LlmResponseMeta,
  telemetry: StreamTelemetry,
): Promise<LlmStreamResponse> {
  const payload = buildAnthropicPayload(route, req)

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
    connectTimeoutMs,
    secrets,
  )
  if (response.diagnosticHeaders !== undefined) {
    metaSink.diagnosticHeaders = response.diagnosticHeaders
    req.onResponseMeta?.({ ...metaSink })
  }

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

  for await (const frame of iterateSseLines(response.body, guard, createTelemetryHooks(telemetry))) {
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
      const msgModel = nonEmptyTrimmed(msg?.model)
      const msgId = nonEmptyTrimmed(msg?.id)
      if (msgModel !== null) metaSink.responseModel = msgModel
      if (msgId !== null) metaSink.responseId = msgId
      if (msgModel !== null || msgId !== null) req.onResponseMeta?.({ ...metaSink })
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
        telemetry.activeToolsCount = activeTools.size
      } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        text += block.text
        telemetry.textChars = text.length
        req.onTextDelta?.(block.text)
      } else if (
        block?.type === 'thinking' &&
        typeof block.thinking === 'string' &&
        block.thinking.length > 0
      ) {
        reasoning += block.thinking
        telemetry.reasoningChars = reasoning.length
        req.onReasoningDelta?.(block.thinking)
      }
    } else if (eventType === 'content_block_delta') {
      const index = typeof parsed.index === 'number' ? parsed.index : -1
      const delta = isPlainObject(parsed.delta) ? parsed.delta : undefined
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        text += delta.text
        telemetry.textChars = text.length
        req.onTextDelta?.(delta.text)
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        reasoning += delta.thinking
        telemetry.reasoningChars = reasoning.length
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
        telemetry.activeToolsCount = activeTools.size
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
        if (typeof u.input_tokens === 'number' && u.input_tokens > 0) usage.inputTokens = u.input_tokens
        if (typeof u.output_tokens === 'number') usage.outputTokens = u.output_tokens
        if (typeof u.cache_read_input_tokens === 'number' && (u.cache_read_input_tokens > 0 || usage.cacheReadTokens === undefined)) {
          usage.cacheReadTokens = u.cache_read_input_tokens
        }
        if (typeof u.cache_creation_input_tokens === 'number' && (u.cache_creation_input_tokens > 0 || usage.cacheWriteTokens === undefined)) {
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

  if (guard.signal.aborted) {
    throw guard.abortReason()
  }
  if (activeTools.size > 0) {
    throw new HostLlmError('LLM 流提前中断：存在未闭合的工具调用块', {
      code: 'upstream_eof',
      retryable: true,
    })
  }
  if (!sawTerminal) {
    throw new HostLlmError('LLM 流提前中断：未收到 Anthropic 终结信号（message_stop/stop_reason）', {
      code: 'upstream_eof',
      retryable: true,
    })
  }
  if (stopReason === 'unknown') {
    stopReason = finishedTools.length > 0 ? 'tool_use' : 'end_turn'
  }
  const responseMeta = snapshotResponseMeta(metaSink)
  return {
    text,
    ...(reasoning.trim().length > 0 ? { reasoning } : {}),
    toolCalls: finishedTools,
    stopReason,
    usage,
    ...(responseMeta !== undefined ? { responseMeta } : {}),
  }
  } finally {
    response.dispose()
  }
}

async function streamOpenAiChat(
  route: ResolvedHostLlmRoute,
  req: LlmStreamRequest,
  fetchImpl: HostLlmFetch | undefined,
  guard: StreamAbortGuard,
  connectTimeoutMs: number,
  secrets: readonly string[],
  metaSink: LlmResponseMeta,
  telemetry: StreamTelemetry,
): Promise<LlmStreamResponse> {
  const payload = buildOpenAiPayload(route, req)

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
    connectTimeoutMs,
    secrets,
  )
  if (response.diagnosticHeaders !== undefined) {
    metaSink.diagnosticHeaders = response.diagnosticHeaders
    req.onResponseMeta?.({ ...metaSink })
  }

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

  for await (const frame of iterateSseLines(response.body, guard, createTelemetryHooks(telemetry))) {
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

    const chunkModel = nonEmptyTrimmed(parsed.model)
    const chunkId = nonEmptyTrimmed(parsed.id)
    let metaChanged = false
    if (chunkModel !== null && metaSink.responseModel !== chunkModel) {
      metaSink.responseModel = chunkModel
      metaChanged = true
    }
    if (chunkId !== null && metaSink.responseId !== chunkId) {
      metaSink.responseId = chunkId
      metaChanged = true
    }
    if (metaChanged) req.onResponseMeta?.({ ...metaSink })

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
      telemetry.reasoningChars = reasoning.length
      req.onReasoningDelta?.(reasoningChunk)
    }
    if (typeof delta?.content === 'string' && delta.content.length > 0) {
      text += delta.content
      telemetry.textChars = text.length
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
        telemetry.activeToolsCount = toolAcc.size
      }
    }
  }

  if (guard.signal.aborted) {
    throw guard.abortReason()
  }
  if (!sawTerminal) {
    throw new HostLlmError('LLM 流提前中断：未收到 OpenAI 终结信号（finish_reason/[DONE]）', {
      code: 'upstream_eof',
      retryable: true,
    })
  }

  const finishedTools: LlmToolCall[] = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, item]) => {
      const name = nonEmptyTrimmed(item.name)
      if (name === null) {
        throw new HostLlmError('LLM 流提前中断：工具调用缺少工具名称', {
          code: 'upstream_eof',
          retryable: true,
        })
      }
      const rawInputJson = item.rawJson.trim().length > 0 ? item.rawJson : '{}'
      return {
        callId: nonEmptyTrimmed(item.callId) ?? `call_${index}`,
        name,
        input: parseToolInputJson(rawInputJson, name),
        rawInputJson,
      }
    })
  telemetry.activeToolsCount = 0
  if (stopReason === 'unknown') {
    stopReason = finishedTools.length > 0 ? 'tool_use' : 'end_turn'
  }
  const responseMeta = snapshotResponseMeta(metaSink)
  return {
    text,
    ...(reasoning.trim().length > 0 ? { reasoning } : {}),
    toolCalls: finishedTools,
    stopReason,
    usage,
    ...(responseMeta !== undefined ? { responseMeta } : {}),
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
  const guard = createStreamAbortGuard(req.signal, {
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    ...(req.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: req.firstByteTimeoutMs } : {}),
    ...(req.idleTimeoutMs !== undefined ? { idleTimeoutMs: req.idleTimeoutMs } : {}),
    ...(req.totalTimeoutMs !== undefined ? { totalTimeoutMs: req.totalTimeoutMs } : {}),
  })
  const connectTimeoutMs = Math.min(guard.timeouts.firstByteTimeoutMs, guard.timeouts.totalTimeoutMs)
  const secrets = resolveHostLlmSecrets(route, req.proxyEnv)
  const trimmedReqId = req.clientRequestId?.trim()
  const metaSink: LlmResponseMeta =
    trimmedReqId !== undefined && trimmedReqId.length > 0 ? { clientRequestId: trimmedReqId } : {}
  if (metaSink.clientRequestId !== undefined) req.onResponseMeta?.({ ...metaSink })
  const telemetry: StreamTelemetry = {
    startedAtMs: Date.now(),
    receivedBytes: 0,
    receivedFrames: 0,
    textChars: 0,
    reasoningChars: 0,
    activeToolsCount: 0,
  }

  try {
    assertHttpEndpointUrl(route.endpointUrl)
    if (route.protocol === 'anthropic-messages') {
      return await streamAnthropic(
        route,
        req,
        fetchImpl,
        guard,
        connectTimeoutMs,
        secrets,
        metaSink,
        telemetry,
      )
    }
    return await streamOpenAiChat(
      route,
      req,
      fetchImpl,
      guard,
      connectTimeoutMs,
      secrets,
      metaSink,
      telemetry,
    )
  } catch (error) {
    const safeMsg = redactHostLlmMessage(describeErrorWithCause(error), secrets)
    if (req.signal?.aborted) {
      const abortErr = new Error(safeMsg)
      abortErr.name = 'AbortError'
      throw abortErr
    }
    const nowMs = Date.now()
    const elapsedMs = Math.max(0, nowMs - telemetry.startedAtMs)
    const lastActivityAtMs = telemetry.lastFrameAtMs ?? telemetry.lastChunkAtMs
    const lastFrameAgeMs =
      lastActivityAtMs !== undefined ? Math.max(0, nowMs - lastActivityAtMs) : undefined
    const timeoutKind =
      guard.getTimeoutKind() ?? (isStreamTimeoutError(error) ? error.timeoutKind : undefined)
    const abortSource: StreamAbortSource =
      timeoutKind !== undefined
        ? timeoutKind
        : guard.getAbortSource() === 'user_abort'
          ? 'user_abort'
          : error instanceof HostLlmError && error.code === 'upstream_eof'
            ? 'upstream_eof'
            : 'transport_error'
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
      ...responseMetaToDiagnosticFields(metaSink),
      ...(req.omitToolCacheControl === true ? { omittedToolCacheControl: true } : {}),
      elapsedMs,
      ...(telemetry.firstFrameMs !== undefined ? { firstFrameMs: telemetry.firstFrameMs } : {}),
      ...(lastFrameAgeMs !== undefined ? { lastFrameAgeMs } : {}),
      receivedBytes: telemetry.receivedBytes,
      receivedFrames: telemetry.receivedFrames,
      textChars: telemetry.textChars,
      reasoningChars: telemetry.reasoningChars,
      activeToolsCount: telemetry.activeToolsCount,
      guardTimedOut: guard.isTimedOut(),
      abortSource,
      errorMessage: safeMsg.slice(0, 500),
    })
    if (error instanceof HostLlmError) throw error
    if (timeoutKind !== undefined) {
      const isLongTimeout = elapsedMs >= LONG_TIMEOUT_NO_RETRY_MS
      const retryable = timeoutKind !== 'total_timeout' && !isLongTimeout
      const finalMsg =
        timeoutKind === 'total_timeout'
          ? `${safeMsg}（单步推理耗时过长，已停止自动重试；建议精简任务范围或切换模型）`
          : !retryable
            ? `${safeMsg}（本步已耗时 ${Math.max(1, Math.round(elapsedMs / 1000))}s，已停止自动重试）`
            : safeMsg
      throw new HostLlmError(finalMsg, { code: timeoutKind, retryable })
    }
    throw new HostLlmError(safeMsg)
  } finally {
    guard.dispose()
  }
}
