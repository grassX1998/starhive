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
  HostAgentRetryResponse,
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
  buildDeterministicSpanSummary,
  buildPrunedLlmMessages,
  mergeCompressionSpan,
} from './contextPruner.js'
import {
  HostEventBus,
  formatEventBatchSummary,
  type HostControlEvent,
  type HostEventBatch,
} from './eventBus.js'
import type { HostLlmFetch } from './llmClient.js'
import { HostPendingSeqs } from './pendingSeqs.js'
import { ProposalStore, type CreateProposalInput } from './proposalStore.js'
import { dispatchHostAgentRpc, type HostCronBridge } from './rpcDispatch.js'
import {
  buildLayer0SystemPrefix,
  renderLayer2LiveStateBoard,
} from './stateProjection.js'
import {
  HostAgentStore,
  hostIdForScope,
  normalizeProjectPath,
  type HostAgentMetaRecord,
} from './store.js'
import { HostTaskBridge } from './taskBridge.js'
import type { HostToolsBackend } from './tools.js'
import { createHostToolsBackend } from './toolsBackend.js'
import { FailedHostTurnStore, HostTurnRetryCancels, buildEventTurnPrompt, effectiveModelChanged } from './turnRetry.js'
import { hostBusyError, noRetryableTurnError, sideEffectRetryError } from './turnRetry.js'
import { executeHostTurn, type ExecuteHostTurnDeps } from './turnRunner.js'
import type { HostTurnOrigin, LlmStreamRequest, LlmStreamResponse } from './types.js'

export type { HostCronBridge }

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
  publishEvent: (body: BrokerEvtBody<'hostAgent.event'>) => boolean
  getCronBridge?: () => HostCronBridge | null
  isIgnoredChat?: (chatId: string) => boolean
  onCronEventTrigger?: (event: 'ci_failed' | 'task_merged', scope: HostAgentScope) => void
  eventCoalesceWindowMs?: number
  now?: () => Date
  logger?: Logger
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  /** 测试注入：轮次级自动重试退避与等待实现。 */
  turnRetry?: Pick<ExecuteHostTurnDeps, 'retryDelaysMs' | 'retrySleep'>
}

export class HostAgentManager {
  readonly store: HostAgentStore
  readonly proposals: ProposalStore
  readonly eventBus: HostEventBus
  private readonly taskBridge: HostTaskBridge
  private readonly turnLocks = new KeyedLock()
  /** 独立于 turnLocks，防止 runTurn 内调用 approve_proposal/reject_proposal 自死锁。 */
  private readonly proposalLocks = new KeyedLock()
  private readonly turnStates = new Map<string, HostAgentTurnState>()
  private readonly activeAborts = new Map<string, AbortController>()
  private readonly retryCancels = new HostTurnRetryCancels()
  private readonly failedTurns: FailedHostTurnStore
  private readonly pendingSeqs = new HostPendingSeqs()
  private readonly now: () => Date
  private readonly logger: Logger
  private stopped = false

