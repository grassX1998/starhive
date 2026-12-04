import type {
  BrokerEvtBody,
  HostAgentCompressResponse,
  HostAgentConfigureResponse,
  HostAgentGetResponse,
  HostAgentHistoryResponse,
  HostAgentListResponse,
  HostAgentModelOption,
  HostAgentModelSelection,
  HostAgentProposalApproveResponse,
  HostAgentProposalRejectResponse,
  HostAgentProposalsListResponse,
  HostAgentScope,
  HostAgentSendResponse,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSubscribeResponse,
  HostAgentSummary,
  HostAgentTurnState,
  HostProposal,
  TaskRemoteStatus,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { ChatManager } from '../chat/manager.js'
import type { GitManager } from '../git/runner.js'
import { silentLogger, type Logger } from '../log.js'
import { KeyedLock } from '../shared/keyedLock.js'
import {
  HostCheckpointStore,
  type HostTurnCheckpoint,
  type HostTurnInterruptReason,
} from './checkpointStore.js'
import {
  HostEventBus,
  formatEventBatchSummary,
  type HostControlEvent,
  type HostEventBatch,
} from './eventBus.js'
import type { HostLlmFetch } from './llmClient.js'
import {
  approveHostProposal,
  createHostProposal,
  rejectHostProposal,
  type HostProposalOpsDeps,
} from './proposalOps.js'
import { ProposalStore, type CreateProposalInput } from './proposalStore.js'
import {
  buildHostSummary,
  configureHostAgent,
  getHostAgent,
  getHostAgentHistory,
  listHostAgents,
  subscribeHostAgent,
  type HostQueryOpsDeps,
} from './queryOps.js'
import {
  HostTurnQueueTracker,
  executeHostDrain,
  recoverAllHostAgents,
  type HostAgentDrainOptions,
} from './recovery.js'
import { dispatchHostAgentRpc, type HostCronBridge } from './rpcDispatch.js'
import {
  HostAgentStore,
  hostIdForScope,
  normalizeProjectPath,
  type HostAgentMetaRecord,
} from './store.js'
import { HostTaskBridge } from './taskBridge.js'
import type { HostToolsBackend } from './tools.js'
import { createHostToolsBackend } from './toolsBackend.js'
import { executeHostCompress, executeHostTurn } from './turnRunner.js'
import type { HostTurnOrigin, LlmStreamRequest, LlmStreamResponse } from './types.js'

export type { HostAgentDrainOptions, HostCronBridge }

export interface HostAgentManagerOptions {
  brokerRoot: string
  hostname?: string
  getChat: () => ChatManager | null
  getGit?: () => GitManager | undefined
  listManagedProjects: () => string[]
  listLlmModels: () => HostAgentModelOption[]
  resolveLlmRoute: (
    selection?: HostAgentModelSelection,
  ) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  isLlmConfigPendingSync?: () => boolean
  publishEvent: (body: BrokerEvtBody<'hostAgent.event'>) => boolean
  getCronBridge?: () => HostCronBridge | null
  isIgnoredChat?: (chatId: string) => boolean
  onCronEventTrigger?: (event: 'ci_failed' | 'task_merged', scope: HostAgentScope) => void
  eventCoalesceWindowMs?: number
  now?: () => Date
  logger?: Logger
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}

export class HostAgentManager {
  readonly store: HostAgentStore
  readonly proposals: ProposalStore
  readonly checkpoints: HostCheckpointStore
  readonly eventBus: HostEventBus
  private readonly taskBridge: HostTaskBridge
  private readonly turnLocks = new KeyedLock()
  /** 独立于 turnLocks，防止 runTurn 内调用 approve_proposal/reject_proposal 自死锁。 */
  private readonly proposalLocks = new KeyedLock()
  private readonly turnStates = new Map<string, HostAgentTurnState>()
  private readonly activeAborts = new Map<string, AbortController>()
  private readonly activeTurnPromises = new Set<Promise<unknown>>()
  private readonly queueTracker = new HostTurnQueueTracker()
  private readonly now: () => Date
  private readonly logger: Logger
  private lifecycleMode: 'active' | 'draining' | 'stopped' = 'active'
  private shutdownInterruptReason: HostTurnInterruptReason | null = null
  private drainPromise: Promise<void> | null = null
  private recoveryPromise: Promise<number> | null = null

  constructor(private readonly options: HostAgentManagerOptions) {
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? silentLogger
    this.store = new HostAgentStore(options.brokerRoot)
    this.proposals = new ProposalStore(options.brokerRoot)
    this.checkpoints = new HostCheckpointStore(options.brokerRoot)
    this.taskBridge = new HostTaskBridge({
      brokerRoot: options.brokerRoot,
      getChat: options.getChat,
      ...(options.getGit !== undefined ? { getGit: options.getGit } : {}),
      listManagedProjects: options.listManagedProjects,
      proposals: this.proposals,
      countEnabledCrons: scope => options.getCronBridge?.()?.countEnabled(scope) ?? 0,
      ...(options.isIgnoredChat !== undefined ? { isIgnoredChat: options.isIgnoredChat } : {}),
      now: this.now,
    })
    this.eventBus = new HostEventBus({
      ...(options.eventCoalesceWindowMs !== undefined
        ? { coalesceWindowMs: options.eventCoalesceWindowMs }
        : {}),
      logger: this.logger,
      onFlush: batch => this.handleEventBatch(batch),
    })
  }

  private get stopped(): boolean {
    return this.lifecycleMode === 'stopped'
  }

  activeTurnCount(): number {
    return this.activeTurnPromises.size
  }

  isDraining(): boolean {
    return this.lifecycleMode === 'draining'
  }

  start(): void {
    void this.recoverPending().catch(error => {
      this.logger.warn(`hostAgent startup recovery failed: ${String(error)}`)
    })
  }

  onAgentConfigApplied(): void {
    if (this.lifecycleMode !== 'active' || this.recoveryPromise !== null) return
    if (this.checkpoints.listAll().length === 0) return
    this.start()
  }

  private async appendExhaustedRecoveryEntry(cp: HostTurnCheckpoint, text: string): Promise<void> {
    const meta = this.ensureMeta(cp.scope)
    const entry = this.store.appendTranscriptEntry(meta, {
      at: this.now().toISOString(),
      kind: 'assistant',
      text,
      ...(cp.toolCalls.length > 0 ? { toolCalls: cp.toolCalls } : {}),
      origin: cp.origin,
    })
    this.emit(meta.hostId, meta.scope, { type: 'entry_appended', entry })
    this.emit(meta.hostId, meta.scope, { type: 'summary_updated', summary: await this.buildSummary(meta) })
  }

  recoverPending(): Promise<number> {
    if (this.recoveryPromise !== null) return this.recoveryPromise
    if (this.options.isLlmConfigPendingSync?.() === true) {
      if (this.checkpoints.listAll().length > 0) {
        this.logger.info('hostAgent startup recovery deferred until agentConfig syncs')
      }
      return Promise.resolve(0)
    }
    this.recoveryPromise = recoverAllHostAgents({
      checkpoints: this.checkpoints,
      isManagedScope: scope => this.isManagedScope(scope),
      isStoppedOrDraining: () => this.lifecycleMode !== 'active',
      now: this.now,
      logger: this.logger,
      readAllTranscript: hostId => this.store.readAllTranscript(hostId),
      registerPendingSeqs: (hostId, seqs) => { for (const seq of seqs) this.queueTracker.addPendingSeq(hostId, seq) },
      clearPendingSeqs: (hostId, seqs) => { for (const seq of seqs) this.queueTracker.removePendingSeq(hostId, seq) },
      appendExhaustedRecovery: (cp, text) => this.appendExhaustedRecoveryEntry(cp, text),
      resumeInterruptedTurn: async cp => { await this.runTurn(cp.scope, cp.origin, cp.payloadText, cp.currentSeq, undefined, cp) },
      runPendingTurn: async p => { await this.runTurn(p.scope, p.origin, p.payloadText, p.currentSeq) },
      republishEvent: ev => this.publishControlEvent(ev),
    }).finally(() => {
      this.recoveryPromise = null
    })
    return this.recoveryPromise
  }

  private emit(hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent): void {
    this.options.publishEvent({ hostId, scope, event })
  }

  private normalizeScope(scope: HostAgentScope): HostAgentScope {
    return scope.kind === 'project'
      ? { kind: 'project', projectPath: normalizeProjectPath(scope.projectPath) }
      : { kind: 'device' }
  }

  private isManagedScope(scope: HostAgentScope): boolean {
    if (scope.kind === 'device') return true
    const norm = normalizeProjectPath(scope.projectPath)
    return this.options.listManagedProjects().map(normalizeProjectPath).includes(norm)
  }

  private assertManagedScope(scope: HostAgentScope): HostAgentScope {
    const norm = this.normalizeScope(scope)
    if (!this.isManagedScope(norm)) {
      throw new Error(
        `项目路径 "${norm.kind === 'project' ? norm.projectPath : ''}" 不在当前设备已托管项目白名单中`,
      )
    }
    return norm
  }

  private ensureMeta(scope: HostAgentScope): HostAgentMetaRecord {
    return this.store.ensureMeta(
      this.assertManagedScope(scope),
      this.now().toISOString(),
      this.options.hostname,
    )
  }

  private queryOpsDeps(): HostQueryOpsDeps {
    return {
      store: this.store,
      taskBridge: this.taskBridge,
      listManagedProjects: this.options.listManagedProjects,
      listLlmModels: this.options.listLlmModels,
      resolveLlmRoute: sel => this.options.resolveLlmRoute(sel),
      getTurnState: id => this.turnStates.get(id),
      now: this.now,
      assertManagedScope: scope => this.assertManagedScope(scope),
      ensureMeta: scope => this.ensureMeta(scope),
      emit: (id, scope, ev) => this.emit(id, scope, ev),
    }
  }

  private buildSummary(
    meta: HostAgentMetaRecord,
    existingBoard?: HostAgentStateBoard,
  ): Promise<HostAgentSummary> {
    return buildHostSummary(this.queryOpsDeps(), meta, existingBoard)
  }

  listAgents(): Promise<HostAgentListResponse> {
    return listHostAgents(this.queryOpsDeps())
  }

  getAgent(scopeInput: HostAgentScope): Promise<HostAgentGetResponse> {
    return getHostAgent(this.queryOpsDeps(), scopeInput)
  }

  configureAgent(input: {
    scope: HostAgentScope
    modelSelection?: HostAgentModelSelection
    memory?: string
  }): Promise<HostAgentConfigureResponse> {
    return configureHostAgent(this.queryOpsDeps(), input)
  }

  subscribeAgent(
    scopeInput: HostAgentScope,
    fromSeq?: number,
  ): Promise<HostAgentSubscribeResponse> {
    return subscribeHostAgent(this.queryOpsDeps(), scopeInput, fromSeq)
  }

  getHistory(
    scopeInput: HostAgentScope,
    beforeSeq?: number,
    limit?: number,
  ): Promise<HostAgentHistoryResponse> {
    return getHostAgentHistory(this.queryOpsDeps(), scopeInput, beforeSeq, limit)
  }

  private appendUserAndMaybeDefer(
    scopeInput: HostAgentScope,
    text: string,
    allowDefer: boolean,
  ): { meta: HostAgentMetaRecord; seq: number; deferred: boolean } {
    const meta = this.ensureMeta(scopeInput)
    const nowIso = this.now().toISOString()
    const entry = this.store.appendTranscriptEntry(meta, { at: nowIso, kind: 'user', text })
    this.emit(meta.hostId, meta.scope, { type: 'entry_appended', entry })
    if (allowDefer && this.lifecycleMode === 'draining') {
      this.checkpoints.enqueuePendingTurn(
        { hostId: meta.hostId, scope: meta.scope, origin: 'user', currentSeq: entry.seq, payloadText: text, enqueuedAt: nowIso },
        nowIso,
      )
      return { meta, seq: entry.seq, deferred: true }
    }
    this.queueTracker.addPendingSeq(meta.hostId, entry.seq)
    return { meta, seq: entry.seq, deferred: false }
  }

  async sendUserMessage(scopeInput: HostAgentScope, text: string): Promise<HostAgentSendResponse> {
    if (this.stopped) throw new Error('HostAgentManager 已停止')
    const { meta, seq, deferred } = this.appendUserAndMaybeDefer(scopeInput, text, true)
    if (!deferred) {
      void this.runTurn(meta.scope, 'user', text, seq).catch(error => {
        this.logger.warn(`hostAgent user turn failed (${meta.hostId}): ${String(error)}`)
      })
    }
    return { hostId: meta.hostId, acceptedSeq: seq }
  }

  /** 同步执行一轮用户对话并返回结构化结果（供 Device→Project 委派与测试使用）。 */
  async sendUserMessageAndWait(
    scopeInput: HostAgentScope,
    text: string,
    parentSignal?: AbortSignal,
  ): Promise<{ ok: boolean; text: string }> {
    if (this.stopped) return { ok: false, text: 'HostAgentManager 已停止' }
    const { meta, seq, deferred } = this.appendUserAndMaybeDefer(
      scopeInput,
      text,
      parentSignal === undefined,
    )
    if (deferred) {
      return { ok: false, text: 'Broker 正在重启/更新，消息已持久化并将在重启后自动执行' }
    }
    return this.runTurn(meta.scope, 'user', text, seq, parentSignal)
  }

  abortTurn(scopeInput: HostAgentScope): void {
    const hostId = hostIdForScope(this.assertManagedScope(scopeInput))
    this.activeAborts.get(hostId)?.abort()
  }

  async compressNow(scopeInput: HostAgentScope): Promise<HostAgentCompressResponse> {
    const meta = this.ensureMeta(scopeInput)
    return this.turnLocks.run(meta.hostId, () =>
      executeHostCompress(
        {
          store: this.store,
          proposals: this.proposals,
          taskBridge: this.taskBridge,
          now: this.now,
          listCrons: s => this.options.getCronBridge?.()?.list(s).jobs ?? [],
          buildSummary: (m, b) => this.buildSummary(m, b),
          emit: (id, s, ev) => this.emit(id, s, ev),
        },
        meta,
      ),
    )
  }

  private proposalOpsDeps(): HostProposalOpsDeps {
    return {
      proposals: this.proposals,
      proposalLocks: this.proposalLocks,
      store: this.store,
      taskBridge: this.taskBridge,
      eventBus: this.eventBus,
      now: this.now,
      assertManagedScope: scope => this.assertManagedScope(scope),
      ensureMeta: scope => this.ensureMeta(scope),
      buildSummary: meta => this.buildSummary(meta),
      emit: (hostId, scope, event) => this.emit(hostId, scope, event),
    }
  }

  createProposal(input: CreateProposalInput): HostProposal | null {
    return createHostProposal(this.proposalOpsDeps(), input)
  }

  listProposals(
    scopeInput: HostAgentScope,
    status?: HostProposal['status'],
  ): HostAgentProposalsListResponse {
    const hostId = hostIdForScope(this.assertManagedScope(scopeInput))
    return { proposals: this.proposals.list(hostId, status) }
  }

  approveProposal(input: {
    scope: HostAgentScope
    proposalId: string
    userNote?: string
    engine?: HostProposal['suggestedEngine']
    model?: string
  }): Promise<HostAgentProposalApproveResponse> {
    return approveHostProposal(this.proposalOpsDeps(), input)
  }

  rejectProposal(input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  }): Promise<HostAgentProposalRejectResponse> {
    return rejectHostProposal(this.proposalOpsDeps(), input)
  }

  onChatEvent(body: BrokerEvtBody<'chat.event'>): void {
    if (this.stopped) return
    void this.taskBridge
      .translateChatEvent(body)
      .then(ev => {
        if (ev !== null && this.isManagedScope(ev.scope)) this.eventBus.publish(ev)
      })
      .catch(() => undefined)
  }

  onTaskRemoteStatus(chatId: string, status: TaskRemoteStatus): void {
    if (this.stopped) return
    void this.taskBridge
      .translateRemoteStatus(chatId, status)
      .then(ev => {
        if (ev === null || !this.isManagedScope(ev.scope)) return
        this.eventBus.publish(ev)
        if (ev.source === 'task.ci_failed') {
          this.options.onCronEventTrigger?.('ci_failed', ev.scope)
        } else if (ev.source === 'task.pr_merged') {
          this.options.onCronEventTrigger?.('task_merged', ev.scope)
        }
      })
      .catch(() => undefined)
  }

  broadcastCronsChanged(scope: HostAgentScope, jobs: import('@starhive/protocol').CronJob[]): void {
    const norm = this.normalizeScope(scope)
    this.emit(hostIdForScope(norm), norm, { type: 'crons_changed', jobs })
  }

  publishControlEvent(event: HostControlEvent): void {
    if (this.stopped || !this.isManagedScope(event.scope)) return
    this.eventBus.publish(event)
  }

  private async handleEventBatch(batch: HostEventBatch): Promise<void> {
    if (this.stopped || !this.isManagedScope(batch.scope)) return
    const nowIso = this.now().toISOString()
    if (this.lifecycleMode === 'draining') {
      this.checkpoints.appendPendingEvents(batch.hostId, batch.scope, batch.events, nowIso)
      return
    }
    const meta = this.ensureMeta(batch.scope)
    const summaryText = formatEventBatchSummary(batch.events)
    const entry = this.store.appendTranscriptEntry(meta, {
      at: nowIso,
      kind: 'system_event',
      source: batch.events[0]?.source ?? 'system',
      summary: summaryText,
    })
    this.emit(meta.hostId, meta.scope, { type: 'entry_appended', entry })
    const board = await this.taskBridge.buildStateBoard(meta.scope)
    this.emit(meta.hostId, meta.scope, { type: 'state_board', board })

    const routeRes = this.options.resolveLlmRoute(meta.modelSelection)
    if (!routeRes.ok) {
      this.emit(meta.hostId, meta.scope, { type: 'summary_updated', summary: await this.buildSummary(meta, board) })
      return
    }
    const payload = `【后台聚合事件通知】\n${summaryText}\n\n请基于实时状态板给出简洁精炼的状态同步或待用户拍板提醒；如有已合并隔离任务可安全回收。`
    if (this.lifecycleMode !== 'active') {
      this.checkpoints.enqueuePendingTurn(
        { hostId: meta.hostId, scope: meta.scope, origin: 'event', currentSeq: entry.seq, payloadText: payload, enqueuedAt: nowIso },
        nowIso,
      )
      return
    }
    this.queueTracker.addPendingSeq(meta.hostId, entry.seq)
    await this.runTurn(meta.scope, 'event', payload, entry.seq)
  }

  private buildToolsBackend(): HostToolsBackend {
    return createHostToolsBackend({
      store: this.store,
      proposals: this.proposals,
      taskBridge: this.taskBridge,
      now: this.now,
      listManagedProjects: this.options.listManagedProjects,
      getCronBridge: () => this.options.getCronBridge?.() ?? null,
      emit: (id, scope, ev) => this.emit(id, scope, ev),
      approveProposal: input => this.approveProposal(input),
      rejectProposal: input => this.rejectProposal(input),
      configureMemory: async (scope, content) => {
        const res = await this.configureAgent({ scope, memory: content })
        return this.store.readMemory(res.summary.hostId)
      },
      sendUserMessageAndWait: (scope, text, signal) =>
        this.sendUserMessageAndWait(scope, text, signal),
    })
  }

  private flushQueuedAndBusToDisk(): void {
    const nowIso = this.now().toISOString()
    this.queueTracker.flushQueuedToDisk(this.checkpoints, nowIso)
    if (this.lifecycleMode !== 'active') {
      for (const batch of this.eventBus.drainAndStop()) {
        this.checkpoints.appendPendingEvents(batch.hostId, batch.scope, batch.events, nowIso)
      }
    }
  }

  private async runTurn(
    scopeInput: HostAgentScope,
    origin: HostTurnOrigin,
    payloadText: string,
    currentSeq: number,
    parentSignal?: AbortSignal,
    resumeFrom?: HostTurnCheckpoint,
  ): Promise<{ ok: boolean; text: string }> {
    const scope = this.assertManagedScope(scopeInput)
    const hostId = hostIdForScope(scope)
    if (resumeFrom === undefined && parentSignal === undefined) {
      this.queueTracker.trackQueued({ hostId, scope, origin, currentSeq, payloadText, enqueuedAt: this.now().toISOString() })
    }

    try {
      return await this.turnLocks.run(hostId, async () => {
        this.queueTracker.untrackQueued(hostId, currentSeq)
        if (this.stopped) return { ok: false, text: 'HostAgentManager 已停止' }
        if (this.lifecycleMode === 'draining' && parentSignal === undefined) {
          const nowIso = this.now().toISOString()
          this.checkpoints.enqueuePendingTurn({ hostId, scope, origin, currentSeq, payloadText, enqueuedAt: nowIso }, nowIso)
          return { ok: false, text: 'Broker 正在重启/更新，消息已持久化并将在重启后自动执行' }
        }
        const execPromise = executeHostTurn(
          {
            store: this.store,
            proposals: this.proposals,
            taskBridge: this.taskBridge,
            now: this.now,
            isStopped: () => this.stopped,
            isDraining: () => this.lifecycleMode === 'draining',
            getShutdownInterruptReason: () => this.shutdownInterruptReason,
            saveCheckpoint: cp => this.checkpoints.setInterruptedTurn(cp, this.now().toISOString()),
            clearCheckpoint: (id, seq) => this.checkpoints.clearInterruptedTurn(id, seq, this.now().toISOString()),
            deferPendingTurn: rec => this.checkpoints.enqueuePendingTurn(rec, this.now().toISOString()),
            ensureMeta: s => this.ensureMeta(s),
            resolveLlmRoute: sel => this.options.resolveLlmRoute(sel),
            listCrons: s => this.options.getCronBridge?.()?.list(s).jobs ?? [],
            buildToolsBackend: () => this.buildToolsBackend(),
            buildSummary: (m, b) => this.buildSummary(m, b),
            emit: (id, s, ev) => this.emit(id, s, ev),
            setTurnState: (id, st) => this.turnStates.set(id, st),
            getTurnState: id => this.turnStates.get(id),
            getPendingSeqs: id => this.queueTracker.getPendingSeqs(id),
            registerAbort: (id, ctrl) => this.activeAborts.set(id, ctrl),
            clearAbort: (id, ctrl) => { if (this.activeAborts.get(id) === ctrl) this.activeAborts.delete(id) },
            ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
            ...(this.options.streamImpl !== undefined ? { streamImpl: this.options.streamImpl } : {}),
          },
          {
            hostId,
            scope,
            origin,
            payloadText,
            currentSeq,
            ...(parentSignal !== undefined ? { parentSignal } : {}),
            ...(resumeFrom !== undefined ? { resumeFrom } : {}),
          },
        )
        this.activeTurnPromises.add(execPromise)
        try {
          return await execPromise
        } finally {
          this.activeTurnPromises.delete(execPromise)
        }
      })
    } finally {
      this.queueTracker.untrackQueued(hostId, currentSeq)
      this.queueTracker.removePendingSeq(hostId, currentSeq)
    }
  }

  beginDrain(_reason: 'broker_updating' | 'broker_restarting' = 'broker_restarting'): void {
    if (this.lifecycleMode === 'active') this.lifecycleMode = 'draining'
    this.eventBus.pause()
    this.queueTracker.flushQueuedToDisk(this.checkpoints, this.now().toISOString())
  }

  drainAndStop(opts: HostAgentDrainOptions): Promise<void> {
    if (this.drainPromise !== null) return this.drainPromise
    this.drainPromise = executeHostDrain(opts, {
      beginDrain: reason => this.beginDrain(reason),
      getActivePromises: () => [...this.activeTurnPromises],
      flushEventBusAndQueues: () => this.flushQueuedAndBusToDisk(),
      abortAllForShutdown: reason => {
        this.shutdownInterruptReason = reason
        for (const ctrl of this.activeAborts.values()) ctrl.abort()
      },
      finalizeStop: () => {
        this.lifecycleMode = 'stopped'
        this.activeAborts.clear()
        this.queueTracker.clear()
      },
      logger: this.logger,
    })
    return this.drainPromise
  }

  dispatch(op: string, body: Record<string, unknown>): Promise<unknown> {
    if (this.stopped) return Promise.reject(new Error('HostAgentManager 已停止'))
    return dispatchHostAgentRpc(
      {
        listAgents: () => this.listAgents(),
        getAgent: scope => this.getAgent(scope),
        configureAgent: input => this.configureAgent(input),
        subscribeAgent: (scope, fromSeq) => this.subscribeAgent(scope, fromSeq),
        getHistory: (scope, beforeSeq, limit) => this.getHistory(scope, beforeSeq, limit),
        sendUserMessage: (scope, text) => this.sendUserMessage(scope, text),
        abortTurn: scope => this.abortTurn(scope),
        compressNow: scope => this.compressNow(scope),
        listProposals: (scope, status) => this.listProposals(scope, status),
        approveProposal: input => this.approveProposal(input),
        rejectProposal: input => this.rejectProposal(input),
        getCronBridge: () => this.options.getCronBridge?.() ?? null,
        emitEvent: (scope, event) => this.emit(hostIdForScope(scope), scope, event),
      },
      op,
      body,
    )
  }

  stop(): void {
    this.beginDrain('broker_restarting')
    this.flushQueuedAndBusToDisk()
    this.shutdownInterruptReason = 'broker_restarting'
    this.lifecycleMode = 'stopped'
    for (const ctrl of this.activeAborts.values()) ctrl.abort()
    this.activeAborts.clear()
    this.queueTracker.clear()
  }
}
