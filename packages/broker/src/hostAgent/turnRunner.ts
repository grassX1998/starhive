import type {
  ChatAttachment, HostAgentModelSelection, HostAgentReplyContext, HostAgentScope,
  HostAgentStateBoard, HostAgentStreamEvent, HostAgentSummary, HostAgentTaskRef,
  HostAgentToolCallInfo, HostAgentTurnState,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute, SupportedHostLlmProtocol } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { errorMessageOf } from '../shared/retry.js'
import { buildHostReplyPreviewText, loadHostAttachmentsForTurn } from './attachments.js'
import { areTriggerEventsStale } from './attentionGate.js'
import type { HostPendingTurnRecord, HostTurnCheckpoint, HostTurnInterruptReason } from './checkpointStore.js'
import type { HierarchicalMemoryStore } from '../memory/index.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import { buildActorLayer0MemoryProjection, buildMemoryActor } from './memoryBridge.js'
import { buildPrunedLlmMessages, computeContextBudgets } from './contextPruner.js'
import { resolveCompressionLlmRoute, type LlmRouteResolver } from './compressionPolicy.js'
import { collectEventBatchTaintSources, resolveEventBatchAutoChainDepth } from './eventAutonomy.js'
import type { HostControlEvent } from './eventBus.js'
import type { HostLlmFetch } from './llmClient.js'
import { runHostAgentLoop } from './loop.js'
import { resolveHostAgentMaxSteps, resolveTurnFallbackText } from './loopGuards.js'
import { finalizeTurnCompression, recordHostCacheUsageAndAlert } from './turnCompression.js'
import { evaluatePostTurnCompressionPlan, tryApplyPreTurnShadowCompression, type PostTurnCompressionTask } from './postTurnController.js'
import { buildRecoveryTailPayload, emitShutdownInterruptState, mergeRecoveryPartialText, mergeRecoveryToolCalls } from './recovery.js'
import { composeImmutableTurnPayload, extractCompactLiveBoardSnapshot, extractStaticTopologyFromBoard, type CompactLiveBoardSnapshot } from './stateDelta.js'
import { buildLayer0SystemPrefix, type HostAgentBotContext } from './stateProjection.js'
import type { HostAgentMetaRecord, HostAgentStore } from './store.js'
import {
  computeContiguousCompressedEndSeq,
  deriveCalibrationModelKey,
  resolveAdaptiveSoftBudgetTokens,
  resolveEffectiveTokenCalibrationFactor,
} from './storeHelpers.js'
import { applyTtlGateToPruned, type ShadowPreSummaryTask } from './shadowSummary.js'
import type { HostTaskBridge } from './taskBridge.js'
import { HOST_TURN_RETRY_DELAYS_MS, isRetryableHostTurnError, type FailedHostTurnRecord } from './turnRetry.js'
import { resolveErrorWireFallback } from './toolContractGuard.js'
import { formatHostTurnErrorWithRouteHealth, getDefaultToolContractHealthTracker, recordHostTurnRetryHealth, type ToolContractRouteHealthTracker } from './toolContractHealth.js'
import { collectTurnRelatedTasks, reconcileTurnConfirmations } from './turnConfirmations.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import type { DelegatedCreatedTask, DelegatedTurnContext, HostSteerDrainResult, HostSteerSegment, HostTurnOrigin, LlmMessage, LlmStreamRequest, LlmStreamResponse, WireAttachmentRef } from './types.js'
import { buildReplyInjectionPrefix, closeWireTurnMessages, materializeWireTurns, normalizeCoveredSeqs, resolveLatestBaselineSnapshot, resolveNextWireEpoch, toStoredWireMessages } from './wireJournal.js'

