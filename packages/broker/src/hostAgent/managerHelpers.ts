import {
  isTaskOwnedByBot, shouldTaskWakeBot, summarizeBotBoardCounts, type BotTaskOwnershipFilter, type BrokerEvtBody, type ChatAttachment, type ChatSummaryChangeTracker, type CronJob, type HostAgentClearResponse, type HostAgentCompressResponse, type HostAgentConfigureResponse, type HostAgentLastAssistantReply, type HostAgentModelSelection, type HostAgentReplyContext, type HostAgentScope, type HostAgentStateBoard, type HostAgentStreamEvent, type HostAgentSummary, type HostAgentTurnState, type TaskRemoteStatus,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute, SupportedHostLlmProtocol } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import type { HierarchicalMemoryStore } from '../memory/index.js'
import type { ScmManager } from '../scm/manager.js'
import { FindingDedupeStore } from '../telemetry/findingDedupeStore.js'
import { captureHostTranscriptDigest } from '../telemetry/sessionDigest.js'
import { reconcileTelemetryTriageOnTaskCompleted } from '../telemetry/triageVerdict.js'
import { buildHostPreviewText, buildHostReplyPreviewText, loadHostAttachmentsForTurn } from './attachments.js'
import { evaluateEventBatchAttentionGate } from './attentionGate.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import { syncSubtaskEventToHosts } from './decisionSync.js'
import { formatEventBatchForPrompt } from './eventAutonomy.js'
import { formatEventBatchSummary, type HostControlEvent, type HostEventBatch } from './eventBus.js'
import type { HostLlmFetch } from './llmClient.js'
import { HOST_STEER_PREFIX, type DrainedSteerEntry } from './queueOrchestrator.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import type { HostAgentBotContext } from './stateProjection.js'
import type { HostAgentMetaRecord, HostAgentStore } from './store.js'
import {
  DEVICE_HOST_ID,
  DEVICE_HOST_SCOPE,
  summarizeHostCacheDiagnostics,
} from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import { clearDeviceHostContextImpl, compressDeviceHostContextImpl } from './turnCompression.js'
import type {
  HostSteerDrainResult,
  HostSteerSegment,
  LlmImageBlock,
  LlmStreamRequest,
  LlmStreamResponse,
  LlmToolDefinition,
} from './types.js'

export interface ManagerHelperDeps {
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  confirmations: TaskConfirmationStore
  taskBridge: HostTaskBridge
  remote?: HostRemoteCoordinator
  buildStateBoard?: (scope: HostAgentScope, projectFilter?: string) => Promise<HostAgentStateBoard>
  ensureMeta: () => HostAgentMetaRecord
  listManagedProjects: () => string[]
  listCrons: () => CronJob[]
  resolveLlmRoute: (
    sel?: HostAgentMetaRecord['modelSelection'],
  ) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  getTurnState: (hostId: string) => HostAgentTurnState | undefined
  now: () => Date
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  buildSummary: (
    meta: HostAgentMetaRecord,
    existingBoard?: HostAgentStateBoard,
    projectFilter?: string,
  ) => Promise<HostAgentSummary>
  broadcastDeviceState: () => Promise<void>
  listToolSchemas?: () => readonly LlmToolDefinition[]
  botContext?: HostAgentBotContext
  isMissionStageTask?: (chatId: string) => boolean
  getProxyEnv?: () => Promise<Record<string, string>>
  getScm?: () => ScmManager | null | undefined
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}

