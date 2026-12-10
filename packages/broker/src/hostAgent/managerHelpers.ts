import type {
  BrokerEvtBody,
  ChatAttachment,
  ChatSummaryChangeTracker,
  CronJob,
  HostAgentCompressResponse,
  HostAgentConfigureResponse,
  HostAgentModelSelection,
  HostAgentProposalApproveResponse,
  HostAgentProposalRejectResponse,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostAgentTurnState,
  HostProposal,
  TaskRemoteStatus,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { GitManager } from '../git/runner.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import { buildHostPreviewText, loadHostImageBlocks } from './attachments.js'
import { evaluateEventBatchAttentionGate } from './attentionGate.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import { syncSubtaskEventToHosts } from './decisionSync.js'
import { formatEventBatchSummary, type HostControlEvent, type HostEventBatch } from './eventBus.js'
import type { HostLlmFetch } from './llmClient.js'
import type { ProposalStore, CreateProposalInput } from './proposalStore.js'
import { HOST_STEER_PREFIX, type DrainedSteerEntry } from './queueOrchestrator.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import type { HostAgentMetaRecord, HostAgentStore } from './store.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostToolsBackend } from './tools.js'
import { createHostToolsBackend } from './toolsBackend.js'
import { compressDeviceHostContextImpl } from './turnCompression.js'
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
  proposals: ProposalStore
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
  runWithProposalLock: <T>(fn: () => Promise<T>) => Promise<T>
  listToolSchemas?: () => readonly LlmToolDefinition[]
  getProxyEnv?: () => Promise<Record<string, string>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}

export async function buildDeviceHostSummary(
  deps: Pick<ManagerHelperDeps, 'store' | 'proposals' | 'taskBridge' | 'buildStateBoard' | 'resolveLlmRoute' | 'getTurnState'>,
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
  const pendingProposals = deps.proposals.list(DEVICE_HOST_ID, 'pending', projectFilter)
  const tailEntry = deps.store.readTranscriptPage(meta.hostId, { limit: 1 }).entries[0]
  const previewText = buildHostPreviewText(board, pendingProposals, tailEntry)
  const unconfirmedTasksCount = (board.pendingTaskConfirmations ?? []).filter(
    c => c.state === 'pending',
  ).length
  return {
    hostId: meta.hostId,
    scope: DEVICE_HOST_SCOPE,
    title: meta.title,
    turnState: deps.getTurnState(meta.hostId) ?? 'idle',
    modelSelection: meta.modelSelection,
    ...(routeRes.ok
      ? { resolvedProviderId: routeRes.route.providerId, resolvedModel: routeRes.route.model }
      : {}),
    activeTasksCount: board.activeTasks.length,
    pendingDecisionsCount: board.pendingDecisions.length,
    unconfirmedTasksCount,
    pendingProposalsCount: board.pendingProposalsCount,
    enabledCronsCount: board.enabledCronsCount,
    singleHostMode: true,
    compression: meta.compression,
    lastSeq: meta.lastSeq,
    ...(previewText !== undefined ? { previewText } : {}),
    updatedAt: meta.updatedAt,
  }
}

