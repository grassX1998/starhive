import type { HostAgentScope, HostAgentToolCallInfo } from '@starhive/protocol'

import {
  hashToolOutput,
  isEmptyToolOutput,
  toolCallFingerprint,
  truncateToolOutput,
  type HostLoopGuard,
  type StepToolCallSummary,
} from './loopGuards.js'
import {
  compactErroredToolCallInput,
  ingestToolResult,
  type ActiveWindowToolIndex,
} from './toolResultIngestion.js'
import type {
  HostAgentLoopHooks,
  HostToolDefinition,
  HostToolExecutionContext,
  HostTurnOrigin,
  LlmToolCall,
  LlmToolResultBlock,
} from './types.js'

export const MAX_READ_TOOL_CONCURRENCY = 4
const MAX_TOOL_INPUT_HOOK_CHARS = 16_000
const ABORTED_TOOL_OUTPUT = '已中止：本次执行被取消'

export function isToolAllowed(
  def: HostToolDefinition,
  origin: HostTurnOrigin,
  disallowMutationTools = false,
): boolean {
  if (disallowMutationTools && def.resultKind === 'mutation') return false
  if (origin === 'user') return true
  if (def.resultKind === 'mutation') return def.allowInEventTurn === 'l0_guarded'
  if (def.resultKind === 'safe_mutation') {
    return def.allowInEventTurn === true || def.allowInEventTurn === 'l0_guarded'
  }
  return def.allowInEventTurn
}

/** 仅 snapshot / detail 属于纯只读工具；含任何 mutation / safe_mutation / 未知工具均回退串行。 */
export function isPureReadOnlyTool(def: HostToolDefinition | undefined): boolean {
  return def !== undefined && (def.resultKind === 'snapshot' || def.resultKind === 'detail')
}

export interface ExecuteToolBatchOptions {
  calls: readonly LlmToolCall[]
  toolMap: ReadonlyMap<string, HostToolDefinition>
  loopGuard: HostLoopGuard
  ingestionIndex?: ActiveWindowToolIndex
  origin: HostTurnOrigin
  disallowMutation: boolean
  hostId: string
  scope: HostAgentScope
  signal: AbortSignal
  currentSeq?: number
  triggerChainId?: string
  triggerDepth?: number
  autoChainDepth?: number
  taintSources?: readonly string[]
  hooks?: HostAgentLoopHooks
  recordedCalls: HostAgentToolCallInfo[]
  onMutationStarting: () => void
  emitSnapshot: () => void
}

export interface ExecuteToolBatchResult {
  resultBlocks: LlmToolResultBlock[]
  stepFingerprints: Set<string>
  stepToolNames: Set<string>
  stepCallSummaries: StepToolCallSummary[]
  /** 写入前确定性剪枝（Ingestion-time DCP）本批次命中的裁剪次数。 */
  prunedToolResults: number
  /** 报错且入参过大的 tool_use 精简替换表（key=callId），供当步未发往上游的新 assistantMsg 落地瘦身。 */
  prunedErroredCallInputs: Map<string, { input: Record<string, unknown>; rawInputJson: string }>
  anyIntercepted: boolean
  allErrored: boolean
  allEmptyResults: boolean
  abortedMidTools: boolean
}

interface SingleToolOutcome {
  call: LlmToolCall
  safeInputJson: string
  outputText: string
  isError: boolean
  autoHandled: boolean
  aborted: boolean
}

function buildExecContext(opts: ExecuteToolBatchOptions): HostToolExecutionContext {
  return {
    hostId: opts.hostId,
    scope: opts.scope,
    origin: opts.origin,
    signal: opts.signal,
    ...(opts.currentSeq !== undefined ? { currentSeq: opts.currentSeq } : {}),
    ...(opts.triggerChainId !== undefined ? { triggerChainId: opts.triggerChainId } : {}),
    ...(opts.triggerDepth !== undefined ? { triggerDepth: opts.triggerDepth } : {}),
    ...(opts.autoChainDepth !== undefined ? { autoChainDepth: opts.autoChainDepth } : {}),
    ...(opts.taintSources !== undefined && opts.taintSources.length > 0
      ? { taintSources: opts.taintSources }
      : {}),
  }
}