export async function buildDeviceHostSummary(
  deps: Pick<ManagerHelperDeps, 'store' | 'taskBridge' | 'buildStateBoard' | 'resolveLlmRoute' | 'getTurnState'>,
  meta: HostAgentMetaRecord,
  existingBoard?: HostAgentStateBoard,
  projectFilter?: string,
): Promise<HostAgentSummary> {
  const board =
    existingBoard ??
    (await (deps.buildStateBoard
      ? deps.buildStateBoard(DEVICE_HOST_SCOPE, projectFilter)
      : deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE, projectFilter)))
  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  const contextStartSeq = meta.contextStartSeq ?? 0
  const tailEntries = deps.store.readTranscriptPage(meta.hostId, { limit: 8, minAfterSeq: contextStartSeq }).entries
  const tailEntry = tailEntries[tailEntries.length - 1]
  let latestAssistant = tailEntries.findLast(entry => entry.kind === 'assistant')
  if (latestAssistant === undefined && typeof deps.store.readLatestAssistantEntry === 'function') {
    latestAssistant = deps.store.readLatestAssistantEntry(meta.hostId, contextStartSeq) ?? undefined
  }
  const lastAssistantReply: HostAgentLastAssistantReply | undefined =
    latestAssistant !== undefined
      ? { seq: latestAssistant.seq, origin: latestAssistant.origin, preview: buildHostReplyPreviewText(latestAssistant.text) }
      : undefined
  const previewText = buildHostPreviewText(board, tailEntry)
  const cacheDiagnostics = summarizeHostCacheDiagnostics(
    deps.store.readCacheDiagnostics(meta.hostId),
  )
  const counts = summarizeBotBoardCounts({
    tasks: board.activeTasks,
    decisions: board.pendingDecisions,
    confirmations: board.pendingTaskConfirmations ?? [],
  })
  return {
    hostId: meta.hostId,
    scope: DEVICE_HOST_SCOPE,
    title: meta.title,
    turnState: deps.getTurnState(meta.hostId) ?? 'idle',
    modelSelection: meta.modelSelection,
    ...(routeRes.ok
      ? { resolvedProviderId: routeRes.route.providerId, resolvedModel: routeRes.route.model }
      : {}),
    ...counts,
    enabledCronsCount: board.enabledCronsCount,
    singleHostMode: true,
    compression: meta.compression,
    ...(cacheDiagnostics !== undefined ? { cacheDiagnostics } : {}),
    lastSeq: meta.lastSeq,
    ...(contextStartSeq > 0 ? { contextStartSeq } : {}),
    ...(previewText !== undefined ? { previewText } : {}),
    ...(lastAssistantReply !== undefined ? { lastAssistantReply } : {}),
    updatedAt: meta.updatedAt,
  }
}

export async function configureDeviceHost(
  deps: Pick<ManagerHelperDeps, 'store' | 'memoryStore' | 'now' | 'emit' | 'buildSummary' | 'botContext'>,
  input: {
    effectiveMemTarget: HostAgentScope
    modelSelection?: HostAgentModelSelection
    memory?: string
  },
): Promise<HostAgentConfigureResponse> {
  const nowIso = deps.now().toISOString()
  let memoryBytes: number | undefined
  if (input.memory !== undefined) {
    const trimmed = input.memory.trim()
    const targetRef = input.effectiveMemTarget.kind === 'project' ? ({ kind: 'project', projectPath: input.effectiveMemTarget.projectPath } as const)
      : deps.botContext !== undefined ? ({ kind: 'bot', botId: deps.botContext.id } as const) : ({ kind: 'global' } as const)
    if (trimmed.length === 0) deps.memoryStore.forgetByMatch(targetRef, { slug: 'legacy-notes' })
    else {
      const summary = trimmed.split(/\r?\n/).map(l => l.replace(/^#+\s*|^[-*+]\s+/, '').trim()).find(Boolean)?.slice(0, 120) ?? '显式配置的长期规则与偏好'
      deps.memoryStore.upsertTopic(targetRef, { slug: 'legacy-notes', title: targetRef.kind === 'project' ? '项目长期记忆' : targetRef.kind === 'bot' ? 'Bot 长期记忆' : '全局长期记忆', summary, origin: 'explicit', confidence: 0.95, body: trimmed })
    }
    if (targetRef.kind !== 'project') memoryBytes = Buffer.byteLength(deps.memoryStore.readIndex(targetRef), 'utf8')
  }
  const updated = deps.store.updateMeta(DEVICE_HOST_SCOPE, nowIso, current => ({
    ...current,
    ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
    ...(memoryBytes !== undefined
      ? { compression: { ...current.compression, memoryBytes } }
      : {}),
  }))
  const summary = await deps.buildSummary(updated)
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'summary_updated', summary })
  return { summary }
}

export async function waitWithTimeout(promise: Promise<unknown>, maxWaitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, maxWaitMs)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export function compressDeviceHostContext(
  deps: ManagerHelperDeps,
): Promise<HostAgentCompressResponse> {
  return compressDeviceHostContextImpl(deps)
}