export async function configureDeviceHost(
  deps: Pick<ManagerHelperDeps, 'store' | 'now' | 'emit' | 'buildSummary'>,
  input: {
    effectiveMemTarget: HostAgentScope
    modelSelection?: HostAgentModelSelection
    memory?: string
  },
): Promise<HostAgentConfigureResponse> {
  const nowIso = deps.now().toISOString()
  let memoryBytes: number | undefined
  if (input.memory !== undefined) {
    if (input.effectiveMemTarget.kind === 'project') {
      deps.store.writeProjectMemory(input.effectiveMemTarget.projectPath, input.memory)
    } else {
      const saved = deps.store.writeMemory(DEVICE_HOST_ID, input.memory)
      memoryBytes = Buffer.byteLength(saved, 'utf8')
    }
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

export function createDeviceProposal(
  deps: Pick<ManagerHelperDeps, 'proposals' | 'now' | 'emit'> & {
    publishControlEvent: (ev: HostControlEvent) => void
  },
  input: CreateProposalInput,
  scope: HostAgentScope,
): HostProposal | null {
  const res = deps.proposals.createOrAccumulate({ ...input, scope }, deps.now().toISOString())
  if (res === null) return null
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
    type: 'proposals_changed',
    proposals: deps.proposals.list(DEVICE_HOST_ID),
  })
  if (!res.created) return null
  const created = res.proposal
  deps.publishControlEvent({
    scope: DEVICE_HOST_SCOPE,
    ...(scope.kind === 'project' ? { projectPath: scope.projectPath } : {}),
    source: 'proposal.created',
    summary: `新自动化提案 ${created.id} [${created.severity}/${created.category}]：${created.title} — ${created.summary.slice(0, 160)}`,
    dedupeKey: `prop:${created.id}`,
    at: created.createdAt,
  })
  return created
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

/** 带独立锁 + 状态预占（pending → approved → dispatched）防止并发双击重复派发。 */
export async function approveDeviceProposal(
  deps: ManagerHelperDeps,
  input: {
    proposalId: string
    userNote?: string
    engine?: HostProposal['suggestedEngine']
    model?: string
    allowSharedInplace?: boolean
  },
): Promise<HostAgentProposalApproveResponse> {
  const reserved = await deps.runWithProposalLock(async () =>
    deps.proposals.reserveForDispatch(
      DEVICE_HOST_ID,
      input.proposalId,
      deps.now().toISOString(),
      input.userNote,
    ),
  )

  if (reserved.applyAction === 'append_memory') {
    try {
      const heading = `### [${reserved.category}] ${reserved.title}`
      const body = reserved.proposedPlan.trim() || reserved.summary.trim()
      deps.store.appendScopedMemoryBlock(reserved.scope, heading, body, input.userNote)
    } catch (error) {
      await deps.runWithProposalLock(async () => {
        deps.proposals.rollbackToPending(DEVICE_HOST_ID, reserved.id, deps.now().toISOString())
      })
      throw error
    }
    const nowIso = deps.now().toISOString()
    const updated = await deps.runWithProposalLock(async () =>
      deps.proposals.markAdopted(DEVICE_HOST_ID, reserved.id, nowIso, input.userNote),
    )
    if (updated === null) throw new Error(`更新提案状态失败：${reserved.id}`)
    deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: nowIso,
      kind: 'proposal',
      refId: updated.id,
      line: `已采纳提案「${updated.title}」并安全写入 memory.md`,
      ...(updated.scope.kind === 'project' ? { projectPath: updated.scope.projectPath } : {}),
    })
    deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
      type: 'proposals_changed',
      proposals: deps.proposals.list(DEVICE_HOST_ID),
    })
    await deps.broadcastDeviceState()
    return { proposal: updated }
  }

  let createdTask: { chatId: string; branch?: string; projectPath: string }
  try {
    createdTask = await deps.taskBridge.dispatchApprovedProposal(reserved, {
      ...(input.userNote !== undefined ? { userNote: input.userNote } : {}),
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.allowSharedInplace === true ? { allowSharedInplace: true } : {}),
    })
  } catch (error) {
    await deps.runWithProposalLock(async () => {
      deps.proposals.rollbackToPending(DEVICE_HOST_ID, reserved.id, deps.now().toISOString())
    })
    throw error
  }

  const updated = await deps.runWithProposalLock(async () =>
    deps.proposals.markDispatched(
      DEVICE_HOST_ID,
      reserved.id,
      createdTask.chatId,
      deps.now().toISOString(),
      input.userNote,
    ),
  )
  if (updated === null) throw new Error(`更新提案状态失败：${reserved.id}`)
  deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
    at: deps.now().toISOString(),
    kind: 'proposal',
    refId: updated.id,
    line: `已确认提案「${updated.title}」并派发任务 ${createdTask.chatId}`,
    projectPath: createdTask.projectPath,
  })
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
    type: 'proposals_changed',
    proposals: deps.proposals.list(DEVICE_HOST_ID),
  })
  await deps.broadcastDeviceState()
  return { proposal: updated, taskChatId: createdTask.chatId }
}

