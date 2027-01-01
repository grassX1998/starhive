import type {
  HostAgentScope,
  HostAgentStopKind,
  HostAgentToolCallInfo,
  HostAgentUsage,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { retryWithBackoff, type RetryAttemptInfo } from '../shared/retry.js'
import { applyTokenCalibration } from './contextBudget.js'
import {
  computeContextBudgets,
  estimateLlmMessageTokens,
  estimateTokens,
  estimateToolsTokens,
} from './contextPruner.js'
import { streamHostLlm, type HostLlmFetch } from './llmClient.js'
import { deriveOpenAiPromptCacheKey } from './llmPayload.js'
import {
  accumulateStepUsage,
  appendRemindersToLastResult,
  appendSoftLimitReminder,
  buildForcedSummaryPrompt,
  buildMaxTokensContinuationPrompt,
  enforceLoopStepBudget,
  evaluateTurnBudget,
  HostLoopGuard,
  logLoopStopDiagnostics,
  normalizeCallId,
  normalizeToolName,
  resolveHostAgentTurnBudget,
  type HostAgentTurnBudget,
  type LoopBreakReason,
} from './loopGuards.js'
import { executeToolBatch } from './loopToolExec.js'
import { ActiveWindowToolIndex } from './toolResultIngestion.js'
import {
  createClientRequestId,
  isMissingToolsError,
  logSuspiciousZeroToolColdCacheTurn,
  responseMetaToDiagnosticFields,
  streamWithToolContractGuard,
} from './toolContractGuard.js'
import { isTimeoutHostLlmError, MAX_HOST_TURN_TIMEOUT_RETRIES } from './turnRetry.js'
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
} from './types.js'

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
  /** 可选多维预算覆盖（步数 / 整轮耗时 / 累计有效与输出 Token），供调用方或测试注入。 */
  budget?: Partial<HostAgentTurnBudget>
  /** 可选单调时钟（毫秒），供单测确定性验证耗时预算。 */
  nowMs?: () => number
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
  /** 实测 Token 估算校准系数（与跨轮 contextPruner 口径对齐，防止轮内低估泄漏超硬水位）。 */
  tokenCalibrationFactor?: number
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

/**
 * Broker 内置极简 Host Agent Loop：
 * - 严格按 origin ('user' | 'event') 与 resultKind 强制执行双保险权限门禁；
 * - 多步流式推理 + 工具执行（纯只读批次并发上限 4 保序，含写操作回退串行）；
 * - 四道风控防线协同（步数安全网 / 整轮墙钟耗时 / 累计有效与输出 Token / 重复与停滞熔断），
 *   保证任意中断路径下 `tool_use` 与 `tool_result` 100% 成对。
 */