async function runSingleTool(
  def: HostToolDefinition,
  call: LlmToolCall,
  ctx: HostToolExecutionContext,
): Promise<{ rawText: string; isError: boolean; autoHandled: boolean }> {
  try {
    const execRes = await def.execute(call.input, ctx)
    return {
      rawText: execRes.text,
      isError: execRes.isError === true,
      autoHandled: execRes.autoHandled === true,
    }
  } catch (error) {
    return {
      rawText: `工具执行异常：${error instanceof Error ? error.message : String(error)}`,
      isError: true,
      autoHandled: false,
    }
  }
}

/**
 * 执行单步内的全部 tool_use：
 * - 当同一步有 >=2 个工具且全部为纯只读（snapshot / detail）时，按并发上限 4 并行执行并严格按原顺序保序返回；
 * - 若包含任何写/变更操作（mutation / safe_mutation）或未知工具，则回退严格串行执行，保持安全边界。
 */
export async function executeToolBatch(
  opts: ExecuteToolBatchOptions,
): Promise<ExecuteToolBatchResult> {
  const { calls, toolMap, loopGuard, origin, disallowMutation, signal, hooks, recordedCalls } = opts
  const stepFingerprints = new Set<string>()
  const stepToolNames = new Set<string>()
  const canRunConcurrently =
    calls.length > 1 && calls.every(call => isPureReadOnlyTool(toolMap.get(call.name)))

  if (!canRunConcurrently) {
    return executeToolBatchSequential(opts, stepFingerprints, stepToolNames)
  }

  let anyIntercepted = false
  let abortedMidTools = false
  const ctx = buildExecContext(opts)
  const outcomes: Array<SingleToolOutcome | undefined> = new Array(calls.length)
  const runnableIndices: number[] = []

  // 先按原始顺序完成防重复与权限预检，确保指纹统计确定性
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i]!
    const safeInputJson = call.rawInputJson.slice(0, MAX_TOOL_INPUT_HOOK_CHARS)
    if (signal.aborted) {
      abortedMidTools = true
      outcomes[i] = {
        call,
        safeInputJson,
        outputText: ABORTED_TOOL_OUTPUT,
        isError: true,
        autoHandled: false,
        aborted: true,
      }
      continue
    }
    stepFingerprints.add(toolCallFingerprint(call.name, call.input))
    stepToolNames.add(call.name)
    const repeatCheck = loopGuard.checkAndRecord(call.name, call.input)
    const def = toolMap.get(call.name)!
    if (repeatCheck.intercepted) {
      anyIntercepted = true
      hooks?.onToolStart?.(call.callId, call.name, safeInputJson)
      hooks?.onToolEnd?.(call.callId, call.name, repeatCheck.message!, true, undefined)
      outcomes[i] = {
        call,
        safeInputJson,
        outputText: repeatCheck.message!,
        isError: true,
        autoHandled: false,
        aborted: false,
      }
    } else if (!isToolAllowed(def, origin, disallowMutation)) {
      const denied = `权限拒绝：后台事件 Turn 不允许调用 "${call.name}"，请先向用户汇报并等待用户显式确认`
      hooks?.onToolStart?.(call.callId, call.name, safeInputJson)
      hooks?.onToolEnd?.(call.callId, call.name, denied, true, undefined)
      outcomes[i] = {
        call,
        safeInputJson,
        outputText: denied,
        isError: true,
        autoHandled: false,
        aborted: false,
      }
    } else {
      runnableIndices.push(i)
    }
  }

  // 有界并发池（上限 MAX_READ_TOOL_CONCURRENCY = 4）执行纯只读工具
  let cursor = 0
  const workerCount = Math.min(MAX_READ_TOOL_CONCURRENCY, runnableIndices.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < runnableIndices.length) {
      const idx = runnableIndices[cursor]!
      cursor += 1
      const call = calls[idx]!
      const safeInputJson = call.rawInputJson.slice(0, MAX_TOOL_INPUT_HOOK_CHARS)
      if (signal.aborted) {
        abortedMidTools = true
        outcomes[idx] = {
          call,
          safeInputJson,
          outputText: ABORTED_TOOL_OUTPUT,
          isError: true,
          autoHandled: false,
          aborted: true,
        }
        continue
      }
      hooks?.onToolStart?.(call.callId, call.name, safeInputJson)
      const def = toolMap.get(call.name)!
      const res = await runSingleTool(def, call, ctx)
      hooks?.onToolEnd?.(
        call.callId,
        call.name,
        truncateToolOutput(res.rawText),
        res.isError,
        res.autoHandled || undefined,
      )
      outcomes[idx] = {
        call,
        safeInputJson,
        outputText: res.rawText,
        isError: res.isError,
        autoHandled: res.autoHandled,
        aborted: false,
      }
    }
  })
  await Promise.all(workers)

  // 严格按原始 tool_use 顺序执行写入前确定性瘦身、落盘与组装 resultBlocks
  const resultBlocks: LlmToolResultBlock[] = []
  const stepCallSummaries: StepToolCallSummary[] = []
  const prunedErroredCallInputs = new Map<string, { input: Record<string, unknown>; rawInputJson: string }>()
  let prunedToolResults = 0
  let allErrored = true
  let allEmptyResults = calls.length > 0
  for (let i = 0; i < calls.length; i += 1) {
    const out = outcomes[i]!
    const def = toolMap.get(out.call.name)
    const ingested = out.aborted
      ? { content: out.outputText, pruned: false, deduped: false }
      : ingestToolResult({
          call: out.call,
          ...(def !== undefined ? { toolDef: def } : {}),
          rawText: out.outputText,
          isError: out.isError,
          ...(opts.ingestionIndex !== undefined ? { activeIndex: opts.ingestionIndex } : {}),
        })
    let itemPruned = ingested.pruned
    if (out.isError && !out.aborted) {
      const compactInput = compactErroredToolCallInput(out.call)
      if (compactInput !== null) {
        prunedErroredCallInputs.set(out.call.callId, compactInput)
        itemPruned = true
      }
    }
    if (itemPruned) prunedToolResults += 1
    const outputText = ingested.content
    const isEmpty = !out.isError && isEmptyToolOutput(outputText)
    if (!out.isError) allErrored = false
    if (out.isError || !isEmpty) allEmptyResults = false
    stepCallSummaries.push({
      toolName: out.call.name,
      input: out.call.input,
      isPureReadOnly: isPureReadOnlyTool(def),
      outputHash: hashToolOutput(outputText),
      outputChars: outputText.length,
      isError: out.isError,
      isEmpty,
    })
    recordedCalls.push({
      callId: out.call.callId,
      name: out.call.name,
      inputJson: out.safeInputJson,
      outputText: outputText.slice(0, MAX_TOOL_INPUT_HOOK_CHARS),
      ...(out.isError ? { isError: true } : {}),
      ...(out.autoHandled ? { autoHandled: true } : {}),
    })
    resultBlocks.push({
      callId: out.call.callId,
      name: out.call.name,
      content: outputText,
      ...(out.isError ? { isError: true } : {}),
    })
  }
  opts.emitSnapshot()

  return {
    resultBlocks,
    stepFingerprints,
    stepToolNames,
    stepCallSummaries,
    prunedToolResults,
    prunedErroredCallInputs,
    anyIntercepted,
    allErrored,
    allEmptyResults: !allErrored && !anyIntercepted && allEmptyResults,
    abortedMidTools,
  }
}