export function clearDeviceHostContext(
  deps: ManagerHelperDeps,
): Promise<HostAgentClearResponse> {
  return clearDeviceHostContextImpl(deps)
}

export async function processDeviceEventBatch(
  deps: Pick<
    ManagerHelperDeps,
    'store' | 'confirmations' | 'taskBridge' | 'buildStateBoard' | 'resolveLlmRoute' | 'now' | 'emit' | 'buildSummary' | 'isMissionStageTask'
  > & {
    ensureMeta: () => HostAgentMetaRecord
    addPendingSeq: (hostId: string, seq: number) => void
    logger?: Logger
    runEventTurn: (input: {
      payloadText: string
      currentSeq: number
      triggerEvents: readonly HostControlEvent[]
    }) => Promise<void>
  },
  batch: HostEventBatch,
  suppressedOnly = false,
): Promise<{ wokeTurn: boolean; autoArchivedCount: number }> {
  const meta = deps.ensureMeta()
  if (
    batch.events.some(
      ev => ev.source === 'task.error' && ev.deviceId === undefined && ev.chatId !== undefined,
    )
  ) {
    deps.taskBridge.invalidateStateBoardCache()
  }
  const fetchBoard = (): Promise<HostAgentStateBoard> =>
    deps.buildStateBoard
      ? deps.buildStateBoard(DEVICE_HOST_SCOPE)
      : deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE)
  let board = await fetchBoard()
  if (suppressedOnly) {
    deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'state_board', board })
    deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
      type: 'summary_updated',
      summary: await deps.buildSummary(meta, board),
    })
    return { wokeTurn: false, autoArchivedCount: 0 }
  }

  let effectiveEvents = batch.events
  if (!batch.circuitBrokenOnly) {
    const gate = await evaluateEventBatchAttentionGate(
      batch.events,
      board,
      async ev => {
        if (ev.chatId === undefined) return { archived: false }
        const res = await deps.taskBridge.archiveTask(ev.chatId, DEVICE_HOST_SCOPE, false, 'event')
        if (!res.ok) return { archived: false }
        const at = deps.now().toISOString()
        deps.confirmations.resolve(ev.chatId, at)
        const label = `任务「${ev.taskTitle ?? ev.chatId}」(${ev.chatId})`
        const isAutoRepair =
          ev.autoRepairFlowId !== undefined && ev.autoRepairFlowId.trim().length > 0
        const prPart = ev.prNumber !== undefined ? ` PR#${String(ev.prNumber)}` : ''
        deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
          at,
          kind: 'task',
          refId: ev.chatId,
          line: isAutoRepair
            ? `[自愈完成] ${label}${prPart} 已自动合并并安全归档（flow: ${ev.autoRepairFlowId}）`
            : `PR 已合并，自动安全归档${label}`,
          ...(res.projectPath !== undefined ? { projectPath: res.projectPath } : {}),
        })
        const silent = isAutoRepair
          ? ev.notifyOn === 'silent'
          : ev.notifyOn === 'silent' || ev.silentAutoArchive === true || deps.isMissionStageTask?.(ev.chatId) === true
        return {
          archived: true,
          silent,
          summary: isAutoRepair
            ? `[自愈完成] ${label}${prPart} 已自动合并并由系统安全归档回收 Worktree（flow: ${ev.autoRepairFlowId}，无需再次调用 archive_task）`
            : silent
              ? `${label} PR 已合并，已由 0-Token 规则自动安全归档回收 Worktree`
              : `${label} PR 已合并，已由系统自动安全归档回收 Worktree（无需再次调用 archive_task）`,
        }
      },
      {
        isLocalTaskActive: async chatId => (await deps.taskBridge.resolveTaskRef(chatId, { activeOnly: true })) !== null,
        onSuppressed: (ev, reason) => {
          if (ev.source === 'task.error') deps.logger?.info('hostAgent.orphan_task_error_suppressed', { chatId: ev.chatId, reason })
        },
      },
    )
    if (gate.autoArchivedSummaries.length > 0) board = await fetchBoard()
    if (gate.wakeEvents.length === 0) {
      if (gate.autoArchivedSummaries.length > 0) {
        const entry = deps.store.appendTranscriptEntry(meta, {
          at: deps.now().toISOString(), kind: 'system_event', source: 'task.pr_merged',
          summary: gate.autoArchivedSummaries.join('\n'),
        })
        deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
      }
      deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'state_board', board })
      deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'summary_updated', summary: await deps.buildSummary(meta, board) })
      return { wokeTurn: false, autoArchivedCount: gate.autoArchivedSummaries.length }
    }
    effectiveEvents = gate.wakeEvents
  }

  const summaryText = formatEventBatchSummary(effectiveEvents)
  const first = effectiveEvents[0]
  const entry = deps.store.appendTranscriptEntry(meta, {
    at: deps.now().toISOString(),
    kind: 'system_event',
    source: first?.source ?? 'system',
    summary: effectiveEvents.length === 1 && first !== undefined ? first.summary : summaryText,
    ...(effectiveEvents.length === 1 && first?.projectPath !== undefined ? { projectPath: first.projectPath } : {}),
    ...(effectiveEvents.length === 1 && first?.chatId !== undefined ? { chatId: first.chatId } : {}),
    ...(effectiveEvents.length === 1 && first?.deviceId !== undefined ? { deviceId: first.deviceId } : {}),
    ...(effectiveEvents.length === 1 && first?.deviceHostname !== undefined ? { deviceHostname: first.deviceHostname } : {}),
  })
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'state_board', board })

  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  if (batch.circuitBrokenOnly || !routeRes.ok) {
    deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
      type: 'summary_updated',
      summary: await deps.buildSummary(meta, board),
    })
    return { wokeTurn: false, autoArchivedCount: 0 }
  }
  deps.addPendingSeq(DEVICE_HOST_ID, entry.seq)
  const formattedPrompt = formatEventBatchForPrompt(effectiveEvents)
  const hasAutoArchived = effectiveEvents.some(ev => ev.autoArchived === true)
  const hasTaint = formattedPrompt.taintSources.length > 0
  const guidanceParts: string[] = []
  if (hasAutoArchived) {
    guidanceParts.push(
      '上述已标注「自动安全归档回收」的任务已完成 Worktree 回收，无需再次调用 archive_task，请直接向用户汇报合并结果与子任务最终产出（如需细节可调用 get_task_detail 查看）。',
    )
  } else {
    guidanceParts.push('请按系统准则结合实时状态板处理（必要时归档已合并任务或显式登记待确认）。')
  }
  if (hasTaint) {
    guidanceParts.push(
      `注意：本批事件包含外部不可信/CI 失败污点来源（${formattedPrompt.taintSources.join(', ')}），已禁用 L0 后台自动派发与长期记忆写入，请将建议动作放入「待你拍板」。`,
    )
  }
  guidanceParts.push('回复请明确分为「后台已自动处理」与「待你拍板」两块。')
  await deps.runEventTurn({
    payloadText: `【后台聚合事件通知】\n${formattedPrompt.text}\n\n${guidanceParts.join('\n')}`,
    currentSeq: entry.seq,
    triggerEvents: effectiveEvents,
  })
  return { wokeTurn: true, autoArchivedCount: 0 }
}

