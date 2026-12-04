import type {
  ChatAttachment, CronJob, HostAgentModelSelection, HostAgentReplyContext, HostAgentScope,
  HostAgentStateBoard, HostAgentStreamEvent, HostAgentSummary, HostAgentTaskRef,
  HostAgentToolCallInfo, HostAgentTranscriptEntry, HostAgentTurnState, HostProposal,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { errorMessageOf } from '../shared/retry.js'
import { loadHostImageBlocks } from './attachments.js'
import type {
  HostPendingTurnRecord,
  HostTurnCheckpoint,
  HostTurnInterruptReason,
} from './checkpointStore.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import {
  buildDeterministicSpanSummary,
  buildPrunedLlmMessages,
  mergeCompressionSpan,
} from './contextPruner.js'
import type { HostControlEvent } from './eventBus.js'
import type { HostLlmFetch } from './llmClient.js'
import { runHostAgentLoop } from './loop.js'
import type { ProposalStore } from './proposalStore.js'
import {
  buildRecoveryTailPayload,
  emitShutdownInterruptState,
  mergeRecoveryPartialText,
  mergeRecoveryToolCalls,
} from './recovery.js'
import {
  attachLiveBoardToPayload,
  buildLayer0SystemPrefix,
  renderLayer2LiveStateBoard,
} from './stateProjection.js'
import type { HostAgentMetaRecord, HostAgentStore } from './store.js'
import { DEVICE_HOST_ID, safeSliceChars } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import {
  HOST_TURN_RETRY_DELAYS_MS,
  isRetryableHostTurnError,
  type FailedHostTurnRecord,
} from './turnRetry.js'
import { reconcileTurnConfirmations } from './turnConfirmations.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import type {
  HostSteerDrainResult,
  HostSteerSegment,
  HostTurnOrigin,
  LlmStreamRequest,
  LlmStreamResponse,
} from './types.js'

export interface ExecuteHostTurnDeps {
  store: HostAgentStore
  proposals: ProposalStore
  confirmations: TaskConfirmationStore
  taskBridge: HostTaskBridge
  listManagedProjects: () => string[]
  now: () => Date
  isStopped: () => boolean
  isDraining?: () => boolean
  getShutdownInterruptReason?: () => HostTurnInterruptReason | null
  saveCheckpoint?: (checkpoint: HostTurnCheckpoint) => void
  clearCheckpoint?: (hostId: string, currentSeq: number) => void
  deferPendingTurn?: (record: HostPendingTurnRecord) => void
  ensureMeta: (scope: HostAgentScope) => HostAgentMetaRecord
  resolveLlmRoute: (
    selection?: HostAgentModelSelection,
  ) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  listCrons: (scope: HostAgentScope) => CronJob[]
  buildToolsBackend: (hooks?: {
    onTaskConfirmationTouched?: (chatId: string, state: 'awaiting_confirmation' | 'resolved') => void
    onTaskArchived?: (chatId: string) => void
    onTaskSent?: (chatId: string) => void
  }) => HostToolsBackend
  buildSummary: (
    meta: HostAgentMetaRecord,
    board?: HostAgentStateBoard,
  ) => Promise<HostAgentSummary>
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  setTurnState: (hostId: string, state: HostAgentTurnState) => void
  getTurnState: (hostId: string) => HostAgentTurnState | undefined
  getPendingSeqs?: (hostId: string) => ReadonlySet<number>
  clearPendingSeq?: (hostId: string, seq: number) => void
  /** 运行中插话排水（仅 origin==='user' 的 turn 使用）。 */
  drainSteerMessages?: (
    hostId: string,
    segment: HostSteerSegment,
  ) => HostSteerDrainResult | Promise<HostSteerDrainResult>
  registerAbort: (hostId: string, ctrl: AbortController) => void
  clearAbort: (hostId: string, ctrl: AbortController) => void
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  /** 本轮「自动重试取消」控制器登记（用户切换模型时由 manager 触发）。 */
  registerRetryCancel?: (hostId: string, ctrl: AbortController) => void
  clearRetryCancel?: (hostId: string, ctrl: AbortController) => void
  /** 测试注入：轮次级重试退避序列（默认 HOST_TURN_RETRY_DELAYS_MS）与等待实现。 */
  retryDelaysMs?: readonly number[]
  retrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 彻底失败时持久化失败轮次（供手动重试按原 origin/载荷重放）；任一轮正常结束时清除。 */
  recordFailedTurn?: (hostId: string, record: FailedHostTurnRecord) => void
  clearFailedTurn?: (hostId: string) => void
}

