import type {
  HostAgentScope,
  HostAgentStopKind,
  HostAgentToolCallInfo,
  HostAgentUsage,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { retryWithBackoff, type RetryAttemptInfo } from '../shared/retry.js'
import {
  computeContextBudgets,
  estimateTokens,
  estimateToolsTokens,
} from './contextPruner.js'
import { streamHostLlm, type HostLlmFetch } from './llmClient.js'
import {
  accumulateStepUsage,
  appendSoftLimitReminder,
  buildForcedSummaryPrompt,
  buildMaxTokensContinuationPrompt,
  enforceLoopStepBudget,
  HostLoopGuard,
  logLoopStopDiagnostics,
  normalizeCallId,
  normalizeToolName,
  resolveHostAgentMaxSteps,
  toolCallFingerprint,
  truncateToolOutput,
  type LoopBreakReason,
} from './loopGuards.js'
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
  LlmToolDefinition,
  LlmToolResultBlock,
} from './types.js'

const MAX_TOOL_INPUT_HOOK_CHARS = 16_000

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
  /** 后台事件链 L0 自动派发深度（≥1 时禁止继续自动派发）。 */
  autoChainDepth?: number
  /** 当前轮次携带的外部不可信/CI 失败污点来源（透传至工具执行层）。 */
  taintSources?: readonly string[]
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