async function executeToolBatchSequential(
  opts: ExecuteToolBatchOptions,
  stepFingerprints: Set<string>,
  stepToolNames: Set<string>,
): Promise<ExecuteToolBatchResult> {
  const { calls, toolMap, loopGuard, origin, disallowMutation, signal, hooks, recordedCalls } = opts
  const resultBlocks: LlmToolResultBlock[] = []
  const stepCallSummaries: StepToolCallSummary[] = []
  const prunedErroredCallInputs = new Map<string, { input: Record<string, unknown>; rawInputJson: string }>()
  const ctx = buildExecContext(opts)
  let prunedToolResults = 0
  let anyIntercepted = false
  let allErrored = true
  let allEmptyResults = calls.length > 0
  let abortedMidTools = false

  for (const call of calls) {
    const safeInputJson = call.rawInputJson.slice(0, MAX_TOOL_INPUT_HOOK_CHARS)
    if (signal.aborted) {
      abortedMidTools = true
      recordedCalls.push({
        callId: call.callId,
        name: call.name,
        inputJson: safeInputJson,
        outputText: ABORTED_TOOL_OUTPUT,
        isError: true,
      })
      resultBlocks.push({
        callId: call.callId,
        name: call.name,
        content: ABORTED_TOOL_OUTPUT,
        isError: true,
      })
      allEmptyResults = false
      continue
    }

    hooks?.onToolStart?.(call.callId, call.name, safeInputJson)
    stepFingerprints.add(toolCallFingerprint(call.name, call.input))
    stepToolNames.add(call.name)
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
    } else if (!isToolAllowed(def, origin, disallowMutation)) {
      outputText = disallowMutation
        ? `权限拒绝：本轮重启恢复已禁止重复执行写操作工具 "${call.name}"，请基于已完成结果汇总收尾`
        : `权限拒绝：后台事件 Turn 不允许调用 "${call.name}"，请先向用户汇报并等待用户显式确认`
      isError = true
    } else {
      if (def.resultKind === 'mutation') {
        opts.onMutationStarting()
      }
      const res = await runSingleTool(def, call, ctx)
      outputText = res.rawText
      isError = res.isError
      autoHandled = res.autoHandled
    }

    const ingested = ingestToolResult({
      call,
      ...(def !== undefined ? { toolDef: def } : {}),
      rawText: outputText,
      isError,
      ...(opts.ingestionIndex !== undefined ? { activeIndex: opts.ingestionIndex } : {}),
    })
    let itemPruned = ingested.pruned
    if (isError) {
      const compactInput = compactErroredToolCallInput(call)
      if (compactInput !== null) {
        prunedErroredCallInputs.set(call.callId, compactInput)
        itemPruned = true
      }
    }
    if (itemPruned) prunedToolResults += 1
    outputText = ingested.content

    const isEmpty = !isError && isEmptyToolOutput(outputText)
    if (!isError) allErrored = false
    if (isError || !isEmpty) allEmptyResults = false
    stepCallSummaries.push({
      toolName: call.name,
      input: call.input,
      isPureReadOnly: isPureReadOnlyTool(def),
      outputHash: hashToolOutput(outputText),
      outputChars: outputText.length,
      isError,
      isEmpty,
    })
    hooks?.onToolEnd?.(call.callId, call.name, outputText, isError, autoHandled || undefined)
    recordedCalls.push({
      callId: call.callId,
      name: call.name,
      inputJson: safeInputJson,
      outputText: outputText.slice(0, MAX_TOOL_INPUT_HOOK_CHARS),
      ...(isError ? { isError: true } : {}),
      ...(autoHandled ? { autoHandled: true } : {}),
    })
    opts.emitSnapshot()
    resultBlocks.push({
      callId: call.callId,
      name: call.name,
      content: outputText,
      ...(isError ? { isError: true } : {}),
    })
  }

  return {
    resultBlocks,
    stepFingerprints,
    stepToolNames,
    stepCallSummaries,
    prunedToolResults,
    prunedErroredCallInputs,
    anyIntercepted,
    allErrored,
    allEmptyResults: !allErrored && !anyIntercepted && allEmptyResults,
    abortedMidTools,
  }
}
