import type { AdapterEvent } from '../../contracts.js'
import { isRecord } from '../shared/parse.js'
import {
  diffCodexTokenBucket,
  parseCodexTokenUsage,
  readCodexRolloutTokenUsage,
  type CodexTokenBucket,
} from './helpers.js'

export interface CodexSubagentUsageHost {
  getMainThreadId(): string | undefined
  getFallbackModel(): string | undefined
  isActive(): boolean
  requestThreadRead(childThreadId: string): Promise<unknown>
  emitEvent(event: AdapterEvent): void
}

interface TrackedCollabCard {
  event: Extract<AdapterEvent, { type: 'tool_call' }>
  pendingReceivers: Set<string>
  failed: boolean
  startedAt: number
}

/**
 * 跟踪 Codex collab 子代理线程及其累计 token 用量，支持实时通知、异步子代理终态推进与 rollout 持久化对账去重。
 */
export class CodexSubagentUsageTracker {
  private readonly knownChildThreads = new Set<string>()
  private readonly childModels = new Map<string, string>()
  private readonly childCommittedUsage = new Map<string, CodexTokenBucket>()
  private readonly childPendingLastUsage = new Map<string, CodexTokenBucket>()
  private readonly childUsageReconciling = new Set<string>()
  /** 子线程当前正在执行的 turnId，用于手动停止子代理或会话关闭时中断子线程。 */
  private readonly childActiveTurns = new Map<string, string>()
  /** collab 工具卡 toolId → 关联的子线程列表。 */
  private readonly toolChildThreads = new Map<string, string[]>()
  /** 仍在后台运行的 collab 工具卡（spawnAgent 等），等待子线程结束后推进终态。 */
  private readonly runningCollabCards = new Map<string, TrackedCollabCard>()

  constructor(private readonly host: CodexSubagentUsageHost) {}

  reset(): void {
    this.knownChildThreads.clear()
    this.childModels.clear()
    this.childCommittedUsage.clear()
    this.childPendingLastUsage.clear()
    this.childUsageReconciling.clear()
    this.childActiveTurns.clear()
    this.toolChildThreads.clear()
    this.runningCollabCards.clear()
  }

  activeChildTurns(): Array<{ threadId: string; turnId: string }> {
    return [...this.childActiveTurns.entries()].map(([threadId, turnId]) => ({ threadId, turnId }))
  }

  async interruptTargets(
    targets: ReadonlyArray<{ threadId: string; turnId: string }>,
    sendInterrupt: (threadId: string, turnId: string, timeoutMs: number) => Promise<unknown>,
    timeoutMs: number,
  ): Promise<boolean> {
    if (targets.length === 0) return false
    const results = await Promise.all(
      targets.map(({ threadId, turnId }) =>
        sendInterrupt(threadId, turnId, timeoutMs)
          .then(() => true)
          .catch(() => false),
      ),
    )
    return results.some(Boolean)
  }

  findActiveStopTargets(
    toolId: string,
    childRef?: string,
  ): Array<{ threadId: string; turnId: string }> {
    const candidateIds = new Set<string>()
    if (childRef !== undefined && childRef.length > 0) candidateIds.add(childRef)
    for (const id of this.toolChildThreads.get(toolId) ?? []) candidateIds.add(id)
    const targets: Array<{ threadId: string; turnId: string }> = []
    for (const threadId of candidateIds) {
      const turnId = this.childActiveTurns.get(threadId)
      if (turnId !== undefined) targets.push({ threadId, turnId })
    }
    return targets
  }

  hasKnownChildren(): boolean {
    return this.knownChildThreads.size > 0
  }

  noteChildThread(childThreadId: string, model?: string): void {
    if (childThreadId.length === 0 || childThreadId === this.host.getMainThreadId()) return
    if (!this.knownChildThreads.has(childThreadId) && this.knownChildThreads.size < 256) {
      this.knownChildThreads.add(childThreadId)
    }
    if (model !== undefined && model.trim().length > 0) {
      this.childModels.set(childThreadId, model.trim().slice(0, 200))
    }
  }

