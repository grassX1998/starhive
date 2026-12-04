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
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostAgentTurnState,
  HostProposal,
  TaskRemoteStatus,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { buildHostPreviewText } from './attachments.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import { buildDeterministicSpanSummary, buildPrunedLlmMessages, mergeCompressionSpan } from './contextPruner.js'
import { syncSubtaskEventToHosts } from './decisionSync.js'
import { formatEventBatchSummary, type HostControlEvent, type HostEventBatch } from './eventBus.js'
import type { ProposalStore, CreateProposalInput } from './proposalStore.js'
import { buildLayer0SystemPrefix, renderLayer2LiveStateBoard } from './stateProjection.js'
import type { HostAgentMetaRecord, HostAgentStore } from './store.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'

export interface ManagerHelperDeps {
  store: HostAgentStore
  proposals: ProposalStore
  taskBridge: HostTaskBridge
  listManagedProjects: () => string[]
  listCrons: () => readonly CronJob[]
  resolveLlmRoute: (
    sel: HostAgentMetaRecord['modelSelection'],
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
}

export async function buildDeviceHostSummary(
  deps: Pick<ManagerHelperDeps, 'store' | 'proposals' | 'taskBridge' | 'resolveLlmRoute' | 'getTurnState'>,
  meta: HostAgentMetaRecord,
  existingBoard?: HostAgentStateBoard,
  projectFilter?: string,
): Promise<HostAgentSummary> {
  const board = existingBoard ?? (await deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE, projectFilter))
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
  const created = deps.proposals.create({ ...input, scope }, deps.now().toISOString())
  if (created === null) return null
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
    type: 'proposals_changed',
    proposals: deps.proposals.list(DEVICE_HOST_ID),
  })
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

export async function compressDeviceHostContext(
  deps: ManagerHelperDeps,
): Promise<HostAgentCompressResponse> {
  const entries = deps.store.readAllTranscript(DEVICE_HOST_ID)
  if (entries.length > 4) {
    const endIdx = Math.max(0, entries.length - 5)
    const startSeq = entries[0]!.seq
    const endSeq = entries[endIdx]!.seq
    const summary = buildDeterministicSpanSummary(entries, startSeq, endSeq)
    const merged = mergeCompressionSpan(deps.store.readCompressions(DEVICE_HOST_ID), {
      startSeq,
      endSeq,
      summary,
      createdAt: deps.now().toISOString(),
    })
    deps.store.writeCompressions(DEVICE_HOST_ID, merged)
  }
  const board = await deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE)
  const memory = deps.store.readMemory(DEVICE_HOST_ID)
  const projectMemories = deps.store.listProjectMemories(deps.listManagedProjects())
  const digests = deps.store.readArchiveDigests(DEVICE_HOST_ID)
  const pruned = buildPrunedLlmMessages({
    systemPrefix: buildLayer0SystemPrefix({
      scope: DEVICE_HOST_SCOPE,
      memory,
      projectMemories,
      archiveDigests: digests,
    }),
    transcript: entries,
    compressions: deps.store.readCompressions(DEVICE_HOST_ID),
    liveTailMessage: renderLayer2LiveStateBoard({
      board,
      pendingProposals: deps.proposals.list(DEVICE_HOST_ID, 'pending'),
      crons: deps.listCrons(),
    }),
    archiveDigestCount: digests.length,
    memoryBytes: Buffer.byteLength(memory, 'utf8'),
    lastCompressedAt: deps.now().toISOString(),
  })
  const updated = deps.store.updateMeta(DEVICE_HOST_SCOPE, deps.now().toISOString(), cur => ({
    ...cur,
    compression: pruned.stats,
  }))
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
    type: 'summary_updated',
    summary: await deps.buildSummary(updated, board),
  })
  return { hostId: DEVICE_HOST_ID, compression: updated.compression }
}

/** 带独立锁 + 状态预占（pending → approved → dispatched）防止并发双击重复派发。 */
export async function approveDeviceProposal(
  deps: ManagerHelperDeps,
  input: {
    proposalId: string
    userNote?: string
    engine?: HostProposal['suggestedEngine']
    model?: string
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

  let createdTask: { chatId: string; branch?: string; projectPath: string }
  try {
    createdTask = await deps.taskBridge.dispatchApprovedProposal(reserved, {
      ...(input.userNote !== undefined ? { userNote: input.userNote } : {}),
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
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
    'store' | 'taskBridge' | 'resolveLlmRoute' | 'now' | 'emit' | 'buildSummary'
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
): Promise<void> {
  const meta = deps.ensureMeta()
  const summaryText = formatEventBatchSummary(batch.events)
  const first = batch.events[0]
  const entrySummary =
    batch.events.length === 1 && first !== undefined ? first.summary : summaryText
  const entry = deps.store.appendTranscriptEntry(meta, {
    at: deps.now().toISOString(),
    kind: 'system_event',
    source: first?.source ?? 'system',
    summary: entrySummary,
    ...(batch.events.length === 1 && first?.projectPath !== undefined
      ? { projectPath: first.projectPath }
      : {}),
    ...(batch.events.length === 1 && first?.chatId !== undefined ? { chatId: first.chatId } : {}),
  })
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
  const board = await deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE)
  deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'state_board', board })

  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  if (batch.circuitBrokenOnly || !routeRes.ok) {
    deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
      type: 'summary_updated',
      summary: await deps.buildSummary(meta, board),
    })
    return
  }
  deps.addPendingSeq(DEVICE_HOST_ID, entry.seq)
  await deps.runEventTurn({
    payloadText: `【后台聚合事件通知】\n${summaryText}\n\n请基于实时状态板自主判断下一步：对已合并且符合安全条件的隔离任务可调用 archive_task(force=false) 回收并标记 resolved；对需要用户验收、拍板或确认的任务请给出简洁汇报并调用 set_task_confirmation_state 登记待确认摘要。`,
    currentSeq: entry.seq,
    triggerEvents: batch.events,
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
      if (res.boardChanged) {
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
