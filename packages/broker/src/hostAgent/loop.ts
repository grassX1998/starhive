import type {
  HostAgentScope,
  HostAgentToolCallInfo,
  HostAgentUsage,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { retryWithBackoff, type RetryAttemptInfo } from '../shared/retry.js'
import {
  computeContextBudgets,
  estimateLlmMessageTokens,
  estimateTokens,
  estimateToolsTokens,
} from './contextPruner.js'
import { streamHostLlm, type HostLlmFetch } from './llmClient.js'
import {
  detectMissingControlToolsDegradation,
  HostLlmError,
  logSuspiciousZeroToolEventTurn,
  logToolContractAnomaly,
} from './toolContractGuard.js'
import type {
  HostAgentLoopHooks,
  HostAgentLoopResult,
  HostSteerDrainResult,
  HostSteerSegment,
  HostToolDefinition,
  HostTurnOrigin,
  LlmMessage,
  LlmStreamRequest,
  LlmStreamResponse,
  LlmToolResultBlock,
} from './types.js'

const DEFAULT_MAX_STEPS = 12
const MAX_TOOL_OUTPUT_CHARS = 12_000
const MAX_TOOL_INPUT_HOOK_CHARS = 16_000
const MAX_TOOL_CALL_ID_CHARS = 128
const MAX_TOOL_NAME_CHARS = 64

export interface HostLoopRetryInfo extends RetryAttemptInfo {
  /** 失败尝试已通过 onTextDelta 推送、需由展示层丢弃的字符数。 */
  discardChars: number
}

/** 轮次级有界自动重试：仅包裹单步 LLM 调用（工具执行不重放），整轮共享 `delaysMs.length` 次预算。 */
export interface HostLoopRetryOptions {
  delaysMs: readonly number[]
  isRetryable: (error: unknown) => boolean
  /** 取消后续自动重试（如用户切换模型），被触发后失败直接上抛。 */
  cancelSignal?: AbortSignal
  onRetry?: (info: HostLoopRetryInfo) => void
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface RunHostAgentLoopOptions {
  hostId: string
  scope: HostAgentScope
  origin: HostTurnOrigin
  route: ResolvedHostLlmRoute
  systemPrefix: string
  initialMessages: readonly LlmMessage[]
  tools: readonly HostToolDefinition[]
  signal: AbortSignal
  /** 恢复续跑时若中断前已执行过写操作，强制物理禁止再次调用 mutation 工具。 */
  disallowMutationTools?: boolean
  maxSteps?: number
  maxTokens?: number
  timeoutMs?: number
  currentSeq?: number
  triggerChainId?: string
  triggerDepth?: number
  /** 单轮多步循环的硬水位预算保护（默认按 route.contextWindow 动态计算）。 */
  hardBudgetTokens?: number
  proxyEnv?: Readonly<Record<string, string | undefined>>
  hooks?: HostAgentLoopHooks
  /** 可选：取出待注入的用户插话文本（仅 origin==='user' 的 turn 提供）。 */
  drainSteerMessages?: (
    segment: HostSteerSegment,
  ) => HostSteerDrainResult | Promise<HostSteerDrainResult>
  fetchImpl?: HostLlmFetch
  /** 可选注入，供单测直接 mock 流式响应。 */
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  retry?: HostLoopRetryOptions
  logger?: Logger
}

function truncateToolOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text
  const kept = text.slice(0, MAX_TOOL_OUTPUT_CHARS - 80)
  return `${kept}\n…[已截断，总长度 ${text.length} 字符]`
}

function normalizeCallId(
  raw: string,
  step: number,
  fallbackIdx: number,
  usedCallIds: Set<string>,
): string {
  const trimmed = raw.trim()
  let candidate =
    trimmed.length === 0 ? `call_s${step}_${fallbackIdx}` : trimmed.slice(0, MAX_TOOL_CALL_ID_CHARS)
  if (usedCallIds.has(candidate)) {
    const suffix = `_s${step}_${fallbackIdx}`
    candidate = `${candidate.slice(0, MAX_TOOL_CALL_ID_CHARS - suffix.length)}${suffix}`
  }
  usedCallIds.add(candidate)
  return candidate
}

function normalizeToolName(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return 'unknown'
  return trimmed.slice(0, MAX_TOOL_NAME_CHARS)
}

function accumulateUsage(total: HostAgentUsage, delta: HostAgentUsage): void {
  total.inputTokens += delta.inputTokens
  total.outputTokens += delta.outputTokens
  if (delta.cacheReadTokens !== undefined) {
    total.cacheReadTokens = (total.cacheReadTokens ?? 0) + delta.cacheReadTokens
  }
  if (delta.cacheWriteTokens !== undefined) {
    total.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + delta.cacheWriteTokens
  }
}

function isToolAllowed(
  def: HostToolDefinition,
  origin: HostTurnOrigin,
  disallowMutationTools = false,
): boolean {
  if (disallowMutationTools && def.resultKind === 'mutation') return false
  if (origin === 'user') return true
  return def.resultKind !== 'mutation' && def.allowInEventTurn
}

function totalWorkingTokens(fixedTokens: number, messages: readonly LlmMessage[]): number {
  let total = fixedTokens
  for (const msg of messages) {
    total += estimateLlmMessageTokens(msg)
  }
  return total
}

/**
 * 多步循环单轮预算保护：
 * 在追加工具结果或插话后若总 Token 超过 hardBudgetTokens：
 * 1) 优先压缩同轮更早步骤的大体积 tool_result（不破坏 tool_use/tool_result 成对关系）；
 * 2) 仍超限时裁剪队首更早的历史消息对（保留本轮用户输入与本轮步骤）；
 * 3) 极端情况下裁剪最新一步超大 tool_result，防止单轮多步撑爆上下文窗口。
 */
function enforceLoopStepBudget(
  workingMessages: LlmMessage[],
  fixedTokens: number,
  hardBudgetTokens: number,
  protectedTailIdx: number,
): number {
  let tailIdx = protectedTailIdx
  if (totalWorkingTokens(fixedTokens, workingMessages) <= hardBudgetTokens) {
    return tailIdx
  }

  const lastIdx = workingMessages.length - 1
  for (let i = tailIdx + 1; i < lastIdx; i += 1) {
    const msg = workingMessages[i]!
    if (msg.role !== 'user_tool_results') continue
    let changed = false
    const compacted = msg.results.map(block => {
      if (block.content.length <= 320) return block
      changed = true
      return {
        ...block,
        content: `${block.content.slice(0, 200)}\n…[同轮早期工具输出已为单轮预算压缩，原长 ${block.content.length} 字符]`,
      }
    })
    if (changed) {
      workingMessages[i] = { role: 'user_tool_results', results: compacted }
      if (totalWorkingTokens(fixedTokens, workingMessages) <= hardBudgetTokens) {
        return tailIdx
      }
    }
  }

  while (tailIdx > 0 && totalWorkingTokens(fixedTokens, workingMessages) > hardBudgetTokens) {
    workingMessages.shift()
    tailIdx -= 1
    while (tailIdx > 0 && workingMessages[0]?.role !== 'user') {
      workingMessages.shift()
      tailIdx -= 1
    }
  }

  if (totalWorkingTokens(fixedTokens, workingMessages) <= hardBudgetTokens) {
    return tailIdx
  }

  const latest = workingMessages[workingMessages.length - 1]
  if (latest?.role === 'user_tool_results' && latest.results.length > 0) {
    const otherTokens = totalWorkingTokens(fixedTokens, workingMessages.slice(0, -1))
    const availForLatest = Math.max(256, hardBudgetTokens - otherTokens)
    const perBlockChars = Math.max(
      120,
      Math.floor(((availForLatest / latest.results.length) - 24) / 0.75),
    )
    workingMessages[workingMessages.length - 1] = {
      role: 'user_tool_results',
      results: latest.results.map(block =>
        block.content.length <= perBlockChars
          ? block
          : {
              ...block,
              content: `${block.content.slice(0, Math.max(80, perBlockChars - 48))}\n…[工具输出因单轮预算上限已截断]`,
            },
      ),
    }
  }
  return tailIdx
}

/**
 * Broker 内置极简 Host Agent Loop：
 * - 严格按 origin ('user' | 'event') 与 resultKind 强制执行双保险权限门禁；
 * - 多步流式推理 + 工具执行，保证任意中断路径下 `tool_use` 与 `tool_result` 100% 成对；
 * - 零文件/Shell 能力，仅操作注册进来的 Starhive 控制面工具。
 */
export async function runHostAgentLoop(
  options: RunHostAgentLoopOptions,
): Promise<HostAgentLoopResult> {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS
  const disallowMutation = options.disallowMutationTools === true
  const toolMap = new Map<string, HostToolDefinition>()
  for (const tool of options.tools) {
    toolMap.set(tool.name, tool)
  }

  // 保持 user/event 轮次暴露给 LLM 的工具列表字节一致，避免跨轮切换击穿 Prompt Cache；
  // 后台事件轮次的写操作仍由下方执行层 isToolAllowed 门禁强制物理拦截。
  const toolSchemas = options.tools
    .filter(tool => !disallowMutation || tool.resultKind !== 'mutation')
    .map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }))

  const workingMessages: LlmMessage[] = [...options.initialMessages]
  const newMessages: LlmMessage[] = []
  const recordedCalls: HostAgentToolCallInfo[] = []
  const usedCallIds = new Set<string>()
  const totalUsage: HostAgentUsage = { inputTokens: 0, outputTokens: 0 }
  const finalTextParts: string[] = []
  const reasoningParts: string[] = []
  const hardBudgetTokens =
    options.hardBudgetTokens ?? computeContextBudgets(options.route.contextWindow).hardBudgetTokens
  const fixedTokens = estimateTokens(options.systemPrefix) + estimateToolsTokens(toolSchemas)
  let protectedTailIdx = Math.max(0, options.initialMessages.length - 1)
  let steps = 0
  /** 当前输出段的起点：插话注入时推进，用于落分段 assistant 条目。 */
  let segmentTextStart = 0
  let segmentReasoningStart = 0
  let segmentCallStart = 0
  let retriesUsed = 0
  let hasExecutedMutation = false
  const retry = options.retry
  const retryDelays = retry?.delaysMs ?? []
  const retrySignal =
    retry?.cancelSignal !== undefined
      ? AbortSignal.any([options.signal, retry.cancelSignal])
      : options.signal

  const emitSnapshot = (extraStepText = ''): void => {
    const parts =
      extraStepText.trim().length > 0 ? [...finalTextParts, extraStepText.trim()] : finalTextParts
    options.hooks?.onSnapshot?.({
      stepsCompleted: steps,
      partialText: parts.join('\n\n').trim(),
      toolCalls: [...recordedCalls],
      hasExecutedMutation,
    })
  }

  const buildResult = (aborted: boolean): HostAgentLoopResult => {
    const reasoning = reasoningParts.join('\n\n').trim()
    const tailReasoning = reasoningParts.slice(segmentReasoningStart).join('\n\n').trim()
    return {
      text: finalTextParts.join('\n\n').trim(),
      ...(reasoning.length > 0 ? { reasoning } : {}),
      tailText: finalTextParts.slice(segmentTextStart).join('\n\n').trim(),
      ...(tailReasoning.length > 0 ? { tailReasoning } : {}),
      tailToolCalls: recordedCalls.slice(segmentCallStart),
      toolCalls: recordedCalls,
      usage: totalUsage,
      steps,
      aborted,
      hasExecutedMutation,
      newMessages,
    }
  }

  /** 把待注入插话追加为 user 消息；返回是否实际追加了内容。 */
  const appendSteerMessages = async (): Promise<boolean> => {
    if (disallowMutation) return false
    const drain = options.drainSteerMessages
    if (drain === undefined) return false
    const segReasoning = reasoningParts.slice(segmentReasoningStart).join('\n\n').trim()
    const segment: HostSteerSegment = {
      text: finalTextParts.slice(segmentTextStart).join('\n\n').trim(),
      ...(segReasoning.length > 0 ? { reasoning: segReasoning } : {}),
      toolCalls: recordedCalls.slice(segmentCallStart),
    }
    const drained = await drain(segment)
    if (drained.segmented) {
      // 插话之后另起新段，轮次结束时最后一条只包含尾段。
      segmentTextStart = finalTextParts.length
      segmentReasoningStart = reasoningParts.length
      segmentCallStart = recordedCalls.length
    }
    if (drained.texts.length === 0) return false
    for (let i = 0; i < drained.texts.length; i += 1) {
      const text = drained.texts[i]!
      const images = drained.imagesByIndex?.get(i)
      const userMsg: LlmMessage = {
        role: 'user',
        content: text,
        ...(images !== undefined && images.length > 0 ? { images } : {}),
      }
      workingMessages.push(userMsg)
      newMessages.push(userMsg)
    }
    return true
  }

  const callStream =
    options.streamImpl ??
    ((route: ResolvedHostLlmRoute, req: LlmStreamRequest) =>
      streamHostLlm(
        route,
        options.proxyEnv !== undefined ? { ...req, proxyEnv: options.proxyEnv } : req,
        options.fetchImpl,
      ))

  while (steps < maxSteps) {
    if (options.signal.aborted) {
      return buildResult(true)
    }
    steps += 1
    let stepText = ''
    let stepReasoning = ''
    let response: LlmStreamResponse
    const toolSchemaNames = toolSchemas.map(t => t.name)
    const callOnce = async (): Promise<LlmStreamResponse> => {
      stepText = ''
      stepReasoning = ''
      const res = await callStream(options.route, {
        systemPrefix: options.systemPrefix,
        messages: workingMessages,
        tools: toolSchemas,
        signal: options.signal,
        origin: options.origin,
        ...(options.logger !== undefined ? { logger: options.logger } : {}),
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        onTextDelta: delta => {
          stepText += delta
          options.hooks?.onTextDelta?.(delta)
        },
        onReasoningDelta: delta => {
          stepReasoning += delta
          options.hooks?.onReasoningDelta?.(delta)
        },
      })
      const degradation = detectMissingControlToolsDegradation({
        sentToolsCount: toolSchemas.length,
        step: steps,
        returnedToolCallsCount: res.toolCalls.length,
        text: res.text,
        ...(res.reasoning !== undefined ? { reasoning: res.reasoning } : {}),
        origin: options.origin,
        sentToolNames: toolSchemaNames,
      })
      if (degradation !== null) {
        logToolContractAnomaly(options.logger, {
          providerId: options.route.providerId,
          model: options.route.model,
          protocol: options.route.protocol,
          origin: options.origin,
          sentToolsCount: toolSchemas.length,
          returnedToolCallsCount: res.toolCalls.length,
          cacheReadTokens: res.usage.cacheReadTokens ?? 0,
          stopReason: res.stopReason,
          step: steps,
          reason: 'upstream_missing_tools',
          matchedPattern: degradation.pattern,
        })
        throw new HostLlmError(
          `上游网关疑似静默丢弃控制面工具声明（upstream_missing_tools，pattern=${degradation.pattern}，provider=${options.route.providerId}，model=${options.route.model}）`,
          { retryable: true, code: 'upstream_missing_tools' },
        )
      }
      return res
    }
    try {
      response =
        retry === undefined
          ? await callOnce()
          : await retryWithBackoff(callOnce, {
              delaysMs: retryDelays.slice(retriesUsed),
              isRetryable: retry.isRetryable,
              signal: retrySignal,
              onRetry: info => {
                retriesUsed += 1
                const discardChars = stepText.length
                stepText = ''
                stepReasoning = ''
                retry.onRetry?.({
                  ...info,
                  attempt: retriesUsed,
                  maxRetries: retryDelays.length,
                  discardChars,
                })
              },
              ...(retry.sleep !== undefined ? { sleep: retry.sleep } : {}),
            })
    } catch (error) {
      if (options.signal.aborted) {
        if (stepText.trim().length > 0) finalTextParts.push(stepText.trim())
        if (stepReasoning.trim().length > 0) reasoningParts.push(stepReasoning.trim())
        emitSnapshot()
        return buildResult(true)
      }
      throw error
    }

    accumulateUsage(totalUsage, response.usage)
    logSuspiciousZeroToolEventTurn(options.logger, {
      providerId: options.route.providerId,
      model: options.route.model,
      protocol: options.route.protocol,
      origin: options.origin,
      sentToolsCount: toolSchemas.length,
      returnedToolCallsCount: response.toolCalls.length,
      cacheReadTokens: response.usage.cacheReadTokens ?? 0,
      stopReason: response.stopReason,
      step: steps,
    })
    if (response.text.trim().length > 0) {
      finalTextParts.push(response.text.trim())
    }
    const effectiveReasoning = response.reasoning?.trim() ?? stepReasoning.trim()
    if (effectiveReasoning.length > 0) {
      reasoningParts.push(effectiveReasoning)
    }
    emitSnapshot()

    const normalizedCalls = response.toolCalls.map((call, idx) => ({
      ...call,
      callId: normalizeCallId(call.callId, steps, idx, usedCallIds),
      name: normalizeToolName(call.name),
    }))

    const assistantMsg: LlmMessage = {
      role: 'assistant',
      text: response.text,
      toolCalls: normalizedCalls,
    }
    workingMessages.push(assistantMsg)
    newMessages.push(assistantMsg)

    if (normalizedCalls.length === 0) {
      if (options.signal.aborted) return buildResult(true)
      if (steps < maxSteps && (await appendSteerMessages())) continue
      break
    }

    const resultBlocks: LlmToolResultBlock[] = []
    let abortedMidTools = false
    for (const call of normalizedCalls) {
      const safeInputJson = call.rawInputJson.slice(0, MAX_TOOL_INPUT_HOOK_CHARS)
      if (options.signal.aborted) {
        abortedMidTools = true
        const abortOutput = '已中止：本次执行被取消'
        recordedCalls.push({
          callId: call.callId,
          name: call.name,
          inputJson: safeInputJson,
          outputText: abortOutput,
          isError: true,
        })
        resultBlocks.push({
          callId: call.callId,
          name: call.name,
          content: abortOutput,
          isError: true,
        })
        continue
      }

      options.hooks?.onToolStart?.(call.callId, call.name, safeInputJson)
      const def = toolMap.get(call.name)
      let outputText: string
      let isError = false

      if (def === undefined) {
        outputText = `拒绝执行：未知控制面工具 "${call.name}"`
        isError = true
      } else if (!isToolAllowed(def, options.origin, disallowMutation)) {
        outputText = disallowMutation
          ? `权限拒绝：本轮重启恢复已禁止重复执行写操作工具 "${call.name}"，请基于已完成结果汇总收尾`
          : `权限拒绝：后台事件 Turn 不允许调用 "${call.name}"，请先向用户汇报并等待用户显式确认`
        isError = true
      } else {
        if (def.resultKind === 'mutation') {
          hasExecutedMutation = true
          emitSnapshot()
        }
        try {
          const execRes = await def.execute(call.input, {
            hostId: options.hostId,
            scope: options.scope,
            origin: options.origin,
            signal: options.signal,
            ...(options.currentSeq !== undefined ? { currentSeq: options.currentSeq } : {}),
            ...(options.triggerChainId !== undefined ? { triggerChainId: options.triggerChainId } : {}),
            ...(options.triggerDepth !== undefined ? { triggerDepth: options.triggerDepth } : {}),
          })
          outputText = truncateToolOutput(execRes.text)
          isError = execRes.isError === true
        } catch (error) {
          outputText = truncateToolOutput(
            `工具执行异常：${error instanceof Error ? error.message : String(error)}`,
          )
          isError = true
        }
      }

      options.hooks?.onToolEnd?.(call.callId, call.name, outputText, isError)
      recordedCalls.push({
        callId: call.callId,
        name: call.name,
        inputJson: safeInputJson,
        outputText: outputText.slice(0, MAX_TOOL_INPUT_HOOK_CHARS),
        ...(isError ? { isError: true } : {}),
      })
      emitSnapshot()
      resultBlocks.push({
        callId: call.callId,
        name: call.name,
        content: outputText,
        ...(isError ? { isError: true } : {}),
      })
    }

    const toolResultMsg: LlmMessage = {
      role: 'user_tool_results',
      results: resultBlocks,
    }
    workingMessages.push(toolResultMsg)
    newMessages.push(toolResultMsg)

    if (abortedMidTools || options.signal.aborted) {
      return buildResult(true)
    }
    if (steps < maxSteps) await appendSteerMessages()
    protectedTailIdx = enforceLoopStepBudget(
      workingMessages,
      fixedTokens,
      hardBudgetTokens,
      protectedTailIdx,
    )
  }

  return buildResult(false)
}