  handleNotification(
    childThreadId: string,
    method: string,
    record: Record<string, unknown>,
  ): void {
    const turnId =
      typeof record.turnId === 'string' && record.turnId.length > 0
        ? record.turnId
        : isRecord(record.turn) && typeof record.turn.id === 'string' && record.turn.id.length > 0
          ? record.turn.id
          : undefined
    if (turnId !== undefined && method !== 'turn/completed') {
      this.noteChildThread(childThreadId)
      this.childActiveTurns.set(childThreadId, turnId)
    }
    if (method === 'thread/started') {
      const thread = isRecord(record.thread) ? record.thread : null
      const model =
        thread !== null && typeof thread.model === 'string' && thread.model.length > 0
          ? thread.model
          : undefined
      this.noteChildThread(childThreadId, model)
      return
    }
    if (method === 'thread/tokenUsage/updated') {
      this.noteChildThread(childThreadId)
      const parsed = parseCodexTokenUsage(record)
      if (parsed === null) return
      if (parsed.total !== undefined) {
        this.childPendingLastUsage.delete(childThreadId)
        this.commitChildTotalUsage(childThreadId, parsed.total)
      } else if (parsed.last !== undefined && parsed.last.totalTokens > 0) {
        this.childPendingLastUsage.set(childThreadId, parsed.last)
      }
      return
    }
    if (method === 'turn/completed') {
      this.noteChildThread(childThreadId)
      this.childActiveTurns.delete(childThreadId)
      const turnStatus =
        isRecord(record.turn) && typeof record.turn.status === 'string' ? record.turn.status : ''
      this.markChildFinished(childThreadId, turnStatus === 'failed' || turnStatus === 'interrupted')
      const pendingLast = this.childPendingLastUsage.get(childThreadId)
      if (pendingLast !== undefined) {
        this.childPendingLastUsage.delete(childThreadId)
        this.emitChildUsageDelta(childThreadId, pendingLast)
        return
      }
      if (!this.childCommittedUsage.has(childThreadId)) {
        void this.reconcileChildThreadUsage(childThreadId)
      }
    }
  }

  trackCollabItem(params: Record<string, unknown>, completed: boolean): void {
    const item = isRecord(params.item) ? params.item : null
    if (item === null || item.type !== 'collabAgentToolCall') return
    const itemModel =
      typeof item.model === 'string' && item.model.trim().length > 0 ? item.model.trim() : undefined
    const receivers = Array.isArray(item.receiverThreadIds)
      ? item.receiverThreadIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    const states = isRecord(item.agentsStates) ? item.agentsStates : {}
    const toolId = typeof item.id === 'string' ? item.id : ''
    if (toolId.length > 0 && receivers.length > 0) {
      this.toolChildThreads.set(toolId, receivers)
    }
    for (const childId of receivers) {
      this.noteChildThread(childId, itemModel)
    }
    for (const childId of Object.keys(states)) {
      if (childId.length > 0) this.noteChildThread(childId)
    }
    if (!completed) return
    const tool = typeof item.tool === 'string' ? item.tool : ''
    const toReconcile = new Set<string>()
    for (const [childId, rawState] of Object.entries(states)) {
      const status =
        isRecord(rawState) && typeof rawState.status === 'string' ? rawState.status : ''
      if (
        status === 'completed' ||
        status === 'errored' ||
        status === 'interrupted' ||
        status === 'shutdown'
      ) {
        toReconcile.add(childId)
        this.markChildFinished(childId, status === 'errored' || status === 'interrupted')
      }
    }
    if (tool === 'wait' || tool === 'closeAgent') {
      for (const childId of receivers) {
        toReconcile.add(childId)
        this.markChildFinished(childId, false)
      }
    }
    for (const childId of toReconcile) {
      void this.reconcileChildThreadUsage(childId)
    }
  }