function extractEntryText(entry: HostAgentTranscriptEntry): string {
  if (entry.kind === 'user') return entry.text
  if (entry.kind === 'assistant') return entry.text
  if (entry.kind === 'system_event') return entry.summary
  return entry.message
}

function extractArchivedChatIdsFromToolCalls(
  toolCalls: readonly HostAgentToolCallInfo[],
): Set<string> {
  const archived = new Set<string>()
  for (const call of toolCalls) {
    if (call.isError) continue
    if (call.name !== 'archive_task' && call.name !== 'merge_task_local') continue
    let chatId: string | undefined
    try {
      const parsed = JSON.parse(call.inputJson) as Record<string, unknown>
      if (typeof parsed.chatId === 'string' && parsed.chatId.trim().length > 0) {
        chatId = parsed.chatId.trim()
      }
    } catch {
      continue
    }
    if (chatId === undefined) continue
    let out: Record<string, unknown> | null = null
    if (call.outputText !== undefined) {
      try {
        const parsedOut: unknown = JSON.parse(call.outputText)
        if (parsedOut !== null && typeof parsedOut === 'object' && !Array.isArray(parsedOut)) {
          out = parsedOut as Record<string, unknown>
        }
      } catch {
        // 忽略非 JSON 返回
      }
    }
    if (call.name === 'archive_task') {
      if (out === null || out.ok !== false) archived.add(chatId)
    } else if (out?.archived === true) {
      archived.add(chatId)
    }
  }
  return archived
}

function extractChatIdsFromToolCalls(toolCalls: readonly HostAgentToolCallInfo[]): string[] {
  const ids: string[] = []
  for (const call of toolCalls) {
    try {
      const parsed = JSON.parse(call.inputJson) as Record<string, unknown>
      if (typeof parsed.chatId === 'string' && parsed.chatId.trim().length > 0) {
        ids.push(parsed.chatId.trim())
      }
    } catch {
      // 忽略非 JSON 入参
    }
    if (call.outputText !== undefined && !call.isError) {
      try {
        const out = JSON.parse(call.outputText) as Record<string, unknown>
        if (typeof out.chatId === 'string' && out.chatId.trim().length > 0) {
          ids.push(out.chatId.trim())
        }
        if (typeof out.taskChatId === 'string' && out.taskChatId.trim().length > 0) {
          ids.push(out.taskChatId.trim())
        }
      } catch {
        // 忽略非 JSON 返回
      }
    }
  }
  return ids
}

async function buildReplyInjectionPrefix(
  deps: ExecuteHostTurnDeps,
  hostId: string,
  replyTo: HostAgentReplyContext,
  board: HostAgentStateBoard,
): Promise<string> {
  const lines: string[] = ['【用户引用回复上下文】']
  const original = deps.store.readTranscriptEntryBySeq(hostId, replyTo.replyToSeq)
  const quotedText =
    original !== null
      ? safeSliceChars(extractEntryText(original), 1500)
      : replyTo.quotedExcerpt
  const timePart = original !== null ? ` · ${original.at}` : ''
  lines.push(`- 引用历史消息 #${replyTo.replyToSeq}（${replyTo.quotedRole}${timePart}）：`)
  lines.push(`  > ${quotedText.replace(/\n/g, '\n  > ')}`)

  if (replyTo.taskRef !== undefined) {
    const ref = replyTo.taskRef
    const branchPart = ref.branch !== undefined ? ` | 分支 ${ref.branch}` : ''
    lines.push(
      `- 明确关联目标 Task：chatId=${ref.chatId} | 标题「${ref.title}」| 项目 ${ref.projectPath}${branchPart}`,
    )
    const liveTask = board.activeTasks.find(t => t.chatId === ref.chatId)
    if (liveTask !== undefined) {
      const prPart = liveTask.prNumber !== undefined ? `PR#${liveTask.prNumber}(${liveTask.prState ?? '?'})` : '无PR'
      const ciPart = liveTask.ciState !== undefined ? `CI:${liveTask.ciState}` : ''
      const blockPart =
        liveTask.blockedKind !== undefined
          ? `阻塞[${liveTask.blockedKind}]: ${liveTask.blockedSummary ?? ''}`
          : '无阻塞'
      lines.push(`- 目标 Task 实时态：${liveTask.turnState} | ${prPart} ${ciPart} | ${blockPart}`.trim())
    }
    const projMem = deps.store.readProjectMemory(ref.projectPath)
    if (projMem.length > 0) {
      lines.push(`- 目标项目专属规范（已自动加载）：\n${safeSliceChars(projMem, 1000)}`)
    }
  }
  lines.push('- 约束：请严格围绕上述引用消息与目标 Task 理解意图并执行操作，切勿混淆其他并行任务。')
  return lines.join('\n')
}