function isToolAllowed(
  def: HostToolDefinition,
  origin: HostTurnOrigin,
  disallowMutationTools = false,
): boolean {
  if (disallowMutationTools && def.resultKind === 'mutation') return false
  if (origin === 'user') return true
  if (def.resultKind === 'mutation') return def.allowInEventTurn === 'l0_guarded'
  return def.allowInEventTurn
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
  const maxSteps = options.maxSteps ?? resolveHostAgentMaxSteps(options.origin)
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

  const buildResult = (aborted: boolean, stopKind: HostAgentStopKind): HostAgentLoopResult => {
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
      stopKind,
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

  const toolSchemaNames = toolSchemas.map(t => t.name)
  const loopGuard = new HostLoopGuard()
  let lastStepHadTools = false
  let lastStopReason: LlmStreamResponse['stopReason'] = 'unknown'
  let breakReason: LoopBreakReason | undefined
  let stopKind: HostAgentStopKind = 'normal'
  let maxTokensContinued = false

  /** 执行单步流式 LLM 请求（自动承接轮次级重试与中止快照）。 */
  const invokeLlmStep = async (
    stepTools: readonly LlmToolDefinition[],
    checkDegradation: boolean,
  ): Promise<{ aborted: true } | { aborted: false; response: LlmStreamResponse; stepReasoning: string }> => {
    steps += 1
    let stepText = ''
    let stepReasoning = ''
    const callOnce = async (): Promise<LlmStreamResponse> => {
      stepText = ''
      stepReasoning = ''
      const res = await callStream(options.route, {
        systemPrefix: options.systemPrefix,
        messages: workingMessages,
        tools: stepTools,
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
      if (checkDegradation) {
        const degradation = detectMissingControlToolsDegradation({
          sentToolsCount: stepTools.length,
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
            sentToolsCount: stepTools.length,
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
      }
      return res
    }
    try {
      const response =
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
      return { aborted: false, response, stepReasoning }
    } catch (error) {
      if (options.signal.aborted) {
        if (stepText.trim().length > 0) finalTextParts.push(stepText.trim())
        if (stepReasoning.trim().length > 0) reasoningParts.push(stepReasoning.trim())
        emitSnapshot()
        return { aborted: true }
      }
      throw error
    }
  }

  const recordStepOutput = (response: LlmStreamResponse, stepReasoning: string): void => {
    accumulateStepUsage(totalUsage, response.usage, options.route.protocol)
    lastStopReason = response.stopReason
    if (response.text.trim().length > 0) {
      finalTextParts.push(response.text.trim())
    }
    const effectiveReasoning = response.reasoning?.trim() ?? stepReasoning.trim()
    if (effectiveReasoning.length > 0) {
      reasoningParts.push(effectiveReasoning)
    }
    emitSnapshot()
  }

  const handleMaxTokensContinuation = async (response: LlmStreamResponse): Promise<boolean> => {
    options.logger?.warn('HostAgent 单步输出触发 max_tokens，尝试无工具续写', {
      hostId: options.hostId,
      providerId: options.route.providerId,
      model: options.route.model,
      step: steps,
      textLen: response.text.length,
      outputTokens: response.usage.outputTokens,
    })
    if (!maxTokensContinued) {
      maxTokensContinued = true
      const contUserMsg: LlmMessage = { role: 'user', content: buildMaxTokensContinuationPrompt() }
      workingMessages.push(contUserMsg)
      newMessages.push(contUserMsg)
      protectedTailIdx = enforceLoopStepBudget(workingMessages, fixedTokens, hardBudgetTokens, protectedTailIdx)
      const contInvoked = await invokeLlmStep([], false)
      if (contInvoked.aborted) return true
      recordStepOutput(contInvoked.response, contInvoked.stepReasoning)
      const contAssistant: LlmMessage = { role: 'assistant', text: contInvoked.response.text, toolCalls: [] }
      workingMessages.push(contAssistant)
      newMessages.push(contAssistant)
      if (contInvoked.response.stopReason === 'max_tokens' || contInvoked.response.text.trim().length === 0) {
        stopKind = 'max_tokens'
      }
    } else {
      stopKind = 'max_tokens'
    }
    return false
  }

  while (steps < maxSteps) {
    if (options.signal.aborted) {
      return buildResult(true, stopKind)
    }
    const invoked = await invokeLlmStep(toolSchemas, true)
    if (invoked.aborted) return buildResult(true, stopKind)
    const { response, stepReasoning } = invoked

    recordStepOutput(response, stepReasoning)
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
      lastStepHadTools = false
      if (options.signal.aborted) return buildResult(true, stopKind)
      if (response.stopReason === 'max_tokens') {
        if (await handleMaxTokensContinuation(response)) return buildResult(true, 'max_tokens')
        break
      }
      if (steps < maxSteps && (await appendSteerMessages())) continue
      break
    }

    lastStepHadTools = true
    const resultBlocks: LlmToolResultBlock[] = []
    const stepFingerprints = new Set<string>()
    let anyIntercepted = false
    let allErrored = true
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
        resultBlocks.push({ callId: call.callId, name: call.name, content: abortOutput, isError: true })
        continue
      }

      options.hooks?.onToolStart?.(call.callId, call.name, safeInputJson)
      stepFingerprints.add(toolCallFingerprint(call.name, call.input))
      const repeatCheck = loopGuard.checkAndRecord(call.name, call.input)
      const def = toolMap.get(call.name)
      let outputText: string
      let isError = false
      let autoHandled = false

      if (repeatCheck.intercepted) {
        anyIntercepted = true
        outputText = repeatCheck.message!
        isError = true
      } else if (def === undefined) {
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
            ...(options.autoChainDepth !== undefined ? { autoChainDepth: options.autoChainDepth } : {}),
            ...(options.taintSources !== undefined && options.taintSources.length > 0
              ? { taintSources: options.taintSources }
              : {}),
          })
          outputText = truncateToolOutput(execRes.text)
          isError = execRes.isError === true
          autoHandled = execRes.autoHandled === true
        } catch (error) {
          outputText = truncateToolOutput(
            `工具执行异常：${error instanceof Error ? error.message : String(error)}`,
          )
          isError = true
        }
      }

      if (!isError) allErrored = false
      options.hooks?.onToolEnd?.(call.callId, call.name, outputText, isError, autoHandled || undefined)
      recordedCalls.push({
        callId: call.callId,
        name: call.name,
        inputJson: safeInputJson,
        outputText: outputText.slice(0, MAX_TOOL_INPUT_HOOK_CHARS),
        ...(isError ? { isError: true } : {}),
        ...(autoHandled ? { autoHandled: true } : {}),
      })
      emitSnapshot()
      resultBlocks.push({
        callId: call.callId,
        name: call.name,
        content: outputText,
        ...(isError ? { isError: true } : {}),
      })
    }

    if (!abortedMidTools && !options.signal.aborted) {
      appendSoftLimitReminder(resultBlocks, steps, maxSteps)
    }

    const toolResultMsg: LlmMessage = {
      role: 'user_tool_results',
      results: resultBlocks,
    }
    workingMessages.push(toolResultMsg)
    newMessages.push(toolResultMsg)

    if (abortedMidTools || options.signal.aborted) {
      return buildResult(true, stopKind)
    }

    const detectedBreak = loopGuard.finishStep({ stepFingerprints, allErrored, anyIntercepted })
    if (detectedBreak !== null) {
      breakReason = detectedBreak
      stopKind = 'loop_broken'
      protectedTailIdx = enforceLoopStepBudget(workingMessages, fixedTokens, hardBudgetTokens, protectedTailIdx)
      break
    }

    if (steps < maxSteps) await appendSteerMessages()
    protectedTailIdx = enforceLoopStepBudget(
      workingMessages,
      fixedTokens,
      hardBudgetTokens,
      protectedTailIdx,
    )
  }

  // 退出主循环且末步执行了工具：
  // 1) 若非熔断（正常用满 maxSteps 工具执行步数），先允许 1 步正常消费末步 tool_result（仍带 toolSchemas、不注入强制总结提示）：
  //    - 模型直接返回纯文本 -> stopKind 保持 'normal'（根治 Off-by-one 假阳性）；
  //    - 模型仍试图调用工具 -> 不执行该批超额工具并丢弃未执行的 assistant(tool_use) 保持成对，再转入无工具强制收尾并标记 'max_steps'。
  // 2) 若为 loop_broken 或超额拦截，注入 buildForcedSummaryPrompt 并以 tools: [] 强制收尾。
  if (!options.signal.aborted && lastStepHadTools) {
    let needForcedSummary = stopKind === 'loop_broken'
    if (!needForcedSummary) {
      const graceInvoked = await invokeLlmStep(toolSchemas, true)
      if (graceInvoked.aborted) return buildResult(true, stopKind)
      const { response, stepReasoning } = graceInvoked
      if (response.toolCalls.length === 0) {
        recordStepOutput(response, stepReasoning)
        const graceAssistant: LlmMessage = {
          role: 'assistant',
          text: response.text,
          toolCalls: [],
        }
        workingMessages.push(graceAssistant)
        newMessages.push(graceAssistant)
        if (options.signal.aborted) return buildResult(true, stopKind)
        if (response.stopReason === 'max_tokens') {
          if (await handleMaxTokensContinuation(response)) return buildResult(true, 'max_tokens')
        }
      } else {
        accumulateStepUsage(totalUsage, response.usage, options.route.protocol)
        lastStopReason = response.stopReason
        stopKind = 'max_steps'
        needForcedSummary = true
      }
    }

    if (needForcedSummary) {
      const summaryReason = stopKind === 'loop_broken' ? 'loop_broken' : 'max_steps'
      const summaryPromptMsg: LlmMessage = {
        role: 'user',
        content: buildForcedSummaryPrompt(summaryReason),
      }
      workingMessages.push(summaryPromptMsg)
      newMessages.push(summaryPromptMsg)
      protectedTailIdx = enforceLoopStepBudget(workingMessages, fixedTokens, hardBudgetTokens, protectedTailIdx)
      const finalInvoked = await invokeLlmStep([], false)
      if (finalInvoked.aborted) return buildResult(true, stopKind)
      recordStepOutput(finalInvoked.response, finalInvoked.stepReasoning)
      const finalAssistant: LlmMessage = {
        role: 'assistant',
        text: finalInvoked.response.text,
        toolCalls: [],
      }
      workingMessages.push(finalAssistant)
      newMessages.push(finalAssistant)
    }
  }

  const tailText = finalTextParts.slice(segmentTextStart).join('\n\n').trim()
  if (stopKind === 'normal' && tailText.length === 0) {
    stopKind = 'empty_fallback'
  }
  logLoopStopDiagnostics(options.logger, {
    hostId: options.hostId,
    origin: options.origin,
    providerId: options.route.providerId,
    model: options.route.model,
    protocol: options.route.protocol,
    stopKind,
    steps,
    maxSteps,
    toolCallsCount: recordedCalls.length,
    lastStopReason,
    usage: totalUsage,
    ...(breakReason !== undefined ? { breakReason } : {}),
    hasTailText: tailText.length > 0,
  })

  return buildResult(false, stopKind)
}