  /** 记录仍在运行中的 collab 工具卡，待其关联子线程完成后再推进终态。 */
  trackRunningCollabCard(
    event: Extract<AdapterEvent, { type: 'tool_call' }>,
    params: Record<string, unknown>,
    startedAt: number,
  ): void {
    const item = isRecord(params.item) ? params.item : null
    if (item === null || item.type !== 'collabAgentToolCall') return
    const states = isRecord(item.agentsStates) ? item.agentsStates : {}
    const pendingReceivers = new Set<string>()
    for (const [childId, rawState] of Object.entries(states)) {
      const status =
        isRecord(rawState) && typeof rawState.status === 'string' ? rawState.status : ''
      if (status === 'running' || status === 'pendingInit' || status === 'in_progress') {
        pendingReceivers.add(childId)
      }
    }
    if (pendingReceivers.size === 0) return
    this.runningCollabCards.set(event.id, {
      event,
      pendingReceivers,
      failed: false,
      startedAt,
    })
  }

  trackSubagentActivity(params: Record<string, unknown>, completed: boolean): void {
    const item = isRecord(params.item) ? params.item : null
    if (item === null || item.type !== 'subAgentActivity') return
    const childId = typeof item.agentThreadId === 'string' ? item.agentThreadId : ''
    if (childId.length === 0) return
    const model =
      typeof item.model === 'string' && item.model.trim().length > 0 ? item.model.trim() : undefined
    this.noteChildThread(childId, model)
    if (completed && (item.kind === 'completed' || item.kind === 'interrupted')) {
      this.markChildFinished(childId, item.kind === 'interrupted')
      void this.reconcileChildThreadUsage(childId)
    }
  }

  private markChildFinished(childId: string, failed: boolean): void {
    for (const [toolId, card] of this.runningCollabCards) {
      if (!card.pendingReceivers.delete(childId)) continue
      if (failed) card.failed = true
      if (card.pendingReceivers.size > 0) continue
      this.runningCollabCards.delete(toolId)
      this.host.emitEvent({
        ...card.event,
        status: card.failed ? 'failed' : 'succeeded',
        durationMs: Math.max(0, Date.now() - card.startedAt),
      })
    }
  }

  reconcileAll(): void {
    for (const childId of this.knownChildThreads) {
      void this.reconcileChildThreadUsage(childId)
    }
  }

  private commitChildTotalUsage(childThreadId: string, total: CodexTokenBucket): void {
    const previous = this.childCommittedUsage.get(childThreadId)
    const delta =
      previous === undefined
        ? total
        : total.totalTokens >= previous.totalTokens
          ? diffCodexTokenBucket(total, previous)
          : total
    this.childCommittedUsage.set(childThreadId, total)
    this.emitChildUsageDelta(childThreadId, delta)
  }

  private emitChildUsageDelta(childThreadId: string, delta: CodexTokenBucket): void {
    if (delta.totalTokens <= 0) return
    const model = this.childModels.get(childThreadId) ?? this.host.getFallbackModel()
    // 子代理用量不带 context，避免覆盖主线程上下文环。
    this.host.emitEvent({
      type: 'usage',
      turn: delta,
      ...(model !== undefined ? { model } : {}),
    })
  }

  private async reconcileChildThreadUsage(childThreadId: string): Promise<void> {
    if (
      !this.host.isActive() ||
      childThreadId.length === 0 ||
      childThreadId === this.host.getMainThreadId() ||
      this.childUsageReconciling.has(childThreadId)
    ) {
      return
    }
    this.childUsageReconciling.add(childThreadId)
    try {
      const result = await this.host.requestThreadRead(childThreadId)
      if (!this.host.isActive()) return
      const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null
      if (thread === null) return
      if (typeof thread.model === 'string' && thread.model.trim().length > 0) {
        this.childModels.set(childThreadId, thread.model.trim().slice(0, 200))
      }
      const rolloutPath = typeof thread.path === 'string' ? thread.path : ''
      if (rolloutPath.length === 0) return
      const total = await readCodexRolloutTokenUsage(rolloutPath)
      if (total === null || !this.host.isActive()) return
      this.commitChildTotalUsage(childThreadId, total)
    } catch {
      // 子线程可能无持久化 rollout 或不支持 thread/read：静默降级，不中断主流程。
    } finally {
      this.childUsageReconciling.delete(childThreadId)
    }
  }
}