export async function executeHostTurn(
  deps: ExecuteHostTurnDeps,
  input: {
    hostId: string
    scope: HostAgentScope
    origin: HostTurnOrigin
    payloadText: string
    attachments?: readonly ChatAttachment[]
    replyTo?: HostAgentReplyContext
    triggerEvents?: readonly HostControlEvent[]
    currentSeq: number
    parentSignal?: AbortSignal
    resumeFrom?: HostTurnCheckpoint
  },
): Promise<{ ok: boolean; text: string; aborted?: boolean }> {
  const {
    hostId, scope, origin, payloadText, attachments, replyTo,
    triggerEvents, currentSeq, parentSignal, resumeFrom,
  } = input
  const drainSteer = deps.drainSteerMessages
  if (deps.isStopped()) return { ok: false, text: 'HostAgentManager 已停止' }
  if (deps.isDraining?.() === true && parentSignal === undefined) {
    deps.deferPendingTurn?.({
      hostId,
      scope,
      origin,
      currentSeq,
      payloadText,
      enqueuedAt: deps.now().toISOString(),
    })
    return { ok: false, text: 'Broker 正在重启/更新，消息已持久化并将在重启后自动执行' }
  }

  const meta = deps.ensureMeta(scope)
  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  if (!routeRes.ok) {
    const errEntry = deps.store.appendTranscriptEntry(meta, {
      at: deps.now().toISOString(),
      kind: 'error',
      message: routeRes.reason,
    })
    deps.clearCheckpoint?.(hostId, currentSeq)
    deps.recordFailedTurn?.(hostId, {
      origin,
      payloadText,
      triggerSeq: currentSeq,
      errorSeq: errEntry.seq,
      sideEffects: false,
      at: errEntry.at,
    })
    deps.emit(hostId, scope, { type: 'entry_appended', entry: errEntry })
    deps.emit(hostId, scope, { type: 'error', message: routeRes.reason })
    return { ok: false, text: routeRes.reason }
  }

  const startedAt = resumeFrom?.startedAt ?? deps.now().toISOString()
  const resumeAttempt = resumeFrom?.resumeAttempt ?? 0
  const priorSteps = resumeFrom?.stepsCompleted ?? 0
  const priorPartialText = resumeFrom?.partialText ?? ''
  const priorToolCalls = resumeFrom?.toolCalls ?? []
  const priorMutation = resumeFrom?.hasExecutedMutation ?? false
  let latestSteps = priorSteps
  let latestPartialText = priorPartialText
  let latestToolCalls: HostAgentToolCallInfo[] = [...priorToolCalls]
  let latestMutation = priorMutation
  const persistCheckpoint = (reason: HostTurnInterruptReason): void => {
    deps.saveCheckpoint?.({
      hostId,
      scope,
      origin,
      currentSeq,
      payloadText,
      startedAt,
      interruptedAt: deps.now().toISOString(),
      reason,
      stepsCompleted: latestSteps,
      partialText: latestPartialText,
      toolCalls: latestToolCalls,
      hasExecutedMutation: latestMutation,
      resumeAttempt,
    })
  }

  const abortController = new AbortController()
  const retryCancel = new AbortController()
  let sideEffects = priorMutation
  const onParentAbort = (): void => abortController.abort()
  if (parentSignal !== undefined) {
    if (parentSignal.aborted) abortController.abort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  const touchedConfirmations = new Map<string, 'awaiting_confirmation' | 'resolved'>()
  const archivedChats = new Set<string>()
  const wokenChats = new Set<string>()

  try {
    deps.registerAbort(hostId, abortController)
    deps.registerRetryCancel?.(hostId, retryCancel)
    deps.setTurnState(hostId, 'running')
    persistCheckpoint('unexpected_exit')
    deps.emit(hostId, scope, { type: 'turn_start', origin })

    const board = await deps.taskBridge.buildStateBoard(scope)
    deps.emit(hostId, scope, { type: 'state_board', board })

    const memory = deps.store.readMemory(hostId)
    const projectMemories = deps.store.listProjectMemories(deps.listManagedProjects())
    const digests = deps.store.readArchiveDigests(hostId)
    const transcript = deps.store.readAllTranscript(hostId)
    const compressions = deps.store.readCompressions(hostId)
    const systemPrefix = buildLayer0SystemPrefix({
      scope,
      memory,
      projectMemories,
      archiveDigests: digests,
    })
    const boardText = renderLayer2LiveStateBoard({
      board,
      pendingProposals: deps.proposals.list(DEVICE_HOST_ID, 'pending') as HostProposal[],
      crons: deps.listCrons(scope),
    })
    const { blocks: liveTailImages, missingNotes } = await loadHostImageBlocks(attachments)
    const replyInjection =
      replyTo !== undefined ? await buildReplyInjectionPrefix(deps, hostId, replyTo, board) : ''
    const effectivePayload = [
      replyInjection,
      resumeFrom !== undefined ? buildRecoveryTailPayload(payloadText.trim(), resumeFrom) : payloadText.trim(),
      ...missingNotes,
      payloadText.trim().length === 0 && liveTailImages.length > 0
        ? '（请结合附带图片分析并答复）'
        : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    const liveTailMessage = attachLiveBoardToPayload(boardText, effectivePayload)

    const excludeSeqs = new Set<number>(deps.getPendingSeqs?.(hostId) ?? [])
    excludeSeqs.add(currentSeq)

    const pruned = buildPrunedLlmMessages({
      systemPrefix,
      transcript,
      compressions,
      excludeSeqs,
      liveTailMessage,
      ...(liveTailImages.length > 0 ? { liveTailImages } : {}),
      archiveDigestCount: digests.length,
      memoryBytes: Buffer.byteLength(memory, 'utf8'),
      ...(meta.compression.lastCompressedAt !== undefined
        ? { lastCompressedAt: meta.compression.lastCompressedAt }
        : {}),
    })

    const tools = buildHostControlTools(
      scope,
      deps.store,
      deps.buildToolsBackend({
        onTaskConfirmationTouched: (chatId, st) => touchedConfirmations.set(chatId, st),
        onTaskArchived: chatId => archivedChats.add(chatId),
        onTaskSent: chatId => wokenChats.add(chatId),
      }),
    )
    const writeToolNames = new Set(
      tools.filter(tool => tool.resultKind === 'mutation' || tool.resultKind === 'safe_mutation').map(t => t.name),
    )
    const loopRes = await runHostAgentLoop({
      hostId,
      scope,
      origin,
      route: routeRes.route,
      systemPrefix,
      initialMessages: pruned.messages,
      tools,
      signal: abortController.signal,
      ...(priorMutation ? { disallowMutationTools: true } : {}),
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.streamImpl !== undefined ? { streamImpl: deps.streamImpl } : {}),
      ...(origin === 'user' && drainSteer !== undefined
        ? { drainSteerMessages: (segment: HostSteerSegment) => drainSteer(hostId, segment) }
        : {}),
      retry: {
        delaysMs: deps.retryDelaysMs ?? HOST_TURN_RETRY_DELAYS_MS,
        isRetryable: isRetryableHostTurnError,
        cancelSignal: retryCancel.signal,
        ...(deps.retrySleep !== undefined ? { sleep: deps.retrySleep } : {}),
        onRetry: info =>
          deps.emit(hostId, scope, {
            type: 'turn_retrying',
            attempt: info.attempt,
            maxRetries: info.maxRetries,
            delayMs: Math.round(info.delayMs),
            message: errorMessageOf(info.error).slice(0, 4000),
            discardChars: info.discardChars,
          }),
      },
      hooks: {
        onTextDelta: delta => deps.emit(hostId, scope, { type: 'text_delta', delta }),
        onReasoningDelta: delta => deps.emit(hostId, scope, { type: 'reasoning_delta', delta }),
        onToolStart: (callId, name, inputJson) => {
          if (writeToolNames.has(name)) sideEffects = true
          deps.emit(hostId, scope, { type: 'tool_start', callId, name, inputJson })
        },
        onToolEnd: (callId, name, outputText, isError) =>
          deps.emit(hostId, scope, {
            type: 'tool_end',
            callId,
            name,
            outputText,
            ...(isError ? { isError: true } : {}),
          }),
        onSnapshot: snap => {
          latestSteps = priorSteps + snap.stepsCompleted
          latestPartialText = mergeRecoveryPartialText(priorPartialText, snap.partialText)
          latestToolCalls = mergeRecoveryToolCalls(priorToolCalls, snap.toolCalls)
          latestMutation = priorMutation || snap.hasExecutedMutation
          persistCheckpoint(deps.getShutdownInterruptReason?.() ?? 'unexpected_exit')
        },
      },
    })

    latestSteps = priorSteps + loopRes.steps
    latestPartialText = mergeRecoveryPartialText(priorPartialText, loopRes.text)
    latestToolCalls = mergeRecoveryToolCalls(priorToolCalls, loopRes.toolCalls)
    latestMutation = priorMutation || loopRes.hasExecutedMutation

    const shutdownReason = deps.getShutdownInterruptReason?.() ?? null
    if (loopRes.aborted && shutdownReason !== null) {
      persistCheckpoint(shutdownReason)
      return await emitShutdownInterruptState({
        hostId,
        scope,
        meta,
        usage: loopRes.usage,
        readMeta: id => deps.store.readMeta(id),
        buildSummary: m => deps.buildSummary(m),
        setTurnState: deps.setTurnState,
        emit: deps.emit,
      })
    }

    // loop 返回后到 turn_end 之间用户点了停止：统一以信号为准。
    const aborted = loopRes.aborted || abortController.signal.aborted
    const finalText =
      loopRes.tailText.length > 0 ? loopRes.tailText : aborted ? '（已中止）' : '（已完成）'
    const finalToolCalls =
      loopRes.tailToolCalls.length === loopRes.toolCalls.length
        ? mergeRecoveryToolCalls(priorToolCalls, loopRes.tailToolCalls)
        : [...loopRes.tailToolCalls]

    // 确定性提取本轮活跃关联 Task 列表（排除本轮归档及已归档/关闭的历史任务）
    const effectiveArchivedChats = new Set<string>([
      ...archivedChats,
      ...extractArchivedChatIdsFromToolCalls(loopRes.toolCalls),
      ...extractArchivedChatIdsFromToolCalls(finalToolCalls),
    ])
    const activeBoardById = new Map(board.activeTasks.map(t => [t.chatId, t]))
    const relatedById = new Map<string, HostAgentTaskRef>()
    const tryAddRelated = async (cid: string, fallbackRef?: HostAgentTaskRef): Promise<void> => {
      if (effectiveArchivedChats.has(cid) || relatedById.has(cid)) return
      const digest = activeBoardById.get(cid)
      if (digest !== undefined) {
        relatedById.set(cid, {
          chatId: digest.chatId,
          title: digest.title,
          projectPath: digest.projectPath,
          ...(digest.branch !== undefined ? { branch: digest.branch } : {}),
        })
        return
      }
      const ref = await deps.taskBridge.resolveTaskRef(cid, { activeOnly: true })
      if (ref !== null) relatedById.set(cid, fallbackRef ?? ref)
    }
    if (replyTo?.taskRef !== undefined) {
      await tryAddRelated(replyTo.taskRef.chatId, replyTo.taskRef)
    }
    for (const ev of triggerEvents ?? []) {
      if (ev.chatId !== undefined && ev.projectPath !== undefined) {
        await tryAddRelated(ev.chatId, {
          chatId: ev.chatId,
          title: ev.taskTitle ?? ev.chatId,
          projectPath: ev.projectPath,
          ...(ev.branch !== undefined ? { branch: ev.branch } : {}),
        })
      }
    }
    const candidateIds = new Set<string>([
      ...extractChatIdsFromToolCalls(loopRes.toolCalls),
      ...touchedConfirmations.keys(),
    ])
    for (const cid of candidateIds) {
      await tryAddRelated(cid)
    }
    const relatedTasks = [...relatedById.values()].slice(0, 16)
    const nowIso = deps.now().toISOString()
    const assistantEntry = deps.store.appendTranscriptEntry(meta, {
      at: nowIso,
      kind: 'assistant',
      text: finalText,
      ...(loopRes.tailReasoning !== undefined && loopRes.tailReasoning.length > 0
        ? { reasoning: loopRes.tailReasoning }
        : {}),
      ...(finalToolCalls.length > 0 ? { toolCalls: finalToolCalls } : {}),
      usage: loopRes.usage,
      origin,
      ...(relatedTasks.length > 0 ? { relatedTasks } : {}),
    })
    deps.clearCheckpoint?.(hostId, currentSeq)
    deps.emit(hostId, scope, { type: 'entry_appended', entry: assistantEntry })
    deps.clearFailedTurn?.(hostId)

    // 更新待确认 Task 状态机（绑定 reportSeq / 推进 replied -> resolved）
    if (!aborted) {
      await reconcileTurnConfirmations({
        confirmations: deps.confirmations,
        taskBridge: deps.taskBridge,
        origin,
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(triggerEvents !== undefined ? { triggerEvents } : {}),
        touchedConfirmations,
        archivedChats,
        wokenChats,
        reportSeq: assistantEntry.seq,
        nowIso,
      })
    }

    let finalStats = pruned.stats
    if (pruned.shouldAutoCompress && pruned.suggestedCompressRange !== undefined) {
      const allAfter = deps.store.readAllTranscript(hostId)
      const { startSeq, endSeq } = pruned.suggestedCompressRange
      const autoSummary = buildDeterministicSpanSummary(allAfter, startSeq, endSeq)
      const merged = mergeCompressionSpan(deps.store.readCompressions(hostId), {
        startSeq,
        endSeq,
        summary: autoSummary,
        createdAt: deps.now().toISOString(),
      })
      deps.store.writeCompressions(hostId, merged)
      finalStats = {
        ...finalStats,
        compressedSpans: merged.length,
        lastCompressedAt: deps.now().toISOString(),
      }
    }

    const latestMemory = deps.store.readMemory(hostId)
    const latestCompressions = deps.store.readCompressions(hostId)
    const latestDigests = deps.store.readArchiveDigests(hostId)
    finalStats = {
      ...finalStats,
      memoryBytes: Buffer.byteLength(latestMemory, 'utf8'),
      compressedSpans: latestCompressions.length,
      archiveDigestCount: latestDigests.length,
    }

    const updatedMeta = deps.store.updateMeta(scope, deps.now().toISOString(), cur => ({
      ...cur,
      compression: finalStats,
    }))

    deps.setTurnState(hostId, 'idle')
    deps.clearPendingSeq?.(hostId, currentSeq)
    deps.emit(hostId, scope, {
      type: 'turn_end',
      usage: loopRes.usage,
      ...(aborted ? { aborted: true } : {}),
    })
    const latestBoard = await deps.taskBridge.buildStateBoard(scope)
    deps.emit(hostId, scope, { type: 'state_board', board: latestBoard })
    deps.emit(hostId, scope, {
      type: 'summary_updated',
      summary: await deps.buildSummary(updatedMeta, latestBoard),
    })
    return {
      ok: !aborted,
      text: loopRes.text,
      ...(aborted ? { aborted: true } : {}),
    }
  } catch (error) {
    const shutdownReason = deps.getShutdownInterruptReason?.() ?? null
    if (shutdownReason !== null) {
      persistCheckpoint(shutdownReason)
      return await emitShutdownInterruptState({
        hostId,
        scope,
        meta,
        readMeta: id => deps.store.readMeta(id),
        buildSummary: m => deps.buildSummary(m),
        setTurnState: deps.setTurnState,
        emit: deps.emit,
      })
    }
    const message = error instanceof Error ? error.message : String(error)
    const errEntry = deps.store.appendTranscriptEntry(meta, {
      at: deps.now().toISOString(),
      kind: 'error',
      message: message.slice(0, 4000),
    })
    deps.clearCheckpoint?.(hostId, currentSeq)
    deps.setTurnState(hostId, 'error')
    deps.recordFailedTurn?.(hostId, {
      origin,
      payloadText,
      triggerSeq: currentSeq,
      errorSeq: errEntry.seq,
      sideEffects,
      at: errEntry.at,
    })
    deps.clearPendingSeq?.(hostId, currentSeq)
    deps.emit(hostId, scope, { type: 'entry_appended', entry: errEntry })
    deps.emit(hostId, scope, { type: 'error', message: message.slice(0, 4000) })
    deps.emit(hostId, scope, { type: 'turn_end', aborted: abortController.signal.aborted })
    const latestMeta = deps.store.readMeta(hostId) ?? meta
    deps.emit(hostId, scope, {
      type: 'summary_updated',
      summary: await deps.buildSummary(latestMeta),
    })
    return { ok: false, text: message, ...(abortController.signal.aborted ? { aborted: true } : {}) }
  } finally {
    parentSignal?.removeEventListener('abort', onParentAbort)
    deps.clearAbort(hostId, abortController)
    deps.clearRetryCancel?.(hostId, retryCancel)
    if (deps.getTurnState(hostId) === 'running') {
      deps.setTurnState(hostId, 'idle')
    }
  }
}