export function forwardChatEventToDeviceHost(
  deps: {
    brokerRoot: string
    store: HostAgentStore
    confirmations: TaskConfirmationStore
    taskBridge: HostTaskBridge
    dedupeStore?: FindingDedupeStore
    logger?: Logger
    summaryTracker?: ChatSummaryChangeTracker
    botOwnership?: BotTaskOwnershipFilter
    isIgnoredChat?: (chatId: string) => boolean
    isManagedProject: (projectPath: string) => boolean
    ensureMeta: () => HostAgentMetaRecord
    now: () => Date
    emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
    broadcastDeviceState: () => Promise<void>
    publishControlEvent: (ev: HostControlEvent) => void
    onDecisionResolved?: (info: { chatId: string; requestId?: string }) => void
  },
  body: BrokerEvtBody<'chat.event'>,
): void {
  void syncSubtaskEventToHosts(deps.brokerRoot, body, {
    ...(deps.isIgnoredChat !== undefined ? { isIgnoredChat: deps.isIgnoredChat } : {}),
    ...(deps.summaryTracker !== undefined ? { summaryTracker: deps.summaryTracker } : {}),
    ...(deps.botOwnership !== undefined ? { botOwnership: deps.botOwnership } : {}),
    isManagedProject: deps.isManagedProject,
    resolveConfirmation: chatId => { deps.confirmations.resolve(chatId, deps.now().toISOString()) },
    clearStaleReview: chatId => { deps.confirmations.resolveIfCategory(chatId, ['review_result', 'pr_merge'], deps.now().toISOString()) },
    recordResolution: info => {
      const entry = deps.store.appendTranscriptEntry(deps.ensureMeta(), {
        at: deps.now().toISOString(), kind: 'system_event', source: 'task.decision_resolved',
        summary: info.summary, projectPath: info.projectPath, chatId: info.chatId,
      })
      deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
      deps.onDecisionResolved?.({ chatId: info.chatId, ...(info.requestId !== undefined ? { requestId: info.requestId } : {}) })
    },
    broadcastState: deps.broadcastDeviceState,
  }).catch(() => undefined)
  void deps.taskBridge
    .translateChatEvent(body)
    .then(async ev => {
      if (ev === null || (ev.projectPath !== undefined && !deps.isManagedProject(ev.projectPath))) return
      if (deps.botOwnership !== undefined && ev.deviceId === undefined) {
        if (!isTaskOwnedByBot(ev.orchestrator, deps.botOwnership)) return
        if (!shouldTaskWakeBot(ev.orchestrator, deps.botOwnership)) {
          deps.publishControlEvent({ ...ev, triggerOnly: true })
          void deps.broadcastDeviceState().catch(() => undefined)
          return
        }
      }
      if (ev.source === 'task.completed' && ev.chatId !== undefined) {
        const triage = await reconcileTelemetryTriageOnTaskCompleted({
          brokerRoot: deps.brokerRoot, chatId: ev.chatId, taskBridge: deps.taskBridge, confirmations: deps.confirmations,
          dedupeStore: deps.dedupeStore ?? new FindingDedupeStore(deps.brokerRoot), nowIso: deps.now().toISOString(),
          ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
        })
        if (triage.handled) {
          deps.taskBridge.invalidateStateBoardCache()
          void deps.broadcastDeviceState().catch(() => undefined)
          if (triage.suppressControlEvent) return
        }
      }
      deps.publishControlEvent(ev)
    })
    .catch(() => undefined)
}

