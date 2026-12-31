import { randomUUID } from 'node:crypto'

import type {
  ChatAttachment,
  HostAgentDelivery,
  HostAgentQueueEditOp,
  HostAgentQueueEditResponse,
  HostAgentQueueItem,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentSendOutcome,
  HostAgentStreamEvent,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import { HostAgentMessageQueue, type HostQueueEntry } from './messageQueue.js'
import { hostIdForScope } from './store.js'
import type { HostSteerDrainResult, HostSteerSegment, HostTurnOrigin } from './types.js'

/** steer 注入给模型时的前缀；transcript 保存原文。 */
export const HOST_STEER_PREFIX = '【用户插话】'

/** 单次 drain 注入的插话总字符预算（至少注入 1 条，超出部分留在队列）。 */
const MAX_STEER_INJECT_CHARS = 48_000

/** 每 host 保留的已受理 clientMessageId 记录上限。 */
const MAX_ACCEPTED_SEND_RECORDS = 128

export interface HostQueueOrchestratorDeps {
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  /** 落 transcript 用户条目并 emit，返回 seq（不登记 pendingSeq）。 */
  appendUserEntry: (
    scope: HostAgentScope,
    text: string,
    attachments?: readonly ChatAttachment[],
    replyTo?: HostAgentReplyContext,
  ) => number
  /** 插话边界：把当前输出段落为一条 assistant 条目（origin 'user'，无 usage），可选返回落盘 seq。 */
  appendAssistantSegment: (scope: HostAgentScope, segment: HostSteerSegment) => number | void
  /** 以该条用户消息启动一轮 user turn（由 manager 登记 pendingSeq 并调用 runTurn）。 */
  launchUserTurn: (
    scope: HostAgentScope,
    text: string,
    seq: number,
    attachments?: readonly ChatAttachment[],
    replyTo?: HostAgentReplyContext,
  ) => void
  isStopped: () => boolean
  /** 排空期间禁止自动启动下一条排队消息（留待停机落盘并在重启后自动恢复）。 */
  isDraining?: () => boolean
  /** 排空期间收到新消息（且无在途轮次）时直接登记为重启后自动续跑的待执行轮次。 */
  deferPendingTurn?: (
    scope: HostAgentScope,
    text: string,
    seq: number,
    attachments?: readonly ChatAttachment[],
  ) => void
  /** 队列持久化 / 自动出队失败时的日志回调。 */
  logWarning?: (message: string) => void
}

interface AcceptedSendRecord {
  outcome: HostAgentSendOutcome
  acceptedSeq?: number
}

interface HostQueueRuntime {
  scope: HostAgentScope
  queue: HostAgentMessageQueue
  /** 在途 turn 数：runTurn 进入即 +1（含等待 turnLock），结束 -1。 */
  inflight: number
  /** 真正持有 turnLock 的活动 turn 的 origin；等待锁期间为 null。 */
  activeOrigin: HostTurnOrigin | null
  /** 活动轮是否处于重启恢复只读锁定（disallowMutationTools），期间禁止 steer 注入。 */
  activeSteerLocked: boolean
  /** activeOrigin 对应的令牌，避免上一轮在锁外清理掉下一轮。 */
  activeToken: number | null
  /** 已受理 clientMessageId → 首次结果（有界）。 */
  accepted: Map<string, AcceptedSendRecord>
}

export interface HostSendQueueInput {
  text: string
  delivery: HostAgentDelivery
  clientMessageId?: string
  attachments?: readonly ChatAttachment[]
  replyTo?: HostAgentReplyContext
}

export interface DrainedSteerEntry {
  text: string
  seq?: number
  attachments?: readonly ChatAttachment[]
  replyTo?: HostAgentReplyContext
}

export interface HostSendQueueResult {
  hostId: string
  clientMessageId: string
  outcome: HostAgentSendOutcome
  acceptedSeq?: number
}

export interface HostQueueEditInput {
  clientMessageId: string
  version: number
  op: HostAgentQueueEditOp
  text?: string
}

/**
 * Host Agent 排队 / 插话编排（hostAgent.queue.v1）：
 * - 维护每 host 的在途计数、活动 turn origin 与内存队列；
 * - 负责受理 send（带 delivery）、queueEdit、steer 注入排水与 turn 收尾后的自动出队；
 * - 副作用（transcript 落盘、启动 runTurn、事件发送）全部经 deps 回调交由 manager 执行。
 */
export class HostAgentQueueOrchestrator {
  private readonly hosts = new Map<string, HostQueueRuntime>()
  private nextTurnToken = 0

  constructor(private readonly deps: HostQueueOrchestratorDeps) {}

  private runtimeOf(scope: HostAgentScope): HostQueueRuntime {
    const hostId = hostIdForScope(scope)
    let rt = this.hosts.get(hostId)
    if (rt === undefined) {
      rt = {
        scope,
        queue: new HostAgentMessageQueue(),
        inflight: 0,
        activeOrigin: null,
        activeSteerLocked: false,
        activeToken: null,
        accepted: new Map(),
      }
      this.hosts.set(hostId, rt)
    }
    return rt
  }

  private warn(message: string): void {
    this.deps.logWarning?.(message)
  }

  private emitQueue(rt: HostQueueRuntime): void {
    this.deps.emit(hostIdForScope(rt.scope), rt.scope, {
      type: 'queue',
      items: rt.queue.snapshot({ allowSteer: rt.activeOrigin !== 'event' && !rt.activeSteerLocked }),
    })
  }

  private rememberAccepted(
    rt: HostQueueRuntime,
    clientMessageId: string,
    outcome: HostAgentSendOutcome,
    acceptedSeq?: number,
  ): void {
    rt.accepted.set(
      clientMessageId,
      acceptedSeq !== undefined ? { outcome, acceptedSeq } : { outcome },
    )
    while (rt.accepted.size > MAX_ACCEPTED_SEND_RECORDS) {
      const oldest = rt.accepted.keys().next().value
      if (oldest === undefined) break
      rt.accepted.delete(oldest)
    }
  }

  private startTurn(
    scope: HostAgentScope,
    text: string,
    attachments?: readonly ChatAttachment[],
    replyTo?: HostAgentReplyContext,
  ): number {
    const seq = this.deps.appendUserEntry(scope, text, attachments, replyTo)
    this.deps.launchUserTurn(scope, text, seq, attachments, replyTo)
    return seq
  }

  /** 逐项持久化成功后再移除；失败则保留该项并暂停队列。 */
  private persistAndLaunch(rt: HostQueueRuntime, entry: HostQueueEntry): boolean {
    let seq: number
    try {
      seq = this.deps.appendUserEntry(rt.scope, entry.text, entry.attachments, entry.replyTo)
    } catch (error) {
      rt.queue.setPaused(true)
      this.warn(
        `hostAgent queue persist failed (${entry.clientMessageId}): ${String(error)}`,
      )
      this.emitQueue(rt)
      return false
    }
    rt.queue.remove(entry.clientMessageId)
    this.emitQueue(rt)
    try {
      this.deps.launchUserTurn(rt.scope, entry.text, seq, entry.attachments, entry.replyTo)
      return true
    } catch (error) {
      rt.queue.unshift(entry)
      rt.queue.setPaused(true)
      this.warn(
        `hostAgent queue launch failed (${entry.clientMessageId}): ${String(error)}`,
      )
      this.emitQueue(rt)
      return false
    }
  }

  snapshot(scope: HostAgentScope): HostAgentQueueItem[] {
    const rt = this.runtimeOf(scope)
    return rt.queue.snapshot({ allowSteer: rt.activeOrigin !== 'event' && !rt.activeSteerLocked })
  }

  isBusy(scope: HostAgentScope): boolean {
    return this.runtimeOf(scope).inflight > 0
  }

  hasPending(scope: HostAgentScope): boolean {
    return (this.hosts.get(hostIdForScope(scope))?.queue.size ?? 0) > 0
  }

  /** runTurn 进入时调用（同步执行，早于任何 await）。 */
  turnStarted(scope: HostAgentScope): void {
    this.runtimeOf(scope).inflight += 1
  }

  /** 真正获得 turnLock、开始执行时调用；返回用于锁内退出的令牌。 */
  turnEntered(
    scope: HostAgentScope,
    origin: HostTurnOrigin,
    options?: { disallowSteer?: boolean },
  ): number {
    const rt = this.runtimeOf(scope)
    rt.activeOrigin = origin
    rt.activeSteerLocked = options?.disallowSteer === true
    rt.activeToken = ++this.nextTurnToken
    if (rt.queue.size > 0) this.emitQueue(rt)
    return rt.activeToken
  }

  /** 锁内退出：仅当令牌仍匹配时清除 activeOrigin，避免清掉下一轮。 */
  turnExited(scope: HostAgentScope, token: number): void {
    const rt = this.runtimeOf(scope)
    if (rt.activeToken !== token) return
    rt.activeOrigin = null
    rt.activeSteerLocked = false
    rt.activeToken = null
    if (rt.queue.size > 0) this.emitQueue(rt)
  }

  /**
   * runTurn 收尾（在途计数归零之后）：未消费 steer 降级回队首；
   * 用户轮失败 / 中止则暂停自动消费，否则取消暂停；随后尝试出队下一项。
   */
  turnFinished(scope: HostAgentScope, origin: HostTurnOrigin, ok: boolean): void {
    const rt = this.runtimeOf(scope)
    rt.inflight = Math.max(0, rt.inflight - 1)
    rt.queue.demoteSteersToFront()
    rt.queue.setPaused(origin === 'user' && !ok)
    if (rt.queue.size > 0) this.emitQueue(rt)
    try {
      this.startNextIfIdle(rt)
    } catch (error) {
      rt.queue.setPaused(true)
      this.warn(`hostAgent auto-dequeue failed: ${String(error)}`)
      this.emitQueue(rt)
    }
  }

  private startNextIfIdle(rt: HostQueueRuntime): void {
    if (this.deps.isStopped() || this.deps.isDraining?.() === true || rt.inflight > 0 || rt.queue.paused) return
    const next = rt.queue.peekFirst()
    if (next === undefined) return
    this.persistAndLaunch(rt, next)
  }

  /** 受理带 delivery 的 send：空闲即开始；运行中按 delivery 入队或挂起插话。 */
  submit(scope: HostAgentScope, input: HostSendQueueInput): HostSendQueueResult {
    const rt = this.runtimeOf(scope)
    const hostId = hostIdForScope(scope)
    const clientMessageId = input.clientMessageId ?? randomUUID()
    const prior = rt.accepted.get(clientMessageId)
    if (prior !== undefined) {
      return { hostId, clientMessageId, ...prior }
    }
    const draining = this.deps.isDraining?.() === true
    if (rt.inflight === 0) {
      if (draining) {
        const seq = this.deps.appendUserEntry(rt.scope, input.text, input.attachments, input.replyTo)
        this.deps.deferPendingTurn?.(rt.scope, input.text, seq, input.attachments)
        this.rememberAccepted(rt, clientMessageId, 'queued', seq)
        return { hostId, clientMessageId, outcome: 'queued', acceptedSeq: seq }
      }
      const seq = this.startTurn(rt.scope, input.text, input.attachments, input.replyTo)
      this.rememberAccepted(rt, clientMessageId, 'started', seq)
      return { hostId, clientMessageId, outcome: 'started', acceptedSeq: seq }
    }
    const steer =
      !draining && input.delivery === 'steer' && rt.activeOrigin === 'user' && !rt.activeSteerLocked
    rt.queue.enqueue({
      clientMessageId,
      text: input.text,
      delivery: steer ? 'steer' : 'queue',
      ...(input.attachments !== undefined && input.attachments.length > 0
        ? { attachments: input.attachments }
        : {}),
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
    })
    const outcome: HostAgentSendOutcome = steer ? 'steered' : 'queued'
    this.rememberAccepted(rt, clientMessageId, outcome)
    this.emitQueue(rt)
    return { hostId, clientMessageId, outcome }
  }

  /**
   * 排空本 host 待注入插话（含附件与引用元数据）：
   * - 若当前段已有助手文本、思考或工具调用，先落一条分段 assistant 条目；
   * - 逐项落用户条目成功后才移除，失败保留并暂停队列；
   * - 单次注入总量受 `MAX_STEER_INJECT_CHARS` 限制（至少 1 条）。
   */
  drainSteerEntries(
    hostId: string,
    segment?: HostSteerSegment,
  ): { entries: DrainedSteerEntry[]; segmented: boolean; segmentSeq?: number } {
    const rt = this.hosts.get(hostId)
    if (rt === undefined) return { entries: [], segmented: false }
    const steers = rt.queue.steerEntries()
    if (steers.length === 0) return { entries: [], segmented: false }

    const seg = segment ?? { text: '', toolCalls: [] }
    let segmented = false
    let segmentSeq: number | undefined
    if (
      seg.text.trim().length > 0 ||
      (seg.reasoning !== undefined && seg.reasoning.trim().length > 0) ||
      seg.toolCalls.length > 0
    ) {
      try {
        const resSeq = this.deps.appendAssistantSegment(rt.scope, seg)
        if (typeof resSeq === 'number' && Number.isInteger(resSeq) && resSeq > 0) {
          segmentSeq = resSeq
        }
        segmented = true
      } catch (error) {
        rt.queue.setPaused(true)
        this.warn(`hostAgent steer segment persist failed: ${String(error)}`)
        this.emitQueue(rt)
        return { entries: [], segmented: false }
      }
    }

    const entries: DrainedSteerEntry[] = []
    let totalChars = 0
    for (const entry of steers) {
      if (entries.length > 0 && totalChars + entry.text.length > MAX_STEER_INJECT_CHARS) break
      let userSeq: number
      try {
        userSeq = this.deps.appendUserEntry(rt.scope, entry.text, entry.attachments, entry.replyTo)
      } catch (error) {
        rt.queue.setPaused(true)
        this.warn(`hostAgent steer persist failed (${entry.clientMessageId}): ${String(error)}`)
        break
      }
      rt.queue.remove(entry.clientMessageId)
      totalChars += entry.text.length
      entries.push({
        text: entry.text,
        ...(Number.isInteger(userSeq) && userSeq > 0 ? { seq: userSeq } : {}),
        ...(entry.attachments !== undefined && entry.attachments.length > 0
          ? { attachments: entry.attachments }
          : {}),
        ...(entry.replyTo !== undefined ? { replyTo: entry.replyTo } : {}),
      })
    }
    this.emitQueue(rt)
    return {
      entries,
      segmented,
      ...(segmentSeq !== undefined ? { segmentSeq } : {}),
    }
  }

  drainSteer(hostId: string, segment?: HostSteerSegment): HostSteerDrainResult {
    const { entries, segmented } = this.drainSteerEntries(hostId, segment)
    return {
      texts: entries.map(entry => `${HOST_STEER_PREFIX}${entry.text}`),
      segmented,
    }
  }

  queueEdit(scope: HostAgentScope, input: HostQueueEditInput): HostAgentQueueEditResponse {
    const rt = this.runtimeOf(scope)
    const hostId = hostIdForScope(scope)
    if (input.op === 'replace') {
      if (input.text === undefined) {
        throw new BrokerRequestError('BAD_REQUEST', 'replace 必须携带 text')
      }
    } else if (input.text !== undefined) {
      throw new BrokerRequestError('BAD_REQUEST', `${input.op} 不允许携带 text`)
    }
    const item = rt.queue.find(input.clientMessageId)
    if (item === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `未找到排队项：${input.clientMessageId}`)
    }
    if (item.version !== input.version) {
      throw new BrokerRequestError('CONFLICT', `排队项版本已变化（当前 ${item.version}）`)
    }
    switch (input.op) {
      case 'cancel':
        rt.queue.remove(input.clientMessageId)
        break
      case 'replace':
        rt.queue.replaceText(input.clientMessageId, input.text ?? '')
        break
      case 'steer':
        this.steerEdit(rt, input.clientMessageId)
        break
    }
    this.emitQueue(rt)
    return { hostId, items: this.snapshot(rt.scope) }
  }

  private steerEdit(rt: HostQueueRuntime, clientMessageId: string): void {
    if (rt.inflight === 0) {
      const entry = rt.queue.find(clientMessageId)
      if (entry === undefined) return
      rt.queue.setPaused(false)
      if (!this.persistAndLaunch(rt, entry)) {
        throw new BrokerRequestError('INTERNAL', '启动排队项失败，已保留并暂停队列')
      }
      return
    }
    if (rt.activeOrigin === 'user' && !rt.activeSteerLocked) {
      rt.queue.markSteer(clientMessageId)
      return
    }
    throw new BrokerRequestError(
      'CONFLICT',
      rt.activeOrigin === 'event'
        ? '后台事件轮运行中暂不支持插话，消息将保持排队'
        : rt.activeSteerLocked
          ? '重启恢复收尾中暂不支持插话，消息将保持排队并在恢复后立即执行'
          : '当前轮尚未开始，插话暂不可用，消息将保持排队',
    )
  }

  /** 排空收尾时提取并清空尚未消费的插话/排队消息，供持久化并在重启后按原顺序恢复执行。 */
  drainPendingForShutdown(scope: HostAgentScope): HostQueueEntry[] {
    const rt = this.hosts.get(hostIdForScope(scope))
    if (rt === undefined || rt.queue.isEmpty()) return []
    rt.queue.demoteSteersToFront()
    const drained: HostQueueEntry[] = []
    let next = rt.queue.takeFirst()
    while (next !== undefined) {
      drained.push(next)
      next = rt.queue.takeFirst()
    }
    rt.queue.setPaused(false)
    this.emitQueue(rt)
    return drained
  }

  /** 清空指定作用域的排队 / 插话队列并向在线订阅端广播空快照（clearContext 用）。 */
  clearScope(scope: HostAgentScope): void {
    const rt = this.hosts.get(hostIdForScope(scope))
    if (rt === undefined) return
    rt.queue.clear()
    rt.queue.setPaused(false)
    rt.accepted.clear()
    this.emitQueue(rt)
  }

  /** `hostAgent.stop` 时清空全部队列。 */
  clearAll(): void {
    for (const rt of this.hosts.values()) {
      rt.queue.clear()
      rt.accepted.clear()
    }
  }
}
