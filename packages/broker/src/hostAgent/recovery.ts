import type {
  HostAgentScope,
  HostAgentToolCallInfo,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import type {
  HostCheckpointStore,
  HostPendingTurnRecord,
  HostRecoveryState,
  HostTurnCheckpoint,
  HostTurnInterruptReason,
} from './checkpointStore.js'
import type { HostControlEvent } from './eventBus.js'
import { safeSliceChars } from './store.js'

export const MAX_HOST_TURN_RESUME_ATTEMPTS = 2
export const MAX_HOST_RECOVERY_AGE_MS = 24 * 60 * 60_000
export const DEFAULT_HOST_STOP_DRAIN_MS = 2_500
export const DEFAULT_HOST_ABORT_GRACE_MS = 800

const EMPTY_SEQ_SET: ReadonlySet<number> = new Set<number>()

/** 管理各 hostId 的待执行 seq 集合与尚未获取 turnLock 的排队 Turn 记录。 */
export class HostTurnQueueTracker {
  private readonly pendingSeqs = new Map<string, Set<number>>()
  private readonly queuedTurns = new Map<string, Map<number, HostPendingTurnRecord>>()

  addPendingSeq(hostId: string, seq: number): void {
    let set = this.pendingSeqs.get(hostId)
    if (set === undefined) {
      set = new Set<number>()
      this.pendingSeqs.set(hostId, set)
    }
    set.add(seq)
  }

  removePendingSeq(hostId: string, seq: number): void {
    const set = this.pendingSeqs.get(hostId)
    if (set === undefined) return
    set.delete(seq)
    if (set.size === 0) this.pendingSeqs.delete(hostId)
  }

  getPendingSeqs(hostId: string): ReadonlySet<number> {
    return this.pendingSeqs.get(hostId) ?? EMPTY_SEQ_SET
  }

  trackQueued(record: HostPendingTurnRecord): void {
    let map = this.queuedTurns.get(record.hostId)
    if (map === undefined) {
      map = new Map<number, HostPendingTurnRecord>()
      this.queuedTurns.set(record.hostId, map)
    }
    map.set(record.currentSeq, record)
  }

  untrackQueued(hostId: string, currentSeq: number): void {
    const map = this.queuedTurns.get(hostId)
    if (map === undefined) return
    map.delete(currentSeq)
    if (map.size === 0) this.queuedTurns.delete(hostId)
  }

  flushQueuedToDisk(checkpoints: HostCheckpointStore, nowIso: string): void {
    for (const map of this.queuedTurns.values()) {
      for (const rec of map.values()) checkpoints.enqueuePendingTurn(rec, nowIso)
    }
  }

  clear(): void {
    this.pendingSeqs.clear()
    this.queuedTurns.clear()
  }
}

function summarizeToolCallsForPrompt(calls: readonly HostAgentToolCallInfo[]): string {
  return calls
    .slice(-16)
    .map((tc, idx) => {
      const status = tc.isError === true ? '失败' : '成功'
      const inputBrief = safeSliceChars(tc.inputJson.replace(/[\r\n]+/g, ' '), 240)
      const outBrief = safeSliceChars((tc.outputText ?? '').replace(/[\r\n]+/g, ' '), 400)
      return `${idx + 1}. ${tc.name}(${inputBrief}) -> [${status}] ${outBrief}`
    })
    .join('\n')
}

function reasonLabel(reason: HostTurnInterruptReason): string {
  if (reason === 'broker_updating') return 'Broker 热更新切换'
  if (reason === 'broker_restarting') return 'Broker 服务重启'
  return 'Broker 进程异常退出'
}

/**
 * 为被中断后自动续跑的 Turn 构造带断点上下文的 live tail 载荷：
 * - 无已执行工具与部分文本时，轻量提示重启恢复并直接重放原请求；
 * - 已执行过工具（尤其是写操作 mutation）时，附带已完成工具摘要与防重约束。
 */
export function buildRecoveryTailPayload(
  payloadText: string,
  checkpoint: HostTurnCheckpoint,
): string {
  const hasTools = checkpoint.toolCalls.length > 0
  const hasPartial = checkpoint.partialText.trim().length > 0
  const cause = reasonLabel(checkpoint.reason)

  if (!hasTools && !hasPartial) {
    return [
      `【系统恢复通知】本轮对话在启动阶段因「${cause}」中断，现已在新进程自动续跑（第 ${checkpoint.resumeAttempt} 次恢复），请继续完成原始请求。`,
      '',
      payloadText,
    ].join('\n')
  }

  const sections: string[] = [
    `【系统恢复通知】本轮对话在执行第 ${Math.max(1, checkpoint.stepsCompleted)} 步时因「${cause}」中断，现已自动续跑（第 ${checkpoint.resumeAttempt} 次恢复）。`,
    `【原始请求】\n${payloadText}`,
  ]

  if (hasTools) {
    sections.push(`【中断前已执行的工具与结果】\n${summarizeToolCallsForPrompt(checkpoint.toolCalls)}`)
  }
  if (hasPartial) {
    sections.push(
      `【中断前已生成的部分输出（供衔接参考）】\n${safeSliceChars(checkpoint.partialText.trim(), 2000)}`,
    )
  }

  if (checkpoint.hasExecutedMutation) {
    sections.push(
      '【严格约束】以上涉及修改/派发类操作已在重启前实际执行，本轮续跑已锁定只读与安全汇总权限（禁止重复创建任务、重复审批或重复发送指令）。请结合当前实时状态板与已完成工具结果，直接向用户给出清晰完整的收尾汇报。',
    )
  } else {
    sections.push(
      '【续跑指引】以上工具结果与部分草稿已完成，请直接基于最新状态板衔接完成本轮任务，避免重复无意义的查询或重复开场白。',
    )
  }

  return sections.join('\n\n')
}

/** 超过最大自动续跑上限时落盘的友好兜底回复。 */
export function buildExhaustedRecoveryMessage(checkpoint: HostTurnCheckpoint): string {
  const parts: string[] = []
  if (checkpoint.partialText.trim().length > 0) {
    parts.push(checkpoint.partialText.trim())
  }
  if (checkpoint.toolCalls.length > 0) {
    parts.push(
      `中断前已完成 ${checkpoint.toolCalls.length} 个工具调用：${checkpoint.toolCalls.map(c => c.name).join('、')}。`,
    )
  }
  parts.push(
    `（本轮对话因 Broker 连续重启已达自动续跑上限 ${MAX_HOST_TURN_RESUME_ATTEMPTS} 次，已停止自动重试；请确认当前状态后重新发送指令。）`,
  )
  return parts.join('\n\n')
}

/** 幂等校验：检查目标 seq 是否在中断后实际已经落盘了对应的 assistant 回复。 */
export function isTurnSeqAlreadyAnswered(
  entries: readonly HostAgentTranscriptEntry[],
  currentSeq: number,
  sinceIso: string,
): boolean {
  const sinceMs = Date.parse(sinceIso)
  return entries.some(entry => {
    if (entry.seq <= currentSeq || entry.kind !== 'assistant') return false
    if (!Number.isFinite(sinceMs)) return true
    const entryMs = Date.parse(entry.at)
    return !Number.isFinite(entryMs) || entryMs >= sinceMs
  })
}

export interface HostAgentDrainOptions {
  timeoutMs: number
  reason: 'broker_updating' | 'broker_restarting'
  abortGraceMs?: number
  pollMs?: number
  onProgress?: (detail: string) => void
}

export interface RecoverHostAgentsDeps {
  checkpoints: HostCheckpointStore
  isManagedScope: (scope: HostAgentScope) => boolean
  isStoppedOrDraining: () => boolean
  now: () => Date
  logger: Logger
  readAllTranscript: (hostId: string) => HostAgentTranscriptEntry[]
  registerPendingSeqs: (hostId: string, seqs: readonly number[]) => void
  clearPendingSeqs: (hostId: string, seqs: readonly number[]) => void
  appendExhaustedRecovery: (checkpoint: HostTurnCheckpoint, text: string) => Promise<void>
  resumeInterruptedTurn: (checkpoint: HostTurnCheckpoint) => Promise<void>
  runPendingTurn: (pending: HostPendingTurnRecord) => Promise<void>
  republishEvent: (event: HostControlEvent) => void
  maxRecoveryAgeMs?: number
  maxResumeAttempts?: number
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

/** 等待当前所有活跃 Promise 在指定超时内完成，并在超时前定期回调排空进度。 */
export async function waitForActiveTurns(input: {
  getActivePromises: () => readonly Promise<unknown>[]
  timeoutMs: number
  pollMs?: number
  onProgress?: (detail: string) => void
}): Promise<boolean> {
  const pollMs = Math.max(10, input.pollMs ?? 200)
  const deadline = Date.now() + Math.max(0, input.timeoutMs)
  let lastCount = -1
  let lastReportAt = 0

  while (true) {
    const active = input.getActivePromises()
    if (active.length === 0) return true
    const now = Date.now()
    if (input.onProgress !== undefined && (active.length !== lastCount || now - lastReportAt >= 1_000)) {
      lastCount = active.length
      lastReportAt = now
      const remainSec = Math.max(0, Math.ceil((deadline - now) / 1_000))
      input.onProgress(
        `waiting for ${active.length} active Host Agent turn${active.length > 1 ? 's' : ''} (${remainSec}s left)`,
      )
    }
    const remaining = deadline - now
    if (remaining <= 0) return false
    await Promise.race([Promise.allSettled(active), sleepMs(Math.min(pollMs, remaining))])
  }
}

export async function executeHostDrain(
  opts: HostAgentDrainOptions,
  hooks: {
    beginDrain: (reason: 'broker_updating' | 'broker_restarting') => void
    getActivePromises: () => readonly Promise<unknown>[]
    flushEventBusAndQueues: () => void
    abortAllForShutdown: (reason: 'broker_updating' | 'broker_restarting') => void
    finalizeStop: () => void
    logger: Logger
  },
): Promise<void> {
  hooks.beginDrain(opts.reason)
  const drained = await waitForActiveTurns({
    getActivePromises: hooks.getActivePromises,
    timeoutMs: opts.timeoutMs,
    ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}),
    ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}),
  })
  hooks.flushEventBusAndQueues()
  if (!drained) {
    const remaining = hooks.getActivePromises()
    hooks.logger.info(
      `hostAgent drain timeout (${opts.timeoutMs}ms, reason=${opts.reason}), aborting ${remaining.length} active turn(s) for checkpoint recovery`,
    )
    hooks.abortAllForShutdown(opts.reason)
    await waitForActiveTurns({
      getActivePromises: hooks.getActivePromises,
      timeoutMs: opts.abortGraceMs ?? DEFAULT_HOST_ABORT_GRACE_MS,
      pollMs: 25,
    })
  }
  hooks.flushEventBusAndQueues()
  hooks.finalizeStop()
}