export function forwardRemoteStatusToDeviceHost(
  deps: {
    taskBridge: HostTaskBridge
    confirmations?: TaskConfirmationStore
    botOwnership?: BotTaskOwnershipFilter
    now?: () => Date
    isManagedProject: (projectPath: string) => boolean
    broadcastDeviceState: () => Promise<void>
    publishControlEvent: (ev: HostControlEvent) => void
    onCronEventTrigger?: (kind: 'ci_failed' | 'task_merged', scope: HostAgentScope) => void
  },
  chatId: string,
  status: TaskRemoteStatus,
): void {
  void deps.taskBridge
    .inspectRemoteStatus(chatId, status)
    .then(res => {
      if (res.projectPath !== undefined && !deps.isManagedProject(res.projectPath)) return
      const deliveryRecovered =
        status.pr?.state === 'merged' || status.delivery?.phase === 'watching' || status.delivery?.phase === 'merging' || status.delivery?.phase === 'merged'
      const clearedStalePrMerge =
        deliveryRecovered && deps.confirmations !== undefined
          ? deps.confirmations.resolveIfCategory(chatId, ['pr_merge'], (deps.now ?? (() => new Date()))().toISOString())
          : false
      if (res.boardChanged || clearedStalePrMerge) {
        if (clearedStalePrMerge) deps.taskBridge.invalidateStateBoardCache()
        void deps.broadcastDeviceState().catch(() => undefined)
      }
      const ev = res.event
      if (ev === null) return
      let effectiveEv = ev
      if (deps.botOwnership !== undefined && ev.deviceId === undefined) {
        if (!isTaskOwnedByBot(ev.orchestrator, deps.botOwnership)) return
        if (!shouldTaskWakeBot(ev.orchestrator, deps.botOwnership)) {
          effectiveEv = { ...ev, triggerOnly: true }
          if (!res.boardChanged && !clearedStalePrMerge) void deps.broadcastDeviceState().catch(() => undefined)
        }
      }
      deps.publishControlEvent(effectiveEv)
      const triggerScope: HostAgentScope =
        ev.projectPath !== undefined ? { kind: 'project', projectPath: ev.projectPath } : DEVICE_HOST_SCOPE
      if (ev.source === 'task.ci_failed') deps.onCronEventTrigger?.('ci_failed', triggerScope)
      else if (ev.source === 'task.pr_merged') deps.onCronEventTrigger?.('task_merged', triggerScope)
    })
    .catch(() => undefined)
}