export async function rejectDeviceProposal(
  deps: ManagerHelperDeps,
  input: {
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  },
): Promise<HostAgentProposalRejectResponse> {
  const updated = await deps.runWithProposalLock(async () =>
    deps.proposals.markRejected(DEVICE_HOST_ID, input.proposalId, deps.now().toISOString(), {
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.dismissPermanently !== undefined ? { dismissPermanently: input.dismissPermanently } : {}),
    }),
  )
  if (updated === null) throw new Error(`未找到提案：${input.proposalId}`)
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
    type: 'proposals_changed',
    proposals: deps.proposals.list(DEVICE_HOST_ID),
  })
  await deps.broadcastDeviceState()
  return { proposal: updated }
}

export async function processDeviceEventBatch(
  deps: Pick<
    ManagerHelperDeps,
    'store' | 'confirmations' | 'taskBridge' | 'buildStateBoard' | 'resolveLlmRoute' | 'now' | 'emit' | 'buildSummary'
  > & {
    ensureMeta: () => HostAgentMetaRecord
    addPendingSeq: (hostId: string, seq: number) => void
    runEventTurn: (input: {
      payloadText: string
      currentSeq: number
      triggerEvents: readonly HostControlEvent[]
    }) => Promise<void>
  },
  batch: HostEventBatch,
  suppressedOnly = false,
): Promise<void> {
  const meta = deps.ensureMeta()
  const fetchBoard = (): Promise<HostAgentStateBoard> =>
    deps.buildStateBoard
      ? deps.buildStateBoard(DEVICE_HOST_SCOPE)
      : deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE)
  let board = await fetchBoard()

  let effectiveEvents = batch.events
  if (!suppressedOnly && !batch.circuitBrokenOnly) {
    const gate = await evaluateEventBatchAttentionGate(batch.events, board, async ev => {
      if (ev.chatId === undefined) return { archived: false }
      const res = await deps.taskBridge.archiveTask(ev.chatId, DEVICE_HOST_SCOPE, false, 'event')
      if (!res.ok) return { archived: false }
      const at = deps.now().toISOString()
      deps.confirmations.resolve(ev.chatId, at)
      const label = `任务「${ev.taskTitle ?? ev.chatId}」(${ev.chatId})`
      deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
        at, kind: 'task', refId: ev.chatId, line: `PR 已合并，自动安全归档${label}`,
        ...(res.projectPath !== undefined ? { projectPath: res.projectPath } : {}),
      })
      return { archived: true, summary: `${label} PR 已合并，已由 0-Token 规则自动安全归档回收 Worktree` }
    })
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
      return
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
  if (suppressedOnly || batch.circuitBrokenOnly || !routeRes.ok) {
    deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
      type: 'summary_updated',
      summary: await deps.buildSummary(meta, board),
    })
    return
  }
  deps.addPendingSeq(DEVICE_HOST_ID, entry.seq)
  await deps.runEventTurn({
    payloadText: `【后台聚合事件通知】\n${summaryText}\n\n请基于实时状态板自主判断下一步：对已合并且符合安全条件的隔离任务可调用 archive_task(force=false) 回收并标记 resolved；待确认采用显式登记制（任务完成不会自动挂待验收），仅当确需用户验收最终成果、拍板或确认时，才给出简洁汇报并调用 set_task_confirmation_state(state="awaiting_confirmation") 登记待确认摘要，阶段性完成无需登记。`,
    currentSeq: entry.seq,
    triggerEvents: effectiveEvents,
  })
}

export function forwardChatEventToDeviceHost(
  deps: {
    brokerRoot: string
    store: HostAgentStore
    confirmations: TaskConfirmationStore
    taskBridge: HostTaskBridge
    summaryTracker?: ChatSummaryChangeTracker
    isIgnoredChat?: (chatId: string) => boolean
    isManagedProject: (projectPath: string) => boolean
    ensureMeta: () => HostAgentMetaRecord
    now: () => Date
    emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
    broadcastDeviceState: () => Promise<void>
    publishControlEvent: (ev: HostControlEvent) => void
  },
  body: BrokerEvtBody<'chat.event'>,
): void {
  void syncSubtaskEventToHosts(deps.brokerRoot, body, {
    ...(deps.isIgnoredChat !== undefined ? { isIgnoredChat: deps.isIgnoredChat } : {}),
    ...(deps.summaryTracker !== undefined ? { summaryTracker: deps.summaryTracker } : {}),
    isManagedProject: deps.isManagedProject,
    resolveConfirmation: chatId => {
      deps.confirmations.resolve(chatId, deps.now().toISOString())
    },
    clearStaleReview: chatId => {
      deps.confirmations.resolveIfCategory(
        chatId,
        ['review_result', 'pr_merge'],
        deps.now().toISOString(),
      )
    },
    recordResolution: info => {
      const entry = deps.store.appendTranscriptEntry(deps.ensureMeta(), {
        at: deps.now().toISOString(),
        kind: 'system_event',
        source: 'task.decision_resolved',
        summary: info.summary,
        projectPath: info.projectPath,
        chatId: info.chatId,
      })
      deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
    },
    broadcastState: deps.broadcastDeviceState,
  }).catch(() => undefined)
  void deps.taskBridge
    .translateChatEvent(body)
    .then(ev => {
      if (ev !== null && (ev.projectPath === undefined || deps.isManagedProject(ev.projectPath))) {
        deps.publishControlEvent(ev)
      }
    })
    .catch(() => undefined)
}