  constructor(private readonly options: HostAgentManagerOptions) {
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? silentLogger
    this.store = new HostAgentStore(options.brokerRoot)
    this.proposals = new ProposalStore(options.brokerRoot)
    this.failedTurns = new FailedHostTurnStore(hostId => this.store.dirFor(hostId))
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

  private async buildSummary(
    meta: HostAgentMetaRecord,
    existingBoard?: HostAgentStateBoard,
  ): Promise<HostAgentSummary> {
    const board = existingBoard ?? (await this.taskBridge.buildStateBoard(meta.scope))
    const routeRes = this.options.resolveLlmRoute(meta.modelSelection)
    return {
      hostId: meta.hostId,
      scope: meta.scope,
      title: meta.title,
      turnState: this.turnStates.get(meta.hostId) ?? 'idle',
      modelSelection: meta.modelSelection,
      ...(routeRes.ok
        ? { resolvedProviderId: routeRes.route.providerId, resolvedModel: routeRes.route.model }
        : {}),
      activeTasksCount: board.activeTasks.length,
      pendingDecisionsCount: board.pendingDecisions.length,
      pendingProposalsCount: board.pendingProposalsCount,
      enabledCronsCount: board.enabledCronsCount,
      compression: meta.compression,
      lastSeq: meta.lastSeq,
      updatedAt: meta.updatedAt,
    }
  }

  async listAgents(): Promise<HostAgentListResponse> {
    const scopes: HostAgentScope[] = [{ kind: 'device' }]
    const seen = new Set<string>()
    for (const proj of this.options.listManagedProjects()) {
      const norm = normalizeProjectPath(proj)
      if (seen.has(norm)) continue
      seen.add(norm)
      scopes.push({ kind: 'project', projectPath: norm })
    }
    const agents: HostAgentSummary[] = []
    for (const scope of scopes) {
      agents.push(await this.buildSummary(this.ensureMeta(scope)))
    }
    return { agents, models: this.options.listLlmModels() }
  }

  async getAgent(scopeInput: HostAgentScope): Promise<HostAgentGetResponse> {
    const meta = this.ensureMeta(scopeInput)
    const board = await this.taskBridge.buildStateBoard(meta.scope)
    return {
      summary: await this.buildSummary(meta, board),
      board,
      memory: this.store.readMemory(meta.hostId),
      models: this.options.listLlmModels(),
    }
  }

  async configureAgent(input: {
    scope: HostAgentScope
    modelSelection?: HostAgentModelSelection
    memory?: string
  }): Promise<HostAgentConfigureResponse> {
    const scope = this.assertManagedScope(input.scope)
    const hostId = hostIdForScope(scope)
    const nowIso = this.now().toISOString()
    let memoryBytes: number | undefined
    if (input.memory !== undefined) {
      const saved = this.store.writeMemory(hostId, input.memory)
      memoryBytes = Buffer.byteLength(saved, 'utf8')
    }
    const prevSelection = this.store.readMeta(hostId)?.modelSelection
    if (effectiveModelChanged(this.options.resolveLlmRoute, prevSelection, input.modelSelection)) {
      this.retryCancels.cancel(hostId) // 用户切换到实际不同的模型：立即取消本轮后续自动重试
    }
    const updated = this.store.updateMeta(scope, nowIso, current => ({
      ...current,
      ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
      ...(memoryBytes !== undefined
        ? { compression: { ...current.compression, memoryBytes } }
        : {}),
    }))
    const summary = await this.buildSummary(updated)
    this.emit(updated.hostId, updated.scope, { type: 'summary_updated', summary })
    return { summary }
  }

  async subscribeAgent(
    scopeInput: HostAgentScope,
    fromSeq?: number,
  ): Promise<HostAgentSubscribeResponse> {
    const meta = this.ensureMeta(scopeInput)
    const board = await this.taskBridge.buildStateBoard(meta.scope)
    const summary = await this.buildSummary(meta, board)
    const page =
      fromSeq !== undefined
        ? this.store.readTranscriptPage(meta.hostId, { afterSeq: fromSeq, limit: 200 })
        : this.store.readTranscriptPage(meta.hostId, { limit: 100 })
    return { hostId: meta.hostId, summary, board, entries: page.entries }
  }

  async getHistory(
    scopeInput: HostAgentScope,
    beforeSeq?: number,
    limit?: number,
  ): Promise<HostAgentHistoryResponse> {
    const meta = this.ensureMeta(scopeInput)
    const page = this.store.readTranscriptPage(meta.hostId, {
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    return { hostId: meta.hostId, entries: page.entries, hasMore: page.hasMore }
  }

  async sendUserMessage(scopeInput: HostAgentScope, text: string): Promise<HostAgentSendResponse> {
    if (this.stopped) throw new Error('HostAgentManager 已停止')
    const meta = this.ensureMeta(scopeInput)
    const entry = this.store.appendTranscriptEntry(meta, {
      at: this.now().toISOString(),
      kind: 'user',
      text,
    })
    this.emit(meta.hostId, meta.scope, { type: 'entry_appended', entry })
    this.pendingSeqs.add(meta.hostId, entry.seq)
    void this.runTurn(meta.scope, 'user', text, entry.seq).catch(error => {
      this.logger.warn(`hostAgent user turn failed (${meta.hostId}): ${String(error)}`)
    })
    return { hostId: meta.hostId, acceptedSeq: entry.seq }
  }

  /** 同步执行一轮用户对话并返回结构化结果（供 Device→Project 委派与测试使用）。 */
  async sendUserMessageAndWait(
    scopeInput: HostAgentScope,
    text: string,
    parentSignal?: AbortSignal,
  ): Promise<{ ok: boolean; text: string }> {
    if (this.stopped) return { ok: false, text: 'HostAgentManager 已停止' }
    const meta = this.ensureMeta(scopeInput)
    const entry = this.store.appendTranscriptEntry(meta, {
      at: this.now().toISOString(),
      kind: 'user',
      text,
    })
    this.emit(meta.hostId, meta.scope, { type: 'entry_appended', entry })
    this.pendingSeqs.add(meta.hostId, entry.seq)
    return this.runTurn(meta.scope, 'user', text, entry.seq, parentSignal)
  }

  abortTurn(scopeInput: HostAgentScope): void {
    const hostId = hostIdForScope(this.assertManagedScope(scopeInput))
    this.activeAborts.get(hostId)?.abort()
  }

  /** 手动重试最近一次彻底失败的轮次（按持久化的失败记录以原 origin/载荷重放）。 */
  async retryLastFailedTurn(scopeInput: HostAgentScope): Promise<HostAgentRetryResponse> {
    if (this.stopped) throw new Error('HostAgentManager 已停止')
    const meta = this.ensureMeta(scopeInput)
    if (this.turnStates.get(meta.hostId) === 'running' || this.pendingSeqs.has(meta.hostId)) {
      throw hostBusyError()
    }
    const failed = this.failedTurns.read(meta.hostId)
    if (failed === null) throw noRetryableTurnError()
    if (failed.sideEffects) throw sideEffectRetryError()
    this.pendingSeqs.add(meta.hostId, failed.triggerSeq)
    void this.runTurn(meta.scope, failed.origin, failed.payloadText, failed.triggerSeq).catch(error => {
      this.logger.warn(`hostAgent retry turn failed (${meta.hostId}): ${String(error)}`)
    })
    return { hostId: meta.hostId, retriedSeq: failed.triggerSeq }
  }

  async compressNow(scopeInput: HostAgentScope): Promise<HostAgentCompressResponse> {
    const meta = this.ensureMeta(scopeInput)
    return this.turnLocks.run(meta.hostId, async () => {
      const entries = this.store.readAllTranscript(meta.hostId)
      if (entries.length > 4) {
        const endIdx = Math.max(0, entries.length - 5)
        const startSeq = entries[0]!.seq
        const endSeq = entries[endIdx]!.seq
        const summary = buildDeterministicSpanSummary(entries, startSeq, endSeq)
        const merged = mergeCompressionSpan(this.store.readCompressions(meta.hostId), {
          startSeq,
          endSeq,
          summary,
          createdAt: this.now().toISOString(),
        })
        this.store.writeCompressions(meta.hostId, merged)
      }
      const board = await this.taskBridge.buildStateBoard(meta.scope)
      const memory = this.store.readMemory(meta.hostId)
      const digests = this.store.readArchiveDigests(meta.hostId)
      const pruned = buildPrunedLlmMessages({
        systemPrefix: buildLayer0SystemPrefix({ scope: meta.scope, memory, archiveDigests: digests }),
        transcript: entries,
        compressions: this.store.readCompressions(meta.hostId),
        liveTailMessage: renderLayer2LiveStateBoard({
          board,
          pendingProposals: this.proposals.list(meta.hostId, 'pending'),
          crons: this.options.getCronBridge?.()?.list(meta.scope).jobs ?? [],
        }),
        archiveDigestCount: digests.length,
        memoryBytes: Buffer.byteLength(memory, 'utf8'),
        lastCompressedAt: this.now().toISOString(),
      })
      const updated = this.store.updateMeta(meta.scope, this.now().toISOString(), cur => ({
        ...cur,
        compression: pruned.stats,
      }))
      this.emit(updated.hostId, updated.scope, {
        type: 'summary_updated',
        summary: await this.buildSummary(updated, board),
      })
      return { hostId: updated.hostId, compression: updated.compression }
    })
  }

  createProposal(input: CreateProposalInput): HostProposal | null {
    const scope = this.assertManagedScope(input.scope)
    const created = this.proposals.create({ ...input, scope }, this.now().toISOString())
    if (created === null) return null
    const hostId = hostIdForScope(scope)
    this.emit(hostId, scope, { type: 'proposals_changed', proposals: this.proposals.list(hostId) })
    this.eventBus.publish({
      scope,
      source: 'proposal.created',
      summary: `新自动化提案 ${created.id} [${created.severity}/${created.category}]：${created.title} — ${created.summary.slice(0, 160)}`,
      dedupeKey: `prop:${created.id}`,
      at: created.createdAt,
    })
    return created
  }

  listProposals(
    scopeInput: HostAgentScope,
    status?: HostProposal['status'],
  ): HostAgentProposalsListResponse {
    const hostId = hostIdForScope(this.assertManagedScope(scopeInput))
    return { proposals: this.proposals.list(hostId, status) }
  }

  /** 带独立锁 + 状态预占（pending → approved → dispatched）防止并发双击重复派发。 */
  async approveProposal(input: {
    scope: HostAgentScope
    proposalId: string
    userNote?: string
    engine?: HostProposal['suggestedEngine']
    model?: string
  }): Promise<HostAgentProposalApproveResponse> {
    const scope = this.assertManagedScope(input.scope)
    const hostId = hostIdForScope(scope)

    const reserved = await this.proposalLocks.run(hostId, async () =>
      this.proposals.reserveForDispatch(
        hostId,
        input.proposalId,
        this.now().toISOString(),
        input.userNote,
      ),
    )

    let createdTask: { chatId: string; branch?: string }
    try {
      createdTask = await this.taskBridge.dispatchApprovedProposal(reserved, {
        ...(input.userNote !== undefined ? { userNote: input.userNote } : {}),
        ...(input.engine !== undefined ? { engine: input.engine } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
      })
    } catch (error) {
      await this.proposalLocks.run(hostId, async () => {
        this.proposals.rollbackToPending(hostId, reserved.id, this.now().toISOString())
      })
      throw error
    }

    const updated = await this.proposalLocks.run(hostId, async () =>
      this.proposals.markDispatched(
        hostId,
        reserved.id,
        createdTask.chatId,
        this.now().toISOString(),
        input.userNote,
      ),
    )
    if (updated === null) throw new Error(`更新提案状态失败：${reserved.id}`)
    this.store.appendArchiveDigest(hostId, {
      at: this.now().toISOString(),
      kind: 'proposal',
      refId: updated.id,
      line: `已确认提案「${updated.title}」并派发任务 ${createdTask.chatId}`,
    })
    this.emit(hostId, scope, { type: 'proposals_changed', proposals: this.proposals.list(hostId) })
    const meta = this.ensureMeta(scope)
    this.emit(hostId, scope, { type: 'summary_updated', summary: await this.buildSummary(meta) })
    return { proposal: updated, taskChatId: createdTask.chatId }
  }

  async rejectProposal(input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  }): Promise<HostAgentProposalRejectResponse> {
    const scope = this.assertManagedScope(input.scope)
    const hostId = hostIdForScope(scope)
    const updated = await this.proposalLocks.run(hostId, async () =>
      this.proposals.markRejected(hostId, input.proposalId, this.now().toISOString(), {
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.dismissPermanently !== undefined
          ? { dismissPermanently: input.dismissPermanently }
          : {}),
      }),
    )
    if (updated === null) throw new Error(`未找到提案：${input.proposalId}`)
    this.emit(hostId, scope, { type: 'proposals_changed', proposals: this.proposals.list(hostId) })
    const meta = this.ensureMeta(scope)
    this.emit(hostId, scope, { type: 'summary_updated', summary: await this.buildSummary(meta) })
    return { proposal: updated }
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
    const meta = this.ensureMeta(batch.scope)
    const summaryText = formatEventBatchSummary(batch.events)
    const entry = this.store.appendTranscriptEntry(meta, {
      at: this.now().toISOString(),
      kind: 'system_event',
      source: batch.events[0]?.source ?? 'system',
      summary: summaryText,
    })
    this.emit(meta.hostId, meta.scope, { type: 'entry_appended', entry })
    const board = await this.taskBridge.buildStateBoard(meta.scope)
    this.emit(meta.hostId, meta.scope, { type: 'state_board', board })

    const routeRes = this.options.resolveLlmRoute(meta.modelSelection)
    if (!routeRes.ok) {
      this.emit(meta.hostId, meta.scope, {
        type: 'summary_updated',
        summary: await this.buildSummary(meta, board),
      })
      return
    }
    this.pendingSeqs.add(meta.hostId, entry.seq)
    await this.runTurn(meta.scope, 'event', buildEventTurnPrompt(summaryText), entry.seq)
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

  private async runTurn(
    scopeInput: HostAgentScope,
    origin: HostTurnOrigin,
    payloadText: string,
    currentSeq: number,
    parentSignal?: AbortSignal,
  ): Promise<{ ok: boolean; text: string }> {
    const scope = this.assertManagedScope(scopeInput)
    const hostId = hostIdForScope(scope)

    try {
      return await this.turnLocks.run(hostId, () =>
        executeHostTurn(
          {
            store: this.store,
            proposals: this.proposals,
            taskBridge: this.taskBridge,
            now: this.now,
            isStopped: () => this.stopped,
            ensureMeta: s => this.ensureMeta(s),
            resolveLlmRoute: sel => this.options.resolveLlmRoute(sel),
            listCrons: s => this.options.getCronBridge?.()?.list(s).jobs ?? [],
            buildToolsBackend: () => this.buildToolsBackend(),
            buildSummary: (m, b) => this.buildSummary(m, b),
            emit: (id, s, ev) => this.emit(id, s, ev),
            setTurnState: (id, st) => this.turnStates.set(id, st),
            getTurnState: id => this.turnStates.get(id),
            getPendingSeqs: id => this.pendingSeqs.get(id),
            registerAbort: (id, ctrl) => this.activeAborts.set(id, ctrl),
            clearAbort: (id, ctrl) => {
              if (this.activeAborts.get(id) === ctrl) this.activeAborts.delete(id)
            },
            ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
            ...(this.options.streamImpl !== undefined ? { streamImpl: this.options.streamImpl } : {}),
            ...this.options.turnRetry,
            registerRetryCancel: (id, ctrl) => this.retryCancels.register(id, ctrl),
            clearRetryCancel: (id, ctrl) => this.retryCancels.clear(id, ctrl),
            recordFailedTurn: (id, record) => this.failedTurns.write(id, record),
            clearFailedTurn: id => this.failedTurns.clear(id),
          },
          {
            hostId,
            scope,
            origin,
            payloadText,
            currentSeq,
            ...(parentSignal !== undefined ? { parentSignal } : {}),
          },
        ),
      )
    } finally {
      this.pendingSeqs.remove(hostId, currentSeq)
    }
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
        retryLastFailedTurn: scope => this.retryLastFailedTurn(scope),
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
    this.stopped = true
    this.eventBus.stop()
    for (const ctrl of this.activeAborts.values()) {
      ctrl.abort()
    }
    this.activeAborts.clear()
    this.pendingSeqs.clear()
  }
}