export async function runHostAgentLoop(
  options: RunHostAgentLoopOptions,
): Promise<HostAgentLoopResult> {
  const nowMs = options.nowMs ?? Date.now
  const turnStartMs = nowMs()
  const baseBudget = resolveHostAgentTurnBudget(options.origin)
  const turnBudget: HostAgentTurnBudget = {
    ...baseBudget,
    ...(options.budget ?? {}),
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
  }
  const maxSteps = turnBudget.maxSteps
  const disallowMutation = options.disallowMutationTools === true
  const toolMap = new Map<string, HostToolDefinition>()
  for (const tool of options.tools) {
    toolMap.set(tool.name, tool)
  }

  // 保持 user/event 轮次暴露给 LLM 的工具列表字节一致，避免跨轮切换击穿 Prompt Cache；
  // 后台事件轮次的写操作仍由执行层 isToolAllowed 门禁强制物理拦截。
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
  const ingestionIndex = new ActiveWindowToolIndex(options.initialMessages)
  let prunedToolResults = 0
  const hardBudgetTokens =
    options.hardBudgetTokens ?? computeContextBudgets(options.route.contextWindow).hardBudgetTokens
  const calFactor = options.tokenCalibrationFactor
  const fixedTokens =
    applyTokenCalibration(estimateTokens(options.systemPrefix), calFactor) +
    applyTokenCalibration(estimateToolsTokens(toolSchemas), calFactor)
  let protectedTailIdx = Math.max(0, options.initialMessages.length - 1)
  let steps = 0
  /** 当前输出段的起点：插话注入时推进，用于落分段 assistant 条目。 */
  let segmentTextStart = 0
  let segmentReasoningStart = 0
  let segmentCallStart = 0
  let retriesUsed = 0
  let timeoutRetriesUsed = 0
  let hasExecutedMutation = false
  let durationSoftReminded = false
  let tokenSoftReminded = false
  let calibrationSample: { rawEstimatedTokens: number; actualInputTokens: number } | undefined
  let step1CacheReadTokens: number | undefined
  const promptCacheKey = deriveOpenAiPromptCacheKey(options.hostId)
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

  const buildResult = (
    aborted: boolean,
    stopKind: HostAgentStopKind,
    stopDetail?: string,
  ): HostAgentLoopResult => {
    totalUsage.durationMs = Math.max(0, Math.round(nowMs() - turnStartMs))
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
      ...(stopDetail !== undefined && stopDetail.trim().length > 0 ? { stopDetail } : {}),
      hasExecutedMutation,
      ...(prunedToolResults > 0 ? { prunedToolResults } : {}),
      ...(calibrationSample !== undefined ? { calibrationSample } : {}),
      ...(step1CacheReadTokens !== undefined ? { step1CacheReadTokens } : {}),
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
      segmentTextStart = finalTextParts.length
      segmentReasoningStart = reasoningParts.length
      segmentCallStart = recordedCalls.length
    }
    if (drained.texts.length === 0) return false
    for (let i = 0; i < drained.texts.length; i += 1) {
      const text = drained.texts[i]!
      const images = drained.imagesByIndex?.get(i)
      const documents = drained.documentsByIndex?.get(i)
      const wireAttachmentRefs = drained.attachmentRefsByIndex?.get(i)
      const userMsg: LlmMessage = {
        role: 'user',
        content: text,
        ...(images !== undefined && images.length > 0 ? { images } : {}),
        ...(documents !== undefined && documents.length > 0 ? { documents } : {}),
        ...(wireAttachmentRefs !== undefined && wireAttachmentRefs.length > 0
          ? { wireAttachmentRefs }
          : {}),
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
  const loopGuard = new HostLoopGuard(options.origin)
  let hadPriorWarmCache = false
  let lastStepHadTools = false
  let lastStopReason: LlmStreamResponse['stopReason'] = 'unknown'
  let breakReason: LoopBreakReason | undefined
  let stopKind: HostAgentStopKind = 'normal'
  let stopDetail: string | undefined
  let pendingStallBreakDetail: string | undefined
  let budgetExceeded = false
  let pendingBudgetDetail: string | undefined
  let maxTokensContinued = false

  /** 执行单步流式 LLM 请求（自动承接轮次级重试与中止快照）。 */
  const invokeLlmStep = async (
    stepTools: readonly LlmToolDefinition[],
    checkDegradation: boolean,
    toolChoiceNone = false,
  ): Promise<{ aborted: true } | { aborted: false; response: LlmStreamResponse; stepReasoning: string; rawEstimatedTokens: number }> => {
    steps += 1
    const rawEstimatedTokens = estimateTokens(options.systemPrefix) + estimateToolsTokens(stepTools) + workingMessages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0)
    let stepText = ''; let stepReasoning = ''; let forceFreshNext = false; let omitToolCacheNext = false; let stepRetryAttempt = 0
    const callOnce = async (): Promise<LlmStreamResponse> => {
      stepText = ''; stepReasoning = ''
      const clientRequestId = createClientRequestId()
      return await streamWithToolContractGuard({
        route: options.route, callStream, parentSignal: options.signal, origin: options.origin, step: steps, checkDegradation, sentToolNames: toolSchemaNames, hadPriorWarmCache,
        ...(stepRetryAttempt > 0 ? { retryAttempt: stepRetryAttempt } : {}), ...(options.logger !== undefined ? { logger: options.logger } : {}),
        request: {
          systemPrefix: options.systemPrefix, messages: workingMessages, tools: stepTools, origin: options.origin, hostId: options.hostId, promptCacheKey, clientRequestId,
          ...(forceFreshNext ? { forceFreshConnection: true } : {}), ...(omitToolCacheNext ? { omitToolCacheControl: true } : {}),
          ...(toolChoiceNone ? { toolChoiceNone: true } : {}), ...(options.logger !== undefined ? { logger: options.logger } : {}),
          ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}), ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          onReasoningDelta: delta => { stepReasoning += delta; options.hooks?.onReasoningDelta?.(delta) },
        },
        onTextDelta: delta => { stepText += delta; options.hooks?.onTextDelta?.(delta) },
      })
    }
    try {
      const response =
        retry === undefined
          ? await callOnce()
          : await retryWithBackoff(callOnce, {
              delaysMs: retryDelays.slice(retriesUsed),
              isRetryable: err =>
                retry.isRetryable(err) &&
                (!isTimeoutHostLlmError(err) || timeoutRetriesUsed < MAX_HOST_TURN_TIMEOUT_RETRIES),
              signal: retrySignal,
              onRetry: info => {
                retriesUsed += 1
                stepRetryAttempt = retriesUsed
                if (isTimeoutHostLlmError(info.error)) {
                  timeoutRetriesUsed += 1
                  forceFreshNext = true
                }
                if (isMissingToolsError(info.error)) {
                  forceFreshNext = true
                  if (retriesUsed >= retryDelays.length) omitToolCacheNext = true
                }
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
      return { aborted: false, response, stepReasoning, rawEstimatedTokens }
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

  const recordStepOutput = (response: LlmStreamResponse, stepReasoning: string, rawEstimatedTokens?: number): void => {
    accumulateStepUsage(totalUsage, response.usage, options.route.protocol)
    const stepCacheRead = response.usage.cacheReadTokens ?? 0
    if (steps === 1) step1CacheReadTokens = stepCacheRead
    if (stepCacheRead > 0) hadPriorWarmCache = true
    if (rawEstimatedTokens !== undefined && rawEstimatedTokens > 0) {
      const actualInputTokens = options.route.protocol === 'anthropic-messages'
        ? response.usage.inputTokens + stepCacheRead + (response.usage.cacheWriteTokens ?? 0)
        : response.usage.inputTokens
      if (actualInputTokens > 0) calibrationSample = { rawEstimatedTokens, actualInputTokens }
    }
    lastStopReason = response.stopReason
    if (response.text.trim().length > 0) finalTextParts.push(response.text.trim())
    const effectiveReasoning = response.reasoning?.trim() ?? stepReasoning.trim()
    if (effectiveReasoning.length > 0) reasoningParts.push(effectiveReasoning)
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
      protectedTailIdx = enforceLoopStepBudget(workingMessages, fixedTokens, hardBudgetTokens, protectedTailIdx, newMessages, calFactor)
      const contInvoked = await invokeLlmStep(toolSchemas, false, true)
      if (contInvoked.aborted) return true
      recordStepOutput(contInvoked.response, contInvoked.stepReasoning, contInvoked.rawEstimatedTokens)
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
      return buildResult(true, stopKind, stopDetail)
    }
    const invoked = await invokeLlmStep(toolSchemas, true)
    if (invoked.aborted) return buildResult(true, stopKind, stopDetail)
    const { response, stepReasoning, rawEstimatedTokens } = invoked

    recordStepOutput(response, stepReasoning, rawEstimatedTokens)
    logSuspiciousZeroToolColdCacheTurn(options.logger, {
      providerId: options.route.providerId,
      model: options.route.model,
      protocol: options.route.protocol,
      origin: options.origin,
      sentToolsCount: toolSchemas.length,
      returnedToolCallsCount: response.toolCalls.length,
      cacheReadTokens: response.usage.cacheReadTokens ?? 0,
      inputTokens: response.usage.inputTokens,
      ...(hadPriorWarmCache ? { hadPriorWarmCache: true } : {}),
      ...responseMetaToDiagnosticFields(response.responseMeta),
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
      if (options.signal.aborted) return buildResult(true, stopKind, stopDetail)
      if (response.stopReason === 'max_tokens') {
        if (await handleMaxTokensContinuation(response)) return buildResult(true, 'max_tokens', stopDetail)
        break
      }
      if (steps < maxSteps && (await appendSteerMessages())) continue
      break
    }

    lastStepHadTools = true
    const batch = await executeToolBatch({
      calls: normalizedCalls,
      toolMap,
      loopGuard,
      ingestionIndex,
      origin: options.origin,
      disallowMutation,
      hostId: options.hostId,
      scope: options.scope,
      signal: options.signal,
      ...(options.currentSeq !== undefined ? { currentSeq: options.currentSeq } : {}),
      ...(options.triggerChainId !== undefined ? { triggerChainId: options.triggerChainId } : {}),
      ...(options.triggerDepth !== undefined ? { triggerDepth: options.triggerDepth } : {}),
      ...(options.autoChainDepth !== undefined ? { autoChainDepth: options.autoChainDepth } : {}),
      ...(options.taintSources !== undefined ? { taintSources: options.taintSources } : {}),
      ...(options.hooks !== undefined ? { hooks: options.hooks } : {}),
      recordedCalls,
      onMutationStarting: () => { hasExecutedMutation = true; emitSnapshot() },
      emitSnapshot,
    })
    prunedToolResults += batch.prunedToolResults
    if (batch.prunedErroredCallInputs.size > 0) {
      assistantMsg.toolCalls = assistantMsg.toolCalls.map(c => {
        const compacted = batch.prunedErroredCallInputs.get(c.callId)
        return compacted !== undefined ? { ...c, ...compacted } : c
      })
    }

    const guardOutcome =
      batch.abortedMidTools || options.signal.aborted
        ? { breakReason: null, softReminders: [] as string[] }
        : loopGuard.finishStep({
            stepFingerprints: batch.stepFingerprints,
            stepToolNames: batch.stepToolNames,
            stepCalls: batch.stepCallSummaries,
            allErrored: batch.allErrored,
            anyIntercepted: batch.anyIntercepted,
            allEmptyResults: batch.allEmptyResults,
          })

    const budgetEval =
      batch.abortedMidTools || options.signal.aborted || guardOutcome.breakReason !== null
        ? null
        : evaluateTurnBudget({
            elapsedMs: Math.max(0, nowMs() - turnStartMs),
            usage: totalUsage,
            protocol: options.route.protocol,
            budget: turnBudget,
            durationSoftReminded,
            tokenSoftReminded,
            steps,
          })

    if (!batch.abortedMidTools && !options.signal.aborted) {
      appendSoftLimitReminder(batch.resultBlocks, steps, maxSteps)
      const reminders = [...guardOutcome.softReminders]
      if (budgetEval !== null && !budgetEval.exceeded && budgetEval.softReminders.length > 0) {
        for (const r of budgetEval.softReminders) {
          if (r.includes('耗时预算')) durationSoftReminded = true
          if (r.includes('有效 Token')) tokenSoftReminded = true
          reminders.push(r)
        }
      }
      appendRemindersToLastResult(batch.resultBlocks, reminders)
    }

    const toolResultMsg: LlmMessage = {
      role: 'user_tool_results',
      results: batch.resultBlocks,
    }
    workingMessages.push(toolResultMsg)
    newMessages.push(toolResultMsg)

    if (batch.abortedMidTools || options.signal.aborted) {
      return buildResult(true, stopKind, stopDetail)
    }

    if (guardOutcome.breakReason !== null) {
      breakReason = guardOutcome.breakReason
      if (guardOutcome.breakReason === 'same_tool_stall') {
        pendingStallBreakDetail = guardOutcome.breakDetail
      } else {
        stopKind = 'loop_broken'
        stopDetail = guardOutcome.breakDetail
      }
      protectedTailIdx = enforceLoopStepBudget(workingMessages, fixedTokens, hardBudgetTokens, protectedTailIdx, newMessages, calFactor)
      break
    }

    if (budgetEval !== null && budgetEval.exceeded) {
      budgetExceeded = true
      pendingBudgetDetail = budgetEval.detail
      protectedTailIdx = enforceLoopStepBudget(workingMessages, fixedTokens, hardBudgetTokens, protectedTailIdx, newMessages, calFactor)
      break
    }

    if (steps < maxSteps) await appendSteerMessages()
    protectedTailIdx = enforceLoopStepBudget(workingMessages, fixedTokens, hardBudgetTokens, protectedTailIdx, newMessages)
  }

  // 退出主循环且末步执行了工具：
  // 1) 若非熔断（用满 maxSteps 或触发预算超限），先允许 1 步带 toolSchemas 的 Grace Step 消费末步 tool_result（兼保 Prompt Cache）；
  //    模型自然收尾按 normal 结束，仅当仍企图发起工具调用时标记 max_steps / budget_exceeded；
  // 2) 若为 loop_broken 或 Grace Step 超额拦截，注入 buildForcedSummaryPrompt 并以 tools: [] 强制收尾。
  if (!options.signal.aborted && lastStepHadTools) {
    let needForcedSummary = stopKind === 'loop_broken'
    if (!needForcedSummary) {
      const graceInvoked = await invokeLlmStep(toolSchemas, true)
      if (graceInvoked.aborted) return buildResult(true, stopKind, stopDetail)
      const { response, stepReasoning, rawEstimatedTokens } = graceInvoked
      if (response.toolCalls.length === 0) {
        recordStepOutput(response, stepReasoning, rawEstimatedTokens)
        const graceAssistant: LlmMessage = {
          role: 'assistant',
          text: response.text,
          toolCalls: [],
        }
        workingMessages.push(graceAssistant)
        newMessages.push(graceAssistant)
        if (options.signal.aborted) return buildResult(true, stopKind, stopDetail)
        if (response.stopReason === 'max_tokens') {
          if (await handleMaxTokensContinuation(response)) return buildResult(true, 'max_tokens', stopDetail)
        }
      } else {
        accumulateStepUsage(totalUsage, response.usage, options.route.protocol)
        lastStopReason = response.stopReason
        if (pendingStallBreakDetail !== undefined) {
          stopKind = 'loop_broken'
          stopDetail = pendingStallBreakDetail
        } else if (budgetExceeded) {
          stopKind = 'budget_exceeded'
          stopDetail = pendingBudgetDetail
        } else {
          stopKind = 'max_steps'
        }
        needForcedSummary = true
      }
    }

    if (needForcedSummary) {
      const summaryReason =
        stopKind === 'loop_broken'
          ? 'loop_broken'
          : stopKind === 'budget_exceeded'
            ? 'budget_exceeded'
            : 'max_steps'
      const summaryPromptMsg: LlmMessage = {
        role: 'user',
        content: buildForcedSummaryPrompt(summaryReason, stopDetail),
      }
      workingMessages.push(summaryPromptMsg)
      newMessages.push(summaryPromptMsg)
      protectedTailIdx = enforceLoopStepBudget(workingMessages, fixedTokens, hardBudgetTokens, protectedTailIdx, newMessages, calFactor)
      const finalInvoked = await invokeLlmStep(toolSchemas, false, true)
      if (finalInvoked.aborted) return buildResult(true, stopKind, stopDetail)
      recordStepOutput(finalInvoked.response, finalInvoked.stepReasoning, finalInvoked.rawEstimatedTokens)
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
  totalUsage.durationMs = Math.max(0, Math.round(nowMs() - turnStartMs))
  logLoopStopDiagnostics(options.logger, {
    hostId: options.hostId, origin: options.origin, providerId: options.route.providerId, model: options.route.model, protocol: options.route.protocol,
    stopKind, ...(stopDetail !== undefined ? { stopDetail } : {}), steps, maxSteps, toolCallsCount: recordedCalls.length,
    lastStopReason, usage: totalUsage, ...(breakReason !== undefined ? { breakReason } : {}), progressSteps: loopGuard.getProgressSteps(), hasTailText: tailText.length > 0,
  })

  return buildResult(false, stopKind, stopDetail)
}