export function forwardRemoteStatusToDeviceHost(
  deps: {
    taskBridge: HostTaskBridge
    confirmations?: TaskConfirmationStore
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
      if (res.projectPath !== undefined && !deps.isManagedProject(res.projectPath)) {
        return
      }
      const deliveryRecovered =
        status.pr?.state === 'merged' ||
        status.delivery?.phase === 'watching' ||
        status.delivery?.phase === 'merging' ||
        status.delivery?.phase === 'merged'
      const clearedStalePrMerge =
        deliveryRecovered && deps.confirmations !== undefined
          ? deps.confirmations.resolveIfCategory(
              chatId,
              ['pr_merge'],
              (deps.now ?? (() => new Date()))().toISOString(),
            )
          : false
      if (res.boardChanged || clearedStalePrMerge) {
        void deps.broadcastDeviceState().catch(() => undefined)
      }
      const ev = res.event
      if (ev === null) return
      deps.publishControlEvent(ev)
      const triggerScope: HostAgentScope =
        ev.projectPath !== undefined
          ? { kind: 'project', projectPath: ev.projectPath }
          : DEVICE_HOST_SCOPE
      if (ev.source === 'task.ci_failed') {
        deps.onCronEventTrigger?.('ci_failed', triggerScope)
      } else if (ev.source === 'task.pr_merged') {
        deps.onCronEventTrigger?.('task_merged', triggerScope)
      }
    })
    .catch(() => undefined)
}

