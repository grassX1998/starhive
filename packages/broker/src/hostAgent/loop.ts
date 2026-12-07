import type {
  HostAgentScope,
  HostAgentToolCallInfo,
  HostAgentUsage,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import {
  computeContextBudgets,
  estimateLlmMessageTokens,
  estimateTokens,
  estimateToolsTokens,
} from './contextPruner.js'
import { streamHostLlm, type HostLlmFetch } from './llmClient.js'
import type {
  HostAgentLoopHooks,
  HostAgentLoopResult,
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

export interface RunHostAgentLoopOptions {
  hostId: string
  scope: HostAgentScope
  origin: HostTurnOrigin
  route: ResolvedHostLlmRoute
  systemPrefix: string
  initialMessages: readonly LlmMessage[]
  tools: readonly HostToolDefinition[]
  signal: AbortSignal
  maxSteps?: number
  maxTokens?: number
  timeoutMs?: number
  /** 当前轮次对应的消息 seq，透传给 compress_history 等工具做安全边界校验。 */
  currentTurnSeq?: number
  /** 单轮多步循环的硬水位预算保护（默认按 route.contextWindow 动态计算）。 */
  hardBudgetTokens?: number
  hooks?: HostAgentLoopHooks
  fetchImpl?: HostLlmFetch
  /** 可选注入，供单测直接 mock 流式响应。 */
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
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

function isToolAllowed(def: HostToolDefinition, origin: HostTurnOrigin): boolean {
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
 * 在追加工具结果后若总 Token 超过 hardBudgetTokens：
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

  // 1. 收缩同轮早期步骤的 user_tool_results（保留最新一步）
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

  // 2. 从队首裁剪更早的历史消息对，保留本轮用户输入及之后的全部步骤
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

  // 3. 极端兜底：最新一步工具输出本身超限，按剩余预算压缩该步 tool_result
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
  const toolMap = new Map<string, HostToolDefinition>()
  for (const tool of options.tools) {
    toolMap.set(tool.name, tool)
  }

  const toolSchemas = options.tools
    .filter(tool => isToolAllowed(tool, options.origin))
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
  const hardBudgetTokens =
    options.hardBudgetTokens ?? computeContextBudgets(options.route.contextWindow).hardBudgetTokens
  const fixedTokens = estimateTokens(options.systemPrefix) + estimateToolsTokens(toolSchemas)
  let protectedTailIdx = Math.max(0, options.initialMessages.length - 1)
  let steps = 0

  const buildResult = (aborted: boolean): HostAgentLoopResult => ({
    text: finalTextParts.join('\n\n').trim(),
    toolCalls: recordedCalls,
    usage: totalUsage,
    steps,
    aborted,
    newMessages,
  })

  const callStream =
    options.streamImpl ??
    ((route: ResolvedHostLlmRoute, req: LlmStreamRequest) =>
      streamHostLlm(route, req, options.fetchImpl))

  while (steps < maxSteps) {
    if (options.signal.aborted) {
      return buildResult(true)
    }
    steps += 1
    let stepText = ''
    let response: LlmStreamResponse
    try {
      response = await callStream(options.route, {
        systemPrefix: options.systemPrefix,
        messages: workingMessages,
        tools: toolSchemas,
        signal: options.signal,
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        onTextDelta: delta => {
          stepText += delta
          options.hooks?.onTextDelta?.(delta)
        },
      })
    } catch (error) {
      if (options.signal.aborted) {
        if (stepText.trim().length > 0) finalTextParts.push(stepText.trim())
        return buildResult(true)
      }
      throw error
    }

    accumulateUsage(totalUsage, response.usage)
    if (response.text.trim().length > 0) {
      finalTextParts.push(response.text.trim())
    }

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
      } else if (!isToolAllowed(def, options.origin)) {
        outputText = `权限拒绝：后台事件 Turn 不允许调用 "${call.name}"，请先向用户汇报并等待用户显式确认`
        isError = true
      } else {
        try {
          const execRes = await def.execute(call.input, {
            hostId: options.hostId,
            scope: options.scope,
            origin: options.origin,
            signal: options.signal,
            ...(options.currentTurnSeq !== undefined
              ? { currentTurnSeq: options.currentTurnSeq }
              : {}),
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

    protectedTailIdx = enforceLoopStepBudget(
      workingMessages,
      fixedTokens,
      hardBudgetTokens,
      protectedTailIdx,
    )
  }

  return buildResult(false)
}