/** 队列出队 / 插话排水时同步落用户条目（不登记 pendingSeq），支持附件与引用回复。 */
export function appendDeviceQueueUserEntry(
  deps: {
    ensureMeta: () => HostAgentMetaRecord
    store: HostAgentStore
    confirmations: TaskConfirmationStore
    taskBridge: HostTaskBridge
    now: () => Date
    emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
    broadcastDeviceState: () => Promise<void>
  },
  text: string,
  attachments?: readonly ChatAttachment[],
  replyTo?: HostAgentReplyContext,
  broadcastReplied = true,
): number {
  const meta = deps.ensureMeta()
  const nowIso = deps.now().toISOString()
  const entry = deps.store.appendTranscriptEntry(meta, {
    at: nowIso,
    kind: 'user',
    text,
    ...(attachments !== undefined && attachments.length > 0 ? { attachments: [...attachments] } : {}),
    ...(replyTo !== undefined ? { replyTo } : {}),
  })
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
  if (replyTo?.taskRef !== undefined) {
    deps.confirmations.markReplied(replyTo.taskRef.chatId, entry.seq, nowIso)
    deps.taskBridge.invalidateStateBoardCache()
    if (broadcastReplied) void deps.broadcastDeviceState()
  }
  return entry.seq
}

/** 插话边界处把已产生的助手输出段（文本 / 思考 / 工具调用）落盘为独立 assistant 条目。 */
export function appendDeviceAssistantSegment(
  deps: {
    ensureMeta: () => HostAgentMetaRecord
    store: HostAgentStore
    now: () => Date
    emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  },
  segment: HostSteerSegment,
): void {
  const meta = deps.ensureMeta()
  const entry = deps.store.appendTranscriptEntry(meta, {
    at: deps.now().toISOString(),
    kind: 'assistant',
    text: segment.text,
    ...(segment.reasoning !== undefined && segment.reasoning.length > 0
      ? { reasoning: segment.reasoning }
      : {}),
    ...(segment.toolCalls.length > 0 ? { toolCalls: [...segment.toolCalls] } : {}),
    origin: 'user',
  })
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
}

/** 把排水出的插话条目组装为可注入 LLM 的文本、多模态块与轻量附件引用。 */
export async function buildDrainedSteerResult(
  drained: { entries: readonly DrainedSteerEntry[]; segmented: boolean },
  routeProtocol: SupportedHostLlmProtocol = 'openai-chat',
): Promise<HostSteerDrainResult> {
  const texts: string[] = []
  let imagesByIndex: Map<number, readonly LlmImageBlock[]> | undefined
  let documentsByIndex: Map<number, readonly import('./types.js').LlmDocumentBlock[]> | undefined
  let attachmentRefsByIndex: Map<number, readonly import('./types.js').WireAttachmentRef[]> | undefined
  for (let i = 0; i < drained.entries.length; i += 1) {
    const entry = drained.entries[i]!
    const parts: string[] = []
    if (entry.replyTo !== undefined) {
      const refPart = entry.replyTo.taskRef !== undefined ? `（关联任务 chatId=${entry.replyTo.taskRef.chatId}「${entry.replyTo.taskRef.title}」）` : ''
      const lead = entry.replyTo.replyToSeq !== undefined ? `引用回复 #${entry.replyTo.replyToSeq}` : '引用任务'
      parts.push(`【${lead}${refPart}】> ${entry.replyTo.quotedExcerpt}`)
    }
    if (entry.text.length > 0) parts.push(entry.text)
    if (entry.attachments !== undefined && entry.attachments.length > 0) {
      const loaded = await loadHostAttachmentsForTurn(entry.attachments, routeProtocol)
      if (loaded.images.length > 0) (imagesByIndex ??= new Map()).set(i, loaded.images)
      if (loaded.documents.length > 0) (documentsByIndex ??= new Map()).set(i, loaded.documents)
      if (loaded.wireAttachmentRefs.length > 0) (attachmentRefsByIndex ??= new Map()).set(i, loaded.wireAttachmentRefs)
      if (loaded.contextNotes.length > 0) parts.push(...loaded.contextNotes)
      if (entry.text.trim().length === 0 && (loaded.images.length > 0 || loaded.documents.length > 0 || loaded.contextNotes.length > 0)) {
        parts.push('（请结合附带附件分析并答复）')
      }
    }
    texts.push(`${HOST_STEER_PREFIX}${parts.join('\n')}`)
  }
  return {
    texts,
    ...(imagesByIndex !== undefined ? { imagesByIndex } : {}),
    ...(documentsByIndex !== undefined ? { documentsByIndex } : {}),
    ...(attachmentRefsByIndex !== undefined ? { attachmentRefsByIndex } : {}),
    segmented: drained.segmented,
  }
}