/** 队列出队 / 插话排水时同步落用户条目（不登记 pendingSeq），支持附件与引用回复。 */
export function appendDeviceQueueUserEntry(
  deps: {
    ensureMeta: () => HostAgentMetaRecord
    store: HostAgentStore
    confirmations: TaskConfirmationStore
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

/** 把排水出的插话条目组装为可注入 LLM 的文本与图片块。 */
export async function buildDrainedSteerResult(drained: {
  entries: readonly DrainedSteerEntry[]
  segmented: boolean
}): Promise<HostSteerDrainResult> {
  const texts: string[] = []
  let imagesByIndex: Map<number, readonly LlmImageBlock[]> | undefined
  for (let i = 0; i < drained.entries.length; i += 1) {
    const entry = drained.entries[i]!
    const parts: string[] = []
    if (entry.replyTo !== undefined) {
      const refPart =
        entry.replyTo.taskRef !== undefined
          ? `（关联任务 chatId=${entry.replyTo.taskRef.chatId}「${entry.replyTo.taskRef.title}」）`
          : ''
      parts.push(`【引用回复 #${entry.replyTo.replyToSeq}${refPart}】> ${entry.replyTo.quotedExcerpt}`)
    }
    if (entry.text.length > 0) parts.push(entry.text)
    if (entry.attachments !== undefined && entry.attachments.length > 0) {
      const { blocks, missingNotes } = await loadHostImageBlocks(entry.attachments)
      if (blocks.length > 0) {
        imagesByIndex ??= new Map()
        imagesByIndex.set(i, blocks)
      }
      if (missingNotes.length > 0) parts.push(...missingNotes)
      if (entry.text.trim().length === 0 && blocks.length > 0) {
        parts.push('（请结合附带图片分析并答复）')
      }
    }
    texts.push(`${HOST_STEER_PREFIX}${parts.join('\n')}`)
  }
  return {
    texts,
    ...(imagesByIndex !== undefined ? { imagesByIndex } : {}),
    segmented: drained.segmented,
  }
}

export function buildDeviceToolsBackend(
  deps: {
    brokerRoot: string
    homeDir?: string
    extraAllowedProjectRoots?: readonly string[]
    store: HostAgentStore
    proposals: ProposalStore
    confirmations: TaskConfirmationStore
    taskBridge: HostTaskBridge
    remote?: HostRemoteCoordinator
    now: () => Date
    listManagedProjects: () => string[]
    localProjects?: LocalProjectsStore | null
    getGit?: () => GitManager | undefined
    getWorkspaceAgentConfig?: () => WorkspaceAgentConfigService | null
    onAgentConfigChanged?: (rev: number) => void
    onProjectRegistered?: (projectPath: string) => Promise<void> | void
    getCronBridge: () => {
      list: (scope?: HostAgentScope) => { jobs: CronJob[]; recentRuns: unknown[] }
      upsert: (input: never, callerScope?: HostAgentScope) => CronJob
      toggle: (jobId: string, enabled: boolean, callerScope?: HostAgentScope) => CronJob
      delete: (jobId: string, callerScope?: HostAgentScope) => HostAgentScope | null
      runNow: (jobId: string, callerScope?: HostAgentScope, signal?: AbortSignal) => Promise<unknown>
      countEnabled: (scope?: HostAgentScope) => number
    } | null
    emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
    approveProposal: (input: {
      scope: HostAgentScope
      proposalId: string
      userNote?: string
      engine?: HostProposal['suggestedEngine']
      model?: string
      allowSharedInplace?: boolean
    }) => Promise<HostAgentProposalApproveResponse>
    rejectProposal: (input: {
      scope: HostAgentScope
      proposalId: string
      reason?: string
      dismissPermanently?: boolean
    }) => Promise<HostAgentProposalRejectResponse>
    configureAgent: (input: {
      scope: HostAgentScope
      memory?: string
      memoryTarget?: HostAgentScope
    }) => Promise<unknown>
  },
  hooks?: {
    onTaskConfirmationTouched?: (chatId: string, state: 'awaiting_confirmation' | 'resolved') => void
    onTaskArchived?: (chatId: string) => void
    onTaskSent?: (chatId: string) => void
  },
): HostToolsBackend {
  return createHostToolsBackend({
    brokerRoot: deps.brokerRoot,
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    ...(deps.extraAllowedProjectRoots !== undefined
      ? { extraAllowedProjectRoots: deps.extraAllowedProjectRoots }
      : {}),
    store: deps.store,
    proposals: deps.proposals,
    confirmations: deps.confirmations,
    taskBridge: deps.taskBridge,
    ...(deps.remote !== undefined ? { remote: deps.remote } : {}),
    now: deps.now,
    listManagedProjects: deps.listManagedProjects,
    localProjects: deps.localProjects ?? null,
    ...(deps.getGit !== undefined ? { getGit: deps.getGit } : {}),
    ...(deps.getWorkspaceAgentConfig !== undefined
      ? { getWorkspaceAgentConfig: deps.getWorkspaceAgentConfig }
      : {}),
    ...(deps.onAgentConfigChanged !== undefined
      ? { onAgentConfigChanged: deps.onAgentConfigChanged }
      : {}),
    ...(deps.onProjectRegistered !== undefined
      ? { onProjectRegistered: deps.onProjectRegistered }
      : {}),
    getCronBridge: deps.getCronBridge as never,
    emit: deps.emit,
    approveProposal: deps.approveProposal,
    rejectProposal: deps.rejectProposal,
    configureMemory: async (scope, content, memoryTarget) => {
      await deps.configureAgent({ scope, memory: content, ...(memoryTarget ? { memoryTarget } : {}) })
      return memoryTarget?.kind === 'project'
        ? deps.store.readProjectMemory(memoryTarget.projectPath)
        : deps.store.readMemory(DEVICE_HOST_ID)
    },
    ...(hooks?.onTaskConfirmationTouched ? { onTaskConfirmationTouched: hooks.onTaskConfirmationTouched } : {}),
    ...(hooks?.onTaskArchived ? { onTaskArchived: hooks.onTaskArchived } : {}),
    ...(hooks?.onTaskSent ? { onTaskSent: hooks.onTaskSent } : {}),
  })
}