export interface ExecuteHostTurnDeps {
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  confirmations: TaskConfirmationStore
  taskBridge: HostTaskBridge
  buildStateBoard?: (scope: HostAgentScope) => Promise<HostAgentStateBoard>
  resolveTrackedTaskRef?: (chatId: string) => HostAgentTaskRef | null
  listManagedProjects: () => string[]
  now: () => Date
  isStopped: () => boolean
  isDraining?: () => boolean
  getShutdownInterruptReason?: () => HostTurnInterruptReason | null
  saveCheckpoint?: (checkpoint: HostTurnCheckpoint) => void
  clearCheckpoint?: (hostId: string, currentSeq: number) => void
  deferPendingTurn?: (record: HostPendingTurnRecord) => void
  ensureMeta: (scope: HostAgentScope) => HostAgentMetaRecord
  resolveLlmRoute: LlmRouteResolver
  resolveDreamLlmRoute?: LlmRouteResolver
  buildToolsBackend: (hooks?: {
    onTaskConfirmationTouched?: (chatId: string, state: 'awaiting_confirmation' | 'resolved') => void
    onTaskArchived?: (chatId: string) => void
    onTaskSent?: (chatId: string) => void
    delegationContext?: DelegatedTurnContext
    onTaskCreated?: (task: DelegatedCreatedTask) => void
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
    routeProtocol: SupportedHostLlmProtocol,
  ) => HostSteerDrainResult | Promise<HostSteerDrainResult>
  registerAbort: (hostId: string, ctrl: AbortController) => void
  clearAbort: (hostId: string, ctrl: AbortController) => void
  /** 判断在途 event 轮次是否因对应的 task.decision_resolved 到达而被提前中止。 */
  isStaleEventAborted?: (ctrl: AbortController) => boolean
  fetchImpl?: HostLlmFetch
  botContext?: HostAgentBotContext
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  getProxyEnv?: () => Promise<Record<string, string>>
  /** 本轮「自动重试取消」控制器登记（用户切换模型时由 manager 触发）。 */
  registerRetryCancel?: (hostId: string, ctrl: AbortController) => void
  clearRetryCancel?: (hostId: string, ctrl: AbortController) => void
  /** 测试注入：轮次级重试退避序列（默认 HOST_TURN_RETRY_DELAYS_MS）与等待实现。 */
  retryDelaysMs?: readonly number[]
  retrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 彻底失败时持久化失败轮次（供手动重试按原 origin/载荷重放）；任一轮正常结束时清除。 */
  recordFailedTurn?: (hostId: string, record: FailedHostTurnRecord) => void
  clearFailedTurn?: (hostId: string) => void
  toolContractHealth?: ToolContractRouteHealthTracker
  /** 为 true 时将耗时的自动压缩任务交由调用方在 turnLocks 外可取消异步执行，避免 turn_end 后阻塞新轮次。 */
  deferPostTurnCompression?: boolean
  logger?: Logger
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
    /** 手动重试同一失败轮次时需一并排除的历次失败尝试条目 seq（partial assistant / error）。 */
    excludeFailedSeqs?: readonly number[]
    parentSignal?: AbortSignal
    resumeFrom?: HostTurnCheckpoint
    isRemoteDelegatedTurn?: boolean
    delegationContext?: DelegatedTurnContext
  },
): Promise<{ ok: boolean; text: string; aborted?: boolean; createdTasks?: DelegatedCreatedTask[]; postTurnCompression?: PostTurnCompressionTask; shadowPreSummary?: ShadowPreSummaryTask }> {
  const {
    hostId, scope, origin, payloadText, attachments, replyTo,
    triggerEvents, currentSeq, excludeFailedSeqs, parentSignal, resumeFrom, isRemoteDelegatedTurn, delegationContext,
  } = input
  const drainSteer = deps.drainSteerMessages
  if (deps.isStopped()) return { ok: false, text: 'HostAgentManager 已停止' }
  if (deps.isDraining?.() === true && parentSignal === undefined) {
    deps.deferPendingTurn?.({ hostId, scope, origin, currentSeq, payloadText, ...(attachments !== undefined && attachments.length > 0 ? { attachments: [...attachments] } : {}), enqueuedAt: deps.now().toISOString() })
    return { ok: false, text: 'Broker 正在重启/更新，消息已持久化并将在重启后自动执行' }
  }

  const meta = deps.ensureMeta(scope)
  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  if (!routeRes.ok) {
    const errEntry = deps.store.appendTranscriptEntry(meta, { at: deps.now().toISOString(), kind: 'error', message: routeRes.reason })
    deps.clearCheckpoint?.(hostId, currentSeq)
    deps.recordFailedTurn?.(hostId, { origin, payloadText, ...(attachments !== undefined && attachments.length > 0 ? { attachments: [...attachments] } : {}), triggerSeq: currentSeq, errorSeq: errEntry.seq, failedAttemptSeqs: [errEntry.seq], sideEffects: false, at: errEntry.at })
    deps.emit(hostId, scope, { type: 'entry_appended', entry: errEntry })
    deps.emit(hostId, scope, { type: 'error', message: routeRes.reason })
    return { ok: false, text: routeRes.reason }
  }

  const routeHealth = deps.toolContractHealth ?? getDefaultToolContractHealthTracker()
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
      hostId, scope, origin, currentSeq, payloadText,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments: [...attachments] } : {}),
      startedAt, interruptedAt: deps.now().toISOString(), reason,
      stepsCompleted: latestSteps, partialText: latestPartialText, toolCalls: latestToolCalls,
      hasExecutedMutation: latestMutation, resumeAttempt,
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
  const createdTasks: DelegatedCreatedTask[] = []
  const consumedSteerSeqs: number[] = []
  let latestBoardSnapshot: HostAgentStateBoard | undefined
  let wireCtx:
    | { tail: LlmMessage; attachmentRefs: WireAttachmentRef[]; snapshot: CompactLiveBoardSnapshot; isBaseline: boolean; epoch: number }
    | undefined
  const persistWire = (endSeq: number, at: string, extra: readonly LlmMessage[], fallback: string, prunedToolResults?: number): void => {
    if (wireCtx === undefined) return
    const coveredSeqs = normalizeCoveredSeqs([currentSeq, ...consumedSteerSeqs, endSeq])
    deps.store.appendWireTurn(hostId, {
      turnSeq: currentSeq, endSeq, ...(coveredSeqs !== undefined ? { coveredSeqs } : {}),
      ...(prunedToolResults !== undefined && prunedToolResults > 0 ? { prunedToolResults } : {}),
      epoch: wireCtx.epoch, at, isBaseline: wireCtx.isBaseline,
      messages: toStoredWireMessages(closeWireTurnMessages([wireCtx.tail, ...extra], fallback), wireCtx.attachmentRefs),
      boardSnapshot: wireCtx.snapshot,
    })
  }

  const fetchBoard = (): Promise<HostAgentStateBoard> =>
    deps.buildStateBoard ? deps.buildStateBoard(scope) : deps.taskBridge.buildStateBoard(scope)
  const finishStaleEventTurn = async (staleBoard: HostAgentStateBoard, abortedFlag?: boolean) => {
    deps.clearCheckpoint?.(hostId, currentSeq)
    deps.setTurnState(hostId, 'idle')
    deps.clearPendingSeq?.(hostId, currentSeq)
    deps.emit(hostId, scope, { type: 'turn_end', ...(abortedFlag ? { aborted: true } : {}) })
    deps.emit(hostId, scope, { type: 'state_board', board: staleBoard })
    deps.emit(hostId, scope, { type: 'summary_updated', summary: await deps.buildSummary(meta, staleBoard) })
    return { ok: true, text: '' }
  }

  try {
    deps.registerAbort(hostId, abortController)
    deps.registerRetryCancel?.(hostId, retryCancel)
    deps.setTurnState(hostId, 'running')
    persistCheckpoint('unexpected_exit')
    deps.emit(hostId, scope, { type: 'turn_start', origin })

    if (
      origin === 'event' &&
      triggerEvents?.some(
        ev => ev.source === 'task.error' && ev.deviceId === undefined && ev.chatId !== undefined,
      ) === true
    ) {
      deps.taskBridge.invalidateStateBoardCache()
    }
    const board = await fetchBoard()
    latestBoardSnapshot = board
    deps.emit(hostId, scope, { type: 'state_board', board })
    // 0-Token 竞态复核：事件排队/等待锁期间若 decision_needed 已被解决或全部触发事件已失效，直接跳过 LLM 调用
    if (origin === 'event' && areTriggerEventsStale(triggerEvents, board)) {
      return await finishStaleEventTurn(board)
    }

    const actor = buildMemoryActor({ ...(deps.botContext !== undefined ? { botContext: deps.botContext } : {}), listManagedProjects: deps.listManagedProjects })
    const memoryProjection = buildActorLayer0MemoryProjection(deps.memoryStore, actor)
    const digests = deps.store.readArchiveDigests(hostId)
    const contextStartSeq = meta.contextStartSeq ?? 0
    const compressions = deps.store.readCompressions(hostId).filter(s => s.startSeq > contextStartSeq)
    const skipCompressedSeq = computeContiguousCompressedEndSeq(compressions, contextStartSeq)
    const transcript = deps.store.readTranscriptSinceSeq(hostId, skipCompressedSeq)
    const toolsBackend = deps.buildToolsBackend({
      onTaskConfirmationTouched: (chatId, st) => touchedConfirmations.set(chatId, st),
      onTaskArchived: chatId => archivedChats.add(chatId),
      onTaskSent: chatId => wokenChats.add(chatId),
      ...(isRemoteDelegatedTurn === true && delegationContext !== undefined ? { delegationContext } : {}),
      onTaskCreated: task => { createdTasks.push(task) },
    })
    const deviceWorkspace = toolsBackend.getDeviceWorkspaceView?.()
    const pendingTriggers = toolsBackend.triggers?.listTriggers({ status: 'active', limit: 10 }).triggers
    const staticTopology = extractStaticTopologyFromBoard(board, deviceWorkspace)
    const systemPrefix = buildLayer0SystemPrefix({
      scope,
      memoryProjection,
      staticTopology,
      ...(deps.botContext !== undefined ? { botContext: deps.botContext } : {}),
    })
    const excludeSeqs = new Set<number>(deps.getPendingSeqs?.(hostId) ?? [])
    excludeSeqs.add(currentSeq)
    if (excludeFailedSeqs !== undefined) {
      for (const seq of excludeFailedSeqs) excludeSeqs.add(seq)
    }

    const rawWireTurns = deps.store.readWireJournal(hostId).filter(
      t => t.endSeq > skipCompressedSeq && t.endSeq > contextStartSeq && !excludeSeqs.has(t.turnSeq),
    )
    const { turns: materializedWireTurns, imageLimitExceeded } = await materializeWireTurns(rawWireTurns, routeRes.route.protocol)
    const compactSnapshot = extractCompactLiveBoardSnapshot(board, pendingTriggers)
    const prevSnapshot = resolveLatestBaselineSnapshot(rawWireTurns)
    const loadedAtt = await loadHostAttachmentsForTurn(attachments, routeRes.route.protocol)
    const replyInjection = replyTo !== undefined
      ? buildReplyInjectionPrefix({ readTranscriptEntryBySeq: seq => deps.store.readTranscriptEntryBySeq(hostId, seq), memoryStore: deps.memoryStore, replyTo, board })
      : ''
    const hasLoadedMedia = loadedAtt.images.length > 0 || loadedAtt.documents.length > 0 || loadedAtt.contextNotes.length > 0
    const trimmedPayload = payloadText.trim()
    const needsCompactEventTag =
      origin === 'event' && !trimmedPayload.startsWith('【后台聚合事件通知】')
    const effectivePayload = [
      needsCompactEventTag ? '【后台事件轮次】' : '',
      replyInjection,
      resumeFrom !== undefined ? buildRecoveryTailPayload(trimmedPayload, resumeFrom) : trimmedPayload,
      ...loadedAtt.contextNotes,
      trimmedPayload.length === 0 && hasLoadedMedia ? '（请结合附带附件分析并答复）' : '',
    ].filter(Boolean).join('\n\n')
    const composed = composeImmutableTurnPayload({ effectivePayload, snapshot: compactSnapshot, ...(prevSnapshot !== undefined ? { prevSnapshot } : {}) })
    const wireEpoch = resolveNextWireEpoch(rawWireTurns, composed.isBaseline)

    const tools = buildHostControlTools(scope, deps.store, toolsBackend, {
      ...(isRemoteDelegatedTurn === true ? { isRemoteDelegatedTurn: true } : {}),
      includeFlowTools: toolsBackend.executeFlowTool !== undefined,
      now: deps.now,
    })
    // 保持 user/event 工具 Schema 列表一致以稳住 Prompt Cache 前缀，仅重启恢复只读收尾时过滤 mutation
    const exposedToolSchemas = tools
      .filter(tool => !priorMutation || tool.resultKind !== 'mutation')
      .map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
    const baseBudgets = computeContextBudgets(routeRes.route.contextWindow)
    const hardBudgetTokens = baseBudgets.hardBudgetTokens
    const preDiagnostics = deps.store.readCacheDiagnostics(hostId)
    const softBudgetTokens = resolveAdaptiveSoftBudgetTokens(baseBudgets.softBudgetTokens, hardBudgetTokens, preDiagnostics)
    const modelKey = deriveCalibrationModelKey(routeRes.route.providerId, routeRes.route.model, routeRes.route.protocol)
    const preCalFactor = resolveEffectiveTokenCalibrationFactor(preDiagnostics, modelKey)

    const rawPruned = buildPrunedLlmMessages({
      systemPrefix, transcript, compressions,
      ...(materializedWireTurns.length > 0 ? { wireTurns: materializedWireTurns } : {}),
      ...(imageLimitExceeded ? { wireImageLimitExceeded: true } : {}),
      ...(meta.activeSpanStartSeq !== undefined && meta.activeSpanStartSeq > 0 ? { activeSpanStartSeq: meta.activeSpanStartSeq } : {}),
      excludeSeqs, liveTailMessage: composed.payload,
      ...(loadedAtt.images.length > 0 ? { liveTailImages: loadedAtt.images } : {}),
      ...(loadedAtt.documents.length > 0 ? { liveTailDocuments: loadedAtt.documents } : {}),
      ...(loadedAtt.wireAttachmentRefs.length > 0 ? { liveTailAttachmentRefs: loadedAtt.wireAttachmentRefs } : {}),
      tools: exposedToolSchemas, tokenCalibrationFactor: preCalFactor, softBudgetTokens, hardBudgetTokens,
      archiveDigestCount: digests.length, memoryBytes: Buffer.byteLength(memoryProjection, 'utf8'),
      ...(meta.compression.lastCompressedAt !== undefined ? { lastCompressedAt: meta.compression.lastCompressedAt } : {}),
    })
    const { pruned: gatedPruned, ttlDecision } = applyTtlGateToPruned({
      rawPruned, nowMs: deps.now().getTime(), diagnostics: preDiagnostics, softBudgetTokens, hardBudgetTokens,
      wireImageLimitExceeded: imageLimitExceeded, ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    })
    let pruned = gatedPruned; let effectiveIsBaseline = composed.isBaseline; let effectiveWireEpoch = wireEpoch; let effectiveLastCompressedAt = meta.compression.lastCompressedAt
    if (ttlDecision.allowAutoCompress && rawPruned.suggestedCompressRange !== undefined) {
      const preSwitch = tryApplyPreTurnShadowCompression({
        hostId, scope, store: deps.store, contextStartSeq, activeSpanStartSeq: meta.activeSpanStartSeq ?? 0, suggestedCompressRange: rawPruned.suggestedCompressRange,
        nowIso: deps.now().toISOString(), nowMs: deps.now().getTime(), systemPrefix, transcript, materializedWireTurns, excludeSeqs, effectivePayload, compactSnapshot,
        ...(loadedAtt.images.length > 0 ? { liveTailImages: loadedAtt.images } : {}), ...(loadedAtt.documents.length > 0 ? { liveTailDocuments: loadedAtt.documents } : {}), ...(loadedAtt.wireAttachmentRefs.length > 0 ? { liveTailAttachmentRefs: loadedAtt.wireAttachmentRefs } : {}),
        tools: exposedToolSchemas, tokenCalibrationFactor: preCalFactor, softBudgetTokens, hardBudgetTokens, archiveDigestCount: digests.length, memoryBytes: Buffer.byteLength(memoryProjection, 'utf8'), ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
      })
      if (preSwitch.applied) { pruned = preSwitch.pruned; effectiveIsBaseline = preSwitch.isBaseline; effectiveWireEpoch = preSwitch.wireEpoch; effectiveLastCompressedAt = preSwitch.lastCompressedAt }
    }
    const sentTail = pruned.messages[pruned.messages.length - 1]
    if (sentTail !== undefined) wireCtx = { tail: sentTail, attachmentRefs: loadedAtt.wireAttachmentRefs, snapshot: compactSnapshot, isBaseline: effectiveIsBaseline, epoch: effectiveWireEpoch }

    const writeToolNames = new Set(
      tools.filter(tool => tool.resultKind === 'mutation' || tool.resultKind === 'safe_mutation').map(t => t.name),
    )
    const shellProxy =
      deps.getProxyEnv !== undefined
        ? await deps.getProxyEnv().catch(() => ({} as Record<string, string>))
        : undefined
    const proxyEnv =
      shellProxy !== undefined && Object.keys(shellProxy).length > 0
        ? { ...shellProxy, ...process.env }
        : undefined
    let activeTriggerChainId: string | undefined
    let activeTriggerDepth: number | undefined
    if (triggerEvents !== undefined) {
      for (const ev of triggerEvents) {
        if (ev.triggerDepth !== undefined && (activeTriggerDepth === undefined || ev.triggerDepth >= activeTriggerDepth)) {
          activeTriggerDepth = ev.triggerDepth
          activeTriggerChainId = ev.triggerChainId
        }
      }
    }
    const activeTaintSources = origin === 'event' ? collectEventBatchTaintSources(triggerEvents) : []
    const activeAutoChainDepth = origin === 'event' ? resolveEventBatchAutoChainDepth(triggerEvents) : 0
    const loopRes = await runHostAgentLoop({
      hostId, scope, origin, maxSteps: resolveHostAgentMaxSteps(origin),
      route: routeRes.route,
      systemPrefix,
      initialMessages: pruned.messages,
      tools,
      signal: abortController.signal,
      currentSeq,
      ...(activeTriggerChainId !== undefined ? { triggerChainId: activeTriggerChainId } : {}),
      ...(activeTriggerDepth !== undefined ? { triggerDepth: activeTriggerDepth } : {}),
      ...(activeAutoChainDepth > 0 ? { autoChainDepth: activeAutoChainDepth } : {}),
      ...(activeTaintSources.length > 0 ? { taintSources: activeTaintSources } : {}),
      hardBudgetTokens,
      tokenCalibrationFactor: preCalFactor,
      ...(proxyEnv !== undefined ? { proxyEnv } : {}),
      ...(priorMutation ? { disallowMutationTools: true } : {}),
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.streamImpl !== undefined ? { streamImpl: deps.streamImpl } : {}),
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
      ...(origin === 'user' && !priorMutation && drainSteer !== undefined
        ? {
            drainSteerMessages: async (segment: HostSteerSegment) => {
              const res = await drainSteer(hostId, segment, routeRes.route.protocol)
              if (res.consumedSeqs !== undefined) consumedSteerSeqs.push(...res.consumedSeqs)
              return res
            },
          }
        : {}),
      retry: {
        delaysMs: deps.retryDelaysMs ?? HOST_TURN_RETRY_DELAYS_MS,
        isRetryable: isRetryableHostTurnError,
        cancelSignal: retryCancel.signal,
        ...(deps.retrySleep !== undefined ? { sleep: deps.retrySleep } : {}),
        onRetry: info => {
          recordHostTurnRetryHealth({ tracker: routeHealth, route: routeRes.route, nowMs: deps.now().getTime(), error: info.error, attempt: info.attempt, maxRetries: info.maxRetries, ...(deps.logger !== undefined ? { logger: deps.logger } : {}) })
          deps.emit(hostId, scope, {
            type: 'turn_retrying',
            attempt: info.attempt,
            maxRetries: info.maxRetries,
            delayMs: Math.round(info.delayMs),
            message: errorMessageOf(info.error).slice(0, 4000),
            discardChars: info.discardChars,
          })
        },
      },
      hooks: {
        onTextDelta: delta => deps.emit(hostId, scope, { type: 'text_delta', delta }),
        onReasoningDelta: delta => deps.emit(hostId, scope, { type: 'reasoning_delta', delta }),
        onToolStart: (callId, name, inputJson) => {
          if (writeToolNames.has(name)) sideEffects = true
          deps.emit(hostId, scope, { type: 'tool_start', callId, name, inputJson })
        },
        onToolEnd: (callId, name, outputText, isError, autoHandled) =>
          deps.emit(hostId, scope, {
            type: 'tool_end',
            callId,
            name,
            outputText,
            ...(isError ? { isError: true } : {}),
            ...(autoHandled === true ? { autoHandled: true } : {}),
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
      return await emitShutdownInterruptState({ hostId, scope, meta, usage: loopRes.usage, readMeta: id => deps.store.readMeta(id), buildSummary: m => deps.buildSummary(m), setTurnState: deps.setTurnState, emit: deps.emit })
    }

    // loop 返回后到 turn_end 之间用户点了停止：统一以信号为准。
    const aborted = loopRes.aborted || abortController.signal.aborted
    // 落盘/发送前二次竞态复核：推理期间若对应 decision_needed 已被解决或触发事件全部失效，静默丢弃过时催办。
    if (origin === 'event' && !latestMutation && triggerEvents !== undefined && triggerEvents.length > 0) {
      const staleAborted = deps.isStaleEventAborted?.(abortController) === true
      const postBoard = await fetchBoard()
      if (staleAborted || areTriggerEventsStale(triggerEvents, postBoard)) {
        return await finishStaleEventTurn(postBoard, staleAborted)
      }
    }
    const finalText =
      loopRes.tailText.length > 0
        ? loopRes.tailText
        : resolveTurnFallbackText(loopRes.stopKind, aborted)
    const entryStopKind = !aborted && loopRes.stopKind !== 'normal' ? loopRes.stopKind : undefined
    const finalToolCalls =
      loopRes.tailToolCalls.length === loopRes.toolCalls.length
        ? mergeRecoveryToolCalls(priorToolCalls, loopRes.tailToolCalls)
        : [...loopRes.tailToolCalls]

    // 确定性提取本轮活跃关联 Task 列表（排除本轮归档及已归档/关闭的历史任务）
    const relatedTasks = await collectTurnRelatedTasks({
      board,
      taskBridge: deps.taskBridge,
      ...(deps.resolveTrackedTaskRef !== undefined ? { resolveTrackedTaskRef: deps.resolveTrackedTaskRef } : {}),
      archivedChats,
      toolCalls: loopRes.toolCalls,
      extraToolCalls: finalToolCalls,
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(triggerEvents !== undefined ? { triggerEvents } : {}),
      touchedConfirmations,
    })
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
      ...(entryStopKind !== undefined ? { stopKind: entryStopKind, ...(loopRes.stopDetail !== undefined ? { stopDetail: loopRes.stopDetail } : {}) } : {}),
    })
    const { diagnostics: postDiagnostics } = recordHostCacheUsageAndAlert({
      hostId, scope, meta, store: deps.store, usage: loopRes.usage, routeProtocol: routeRes.route.protocol, at: nowIso, emit: deps.emit,
      ...(loopRes.calibrationSample !== undefined ? { calibrationSample: { ...loopRes.calibrationSample, modelKey } } : {}),
      ...(loopRes.step1CacheReadTokens !== undefined ? { step1CacheReadTokens: loopRes.step1CacheReadTokens } : {}),
      ...(loopRes.prunedToolResults !== undefined && loopRes.prunedToolResults > 0 ? { prunedToolResults: loopRes.prunedToolResults } : {}),
    })
    const postCalFactor = resolveEffectiveTokenCalibrationFactor(postDiagnostics, modelKey)
    const summaryRouteRes = resolveCompressionLlmRoute(
      { resolveLlmRoute: deps.resolveLlmRoute, ...(deps.resolveDreamLlmRoute !== undefined ? { resolveDreamLlmRoute: deps.resolveDreamLlmRoute } : {}) },
      meta.modelSelection,
    )
    const summaryRoute = summaryRouteRes.ok ? summaryRouteRes.route : routeRes.route
    persistWire(assistantEntry.seq, nowIso, loopRes.newMessages, finalText, loopRes.prunedToolResults)
    deps.clearCheckpoint?.(hostId, currentSeq)
    deps.emit(hostId, scope, { type: 'entry_appended', entry: assistantEntry })
    deps.clearFailedTurn?.(hostId)
    if (!aborted) routeHealth.recordHealthy(routeRes.route, deps.now().getTime(), { hadToolCalls: loopRes.toolCalls.length > 0 })

    // 更新待确认 Task 状态机（绑定 reportSeq / 推进 replied -> resolved）并立即刷新状态板，避免被长会话压缩阻塞
    if (!aborted) {
      await reconcileTurnConfirmations({
        confirmations: deps.confirmations, taskBridge: deps.taskBridge, origin,
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(triggerEvents !== undefined ? { triggerEvents } : {}),
        touchedConfirmations, archivedChats, wokenChats, reportSeq: assistantEntry.seq, nowIso,
      })
    }
    deps.taskBridge.invalidateStateBoardCache()
    const latestBoard = await fetchBoard()
    deps.emit(hostId, scope, { type: 'state_board', board: latestBoard })
    // 立即发布 turn_end（含 replyPreview）与空闲态，避免长会话语义压缩阻塞前台/后台通知与 FCM 唤醒
    deps.setTurnState(hostId, 'idle')
    deps.clearPendingSeq?.(hostId, currentSeq)
    const replyPreview = !aborted
      ? { seq: assistantEntry.seq, origin, text: buildHostReplyPreviewText(finalText) }
      : undefined
    deps.emit(hostId, scope, {
      type: 'turn_end',
      usage: loopRes.usage,
      ...(aborted ? { aborted: true } : {}),
      ...(replyPreview !== undefined ? { replyPreview } : {}),
    })
    const compressionCommon = { ...(deps.botContext !== undefined ? { botContext: deps.botContext } : {}), ...(proxyEnv !== undefined ? { proxyEnv } : {}), ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.streamImpl !== undefined ? { streamImpl: deps.streamImpl } : {}), ...(deps.logger !== undefined ? { logger: deps.logger } : {}) }
    const postPlan = await evaluatePostTurnCompressionPlan({
      hostId, scope, store: deps.store, memoryStore: deps.memoryStore, listManagedProjects: deps.listManagedProjects, latestBoard, route: routeRes.route, summaryRoute, contextStartSeq, exposedToolSchemas,
      baseSoftBudgetTokens: baseBudgets.softBudgetTokens, hardBudgetTokens, postDiagnostics, postCalFactor, fallbackPruned: pruned, ...(effectiveLastCompressedAt !== undefined ? { lastCompressedAt: effectiveLastCompressedAt } : {}), loopToolCalls: loopRes.toolCalls, aborted, now: deps.now, ...compressionCommon,
    })
    const compressionBaseInput = {
      hostId, scope, store: deps.store, memoryStore: deps.memoryStore, now: deps.now, listManagedProjects: deps.listManagedProjects, latestBoard,
      route: routeRes.route, summaryRoute, pruned: postPlan.pruned, exposedToolSchemas, softBudgetTokens: postPlan.softBudgetTokens, hardBudgetTokens,
      tokenCalibrationFactor: postCalFactor, priorMemory: memoryProjection, ...(effectiveLastCompressedAt !== undefined ? { priorLastCompressedAt: effectiveLastCompressedAt } : {}), loopToolCalls: loopRes.toolCalls, aborted, ...compressionCommon,
    }
    if (deps.deferPostTurnCompression === true && postPlan.shouldDeferAsync) {
      return {
        ok: !aborted, text: loopRes.text, ...(aborted ? { aborted: true } : {}), ...(createdTasks.length > 0 ? { createdTasks } : {}),
        postTurnCompression: { input: compressionBaseInput, expectedContextStartSeq: contextStartSeq, priority: postPlan.priority, emit: deps.emit, buildSummary: deps.buildSummary, ...(deps.logger !== undefined ? { logger: deps.logger } : {}) },
      }
    }
    let updatedMeta = deps.store.readMeta(hostId) ?? meta
    try {
      const finalStats = await finalizeTurnCompression({ ...compressionBaseInput, signal: abortController.signal })
      updatedMeta = deps.store.updateMeta(scope, deps.now().toISOString(), cur => ({ ...cur, compression: finalStats }))
    } catch (compressionError) {
      deps.logger?.warn?.(`hostAgent post-turn compression failed (${hostId}): ${errorMessageOf(compressionError)}`)
    }
    deps.emit(hostId, scope, { type: 'summary_updated', summary: await deps.buildSummary(updatedMeta, latestBoard) })
    return { ok: !aborted, text: loopRes.text, ...(aborted ? { aborted: true } : {}), ...(createdTasks.length > 0 ? { createdTasks } : {}), ...(postPlan.shadowPreSummary !== undefined ? { shadowPreSummary: postPlan.shadowPreSummary } : {}) }
  } catch (error) {
    const shutdownReason = deps.getShutdownInterruptReason?.() ?? null
    if (shutdownReason !== null) {
      persistCheckpoint(shutdownReason)
      return await emitShutdownInterruptState({ hostId, scope, meta, readMeta: id => deps.store.readMeta(id), buildSummary: m => deps.buildSummary(m), setTurnState: deps.setTurnState, emit: deps.emit })
    }
    if (origin === 'event' && deps.isStaleEventAborted?.(abortController) === true && !latestMutation) {
      const staleBoard = await fetchBoard().catch(() => latestBoardSnapshot)
      if (staleBoard !== undefined) return await finishStaleEventTurn(staleBoard, true)
    }
    const message = formatHostTurnErrorWithRouteHealth({
      tracker: routeHealth, route: routeRes.route, nowMs: deps.now().getTime(), error,
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    })
    const nowIso = deps.now().toISOString()
    // 若失败前已成功执行过工具调用，先落盘部分 assistant 记录以免已执行操作（如 create_task）在界面与后续上下文中隐身。
    let partialSeq: number | undefined
    if (latestToolCalls.length > 0) {
      const partialRelated = await collectTurnRelatedTasks({
        ...(latestBoardSnapshot !== undefined ? { board: latestBoardSnapshot } : {}),
        taskBridge: deps.taskBridge,
        ...(deps.resolveTrackedTaskRef !== undefined ? { resolveTrackedTaskRef: deps.resolveTrackedTaskRef } : {}),
        archivedChats,
        toolCalls: latestToolCalls,
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(triggerEvents !== undefined ? { triggerEvents } : {}),
        touchedConfirmations,
      }).catch(() => [])
      const partialEntry = deps.store.appendTranscriptEntry(meta, {
        at: nowIso,
        kind: 'assistant',
        text:
          latestPartialText.trim().length > 0
            ? latestPartialText
            : '（本轮中途出错，以上为已执行的操作）',
        toolCalls: latestToolCalls,
        origin,
        ...(partialRelated.length > 0 ? { relatedTasks: partialRelated } : {}),
      })
      partialSeq = partialEntry.seq
      deps.emit(hostId, scope, { type: 'entry_appended', entry: partialEntry })
    }
    const errEntry = deps.store.appendTranscriptEntry(meta, {
      at: nowIso,
      kind: 'error',
      message: message.slice(0, 4000),
      ...(sideEffects ? { sideEffects: true } : {}),
    })
    // 仅在尚未执行工具调用时落盘异常 wireTurn；已执行工具调用时跳过残缺 wireTurn，由 partialEntry 自然投影避免写操作失忆
    if (latestToolCalls.length === 0) {
      persistWire(errEntry.seq, nowIso, [], resolveErrorWireFallback(error, latestPartialText))
    }
    deps.clearCheckpoint?.(hostId, currentSeq)
    deps.setTurnState(hostId, 'error')
    deps.recordFailedTurn?.(hostId, {
      origin,
      payloadText,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments: [...attachments] } : {}),
      triggerSeq: currentSeq,
      errorSeq: errEntry.seq,
      failedAttemptSeqs: partialSeq !== undefined ? [partialSeq, errEntry.seq] : [errEntry.seq],
      sideEffects,
      at: errEntry.at,
    })
    deps.clearPendingSeq?.(hostId, currentSeq)
    deps.emit(hostId, scope, { type: 'entry_appended', entry: errEntry })
    deps.emit(hostId, scope, { type: 'error', message: message.slice(0, 4000) })
    deps.emit(hostId, scope, { type: 'turn_end', aborted: abortController.signal.aborted })
    deps.taskBridge.invalidateStateBoardCache()
    const errorBoard = await fetchBoard().catch(() => latestBoardSnapshot)
    if (errorBoard !== undefined) deps.emit(hostId, scope, { type: 'state_board', board: errorBoard })
    const latestMeta = deps.store.readMeta(hostId) ?? meta
    deps.emit(hostId, scope, { type: 'summary_updated', summary: await deps.buildSummary(latestMeta, errorBoard) })
    return {
      ok: false,
      text: message,
      ...(abortController.signal.aborted ? { aborted: true } : {}),
      ...(createdTasks.length > 0 ? { createdTasks } : {}),
    }
  } finally {
    parentSignal?.removeEventListener('abort', onParentAbort)
    deps.clearAbort(hostId, abortController)
    deps.clearRetryCancel?.(hostId, retryCancel)
    if (deps.getTurnState(hostId) === 'running') {
      deps.setTurnState(hostId, 'idle')
    }
  }
}