/**
 * Broker 启动就绪后扫描并恢复所有 Host Agent 的磁盘检查点与待处理队列。
 * - 不同 hostId 并发恢复；同一 hostId 内严格串行：interruptedTurn → pendingTurns → pendingEvents。
 * - 若恢复期间再次触发停机/排空，安全退出并保留尚未完成的磁盘记录供下次继续。
 */
export async function recoverAllHostAgents(deps: RecoverHostAgentsDeps): Promise<number> {
  const states = deps.checkpoints.listAll()
  if (states.length === 0) return 0

  const maxAgeMs = deps.maxRecoveryAgeMs ?? MAX_HOST_RECOVERY_AGE_MS
  const maxAttempts = deps.maxResumeAttempts ?? MAX_HOST_TURN_RESUME_ATTEMPTS
  const nowMs = deps.now().getTime()

  let recoveredHosts = 0
  await Promise.all(
    states.map(async state => {
      if (deps.isStoppedOrDraining()) return
      if (!deps.isManagedScope(state.scope)) {
        deps.logger.warn(`hostAgent recovery skipped unmanaged scope (${state.hostId})`)
        deps.checkpoints.clear(state.hostId)
        return
      }
      const updatedMs = Date.parse(state.updatedAt)
      if (Number.isFinite(updatedMs) && nowMs - updatedMs > maxAgeMs) {
        deps.logger.info(`hostAgent recovery expired (${state.hostId}, updatedAt=${state.updatedAt})`)
        deps.checkpoints.clear(state.hostId)
        return
      }
      recoveredHosts += 1
      await recoverSingleHost(state, deps, maxAttempts)
    }),
  )
  return recoveredHosts
}