export interface ExternalAutoArchivedTaskInput {
  chatId: string
  taskTitle?: string
  projectPath: string
  at: string
  digestLine: string
  eventSummary: string
  /** 可选：同步标记已解绑/已联动归档的关联任务（如监护 Plan Task）待确认态为 resolved。 */
  alsoResolveChatIds?: readonly string[]
}

/**
 * 写入外部 0-Token 自动回收器（如 MissionAutoRecycler）的归档留痕：
 * - 追加 `archiveDigest`（`autoArchived: true`）以供右侧「最近自动回收（24h）」回溯；
 * - 追加 `task.auto_archived` 系统动态条并刷新状态板与摘要，不唤醒 LLM。
 */
export async function recordExternalAutoArchivedTask(
  deps: {
    store: HostAgentStore
    confirmations: TaskConfirmationStore
    ensureMeta: () => HostAgentMetaRecord
    buildStateBoard: (scope: HostAgentScope) => Promise<HostAgentStateBoard>
    buildSummary: (meta: HostAgentMetaRecord, board: HostAgentStateBoard) => Promise<HostAgentSummary>
    emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
    invalidateStateBoardCache: () => void
    onAutoArchived?: (chatId: string) => void
  },
  input: ExternalAutoArchivedTaskInput,
): Promise<void> {
  deps.confirmations.resolve(input.chatId, input.at)
  for (const extraChatId of input.alsoResolveChatIds ?? []) {
    deps.confirmations.resolve(extraChatId, input.at)
  }
  deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
    at: input.at,
    kind: 'task',
    refId: input.chatId,
    line: input.digestLine,
    projectPath: input.projectPath,
    ...(input.taskTitle !== undefined ? { taskTitle: input.taskTitle } : {}),
    autoArchived: true,
  })
  const hostMeta = deps.ensureMeta()
  const entry = deps.store.appendTranscriptEntry(hostMeta, {
    at: input.at,
    kind: 'system_event',
    source: 'task.auto_archived',
    summary: input.eventSummary,
    projectPath: input.projectPath,
    chatId: input.chatId,
  })
  deps.invalidateStateBoardCache()
  const board = await deps.buildStateBoard(DEVICE_HOST_SCOPE)
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'state_board', board })
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
    type: 'summary_updated',
    summary: await deps.buildSummary(hostMeta, board),
  })
  deps.onAutoArchived?.(input.chatId)
}

export function captureHostTranscriptBestEffort(input: {
  brokerRoot: string
  hostDir: string
  botId?: string
  deviceId?: string
  title?: string
  homeDir?: string
  now: Date
  closed?: boolean
  sync?: boolean
}): void {
  const run = (): void => {
    try {
      captureHostTranscriptDigest(input.brokerRoot, {
        hostDir: input.hostDir,
        ...(input.botId !== undefined ? { botId: input.botId } : {}),
        ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
        ...(input.closed === true ? { closed: true } : {}),
        now: input.now,
      })
    } catch {
      // best-effort telemetry capture
    }
  }
  if (input.sync === true) run()
  else queueMicrotask(run)
}

export { buildDeviceToolsBackend } from './deviceToolsBackend.js'