async function recoverSingleHost(
  state: HostRecoveryState,
  deps: RecoverHostAgentsDeps,
  maxAttempts: number,
): Promise<void> {
  const { hostId } = state
  const preRegisteredSeqs: number[] = []
  if (state.interruptedTurn !== undefined) preRegisteredSeqs.push(state.interruptedTurn.currentSeq)
  for (const pending of state.pendingTurns) preRegisteredSeqs.push(pending.currentSeq)
  deps.registerPendingSeqs(hostId, preRegisteredSeqs)

  try {
    if (state.interruptedTurn !== undefined) {
      if (deps.isStoppedOrDraining()) return
      const cp = state.interruptedTurn
      const transcript = deps.readAllTranscript(hostId)
      if (isTurnSeqAlreadyAnswered(transcript, cp.currentSeq, cp.startedAt)) {
        deps.checkpoints.clearInterruptedTurn(hostId, cp.currentSeq, deps.now().toISOString())
        deps.clearPendingSeqs(hostId, [cp.currentSeq])
      } else if (cp.resumeAttempt >= maxAttempts) {
        deps.logger.warn(
          `hostAgent recovery exhausted (${hostId}, seq=${cp.currentSeq}, attempts=${cp.resumeAttempt})`,
        )
        await deps.appendExhaustedRecovery(cp, buildExhaustedRecoveryMessage(cp))
        deps.checkpoints.clearInterruptedTurn(hostId, cp.currentSeq, deps.now().toISOString())
        deps.clearPendingSeqs(hostId, [cp.currentSeq])
      } else {
        deps.logger.info(
          `hostAgent resuming interrupted turn (${hostId}, seq=${cp.currentSeq}, attempt=${cp.resumeAttempt + 1})`,
        )
        await deps.resumeInterruptedTurn({
          ...cp,
          resumeAttempt: cp.resumeAttempt + 1,
        })
      }
    }

    for (const pending of state.pendingTurns) {
      if (deps.isStoppedOrDraining()) return
      deps.logger.info(`hostAgent running deferred turn (${hostId}, seq=${pending.currentSeq})`)
      await deps.runPendingTurn(pending)
    }

    if (state.pendingEvents.length > 0 && !deps.isStoppedOrDraining()) {
      const latest = deps.checkpoints.read(hostId)
      if (latest !== null && latest.pendingEvents.length > 0) {
        const eventsToReplay = [...latest.pendingEvents]
        deps.checkpoints.write({
          ...latest,
          updatedAt: deps.now().toISOString(),
          pendingEvents: [],
        })
        for (const ev of eventsToReplay) {
          if (deps.isStoppedOrDraining()) break
          deps.republishEvent(ev)
        }
      }
    }
  } finally {
    deps.clearPendingSeqs(hostId, preRegisteredSeqs)
  }
}
