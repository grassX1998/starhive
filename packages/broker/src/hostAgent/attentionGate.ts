import type {
  HostAgentStateBoard,
  HostAgentTaskDigest,
  TaskDeliveryState,
  TaskRemoteStatus,
} from '@starhive/protocol'

import type { HostControlEvent } from './eventBus.js'

const ACTIVE_AUTOPILOT_PHASES = new Set<string>([
  'watching',
  'fixing_ci',
  'resolving_conflict',
  'merging',
])

const CI_AUTOPILOT_HANDLING_PHASES = new Set<string>([
  'fixing_ci',
  'resolving_conflict',
  'merging',
])

/**
 * 判断任务当前是否处于 PR 自动合并、CI 运行中或 DeliveryAutopilot 自动处理阶段。
 * 处于该阶段时的常规完成事件仅需刷新状态板，无需消耗 Token 唤醒 LLM。
 */
export function isTaskAutoHandledByDeliveryOrCi(
  remote: TaskRemoteStatus | null | undefined,
  delivery: TaskDeliveryState | null | undefined,
): boolean {
  const effectiveDelivery = delivery ?? remote?.delivery ?? null
  if (effectiveDelivery !== null) {
    if (effectiveDelivery.phase === 'paused') return false
    if (ACTIVE_AUTOPILOT_PHASES.has(effectiveDelivery.phase)) return true
  }
  const pr = remote?.pr
  if (pr === undefined || pr.state !== 'open' || pr.draft === true) return false
  const autoMerge = effectiveDelivery?.policy.autoMerge === true || pr.autoMergeEnabled === true
  if (autoMerge) return true
  const ciState = remote?.ci.state
  return ciState === 'pending' || ciState === 'running'
}

/** 判断开放 PR 的 CI 失败是否正由 DeliveryAutopilot 自动接管修复（避免重复唤醒 LLM）。 */
export function isCiFailureHandledByAutopilot(
  delivery: TaskDeliveryState | null | undefined,
): boolean {
  if (delivery === null || delivery === undefined) return false
  if (CI_AUTOPILOT_HANDLING_PHASES.has(delivery.phase)) return true
  return delivery.phase === 'watching' && delivery.policy.autoFixCi === true
}

function isBoardTaskAutoHandled(task: HostAgentTaskDigest): boolean {
  if (task.deliveryPhase === 'paused') return false
  if (task.deliveryPhase !== undefined && ACTIVE_AUTOPILOT_PHASES.has(task.deliveryPhase)) {
    return true
  }
  if (task.prState !== 'open' || task.prDraft === true) return false
  if (task.autoMerge === true) return true
  return task.ciState === 'pending' || task.ciState === 'running'
}

function extractDecisionRequestId(ev: HostControlEvent): string | undefined {
  if (ev.requestId !== undefined && ev.requestId.length > 0) return ev.requestId
  if (ev.dedupeKey === undefined) return undefined
  // 兼容 q:<chatId>:<requestId> / ap:<chatId>:<requestId> / rem-q:<dev>:<chatId>:<requestId>
  const localMatch = /^(?:q|ap):[^:]+:(.+)$/.exec(ev.dedupeKey)
  if (localMatch?.[1]) return localMatch[1]
  const remoteMatch = /^rem-(?:q|ap):[^:]+:[^:]+:(.+)$/.exec(ev.dedupeKey)
  if (remoteMatch?.[1]) return remoteMatch[1]
  return undefined
}

/** 复核本地 task.decision_needed 对应的 requestId 在最新状态板中是否仍处于待处理状态。 */
export function isDecisionStillPending(
  ev: HostControlEvent,
  board: HostAgentStateBoard,
): boolean {
  // 远端任务的状态板来自周期拉取快照，存在最终一致延迟，不以本地快照误杀远端实时决策事件
  if (ev.deviceId !== undefined) return true
  const reqId = extractDecisionRequestId(ev)
  if (reqId === undefined) return true
  return board.pendingDecisions.some(
    d =>
      d.requestId === reqId &&
      (ev.chatId === undefined || d.chatId === ev.chatId) &&
      d.deviceId === undefined,
  )
}

function findBoardTask(
  ev: HostControlEvent,
  board: HostAgentStateBoard,
): HostAgentTaskDigest | undefined {
  if (ev.chatId === undefined) return undefined
  return board.activeTasks.find(
    t => t.chatId === ev.chatId && (t.deviceId ?? '') === (ev.deviceId ?? ''),
  )
}

/**
 * 判断单条事件在最新状态板下是否应被 0-Token AttentionGate 静默过滤（不唤醒 LLM）。
 */
export function shouldSuppressEventByAttentionGate(
  ev: HostControlEvent,
  board: HostAgentStateBoard,
): boolean {
  if (ev.source === 'task.decision_needed') {
    return !isDecisionStillPending(ev, board)
  }
  const task = findBoardTask(ev, board)
  if (ev.source === 'task.stalled') {
    // 远端任务的状态板来自周期拉取快照，存在最终一致延迟，不误杀远端 task.stalled；
    // 且严禁被 autoHandledByDeliveryOrCi 静默吞掉。
    if (ev.deviceId !== undefined) return false
    if (task === undefined && ev.chatId !== undefined) return true
    if (task !== undefined && (task.turnState !== 'running' || task.stallLevel === 'none')) return true
    return false
  }
  if (ev.source === 'task.completed') {
    if (task === undefined && ev.chatId !== undefined && ev.deviceId === undefined) return true
    if (ev.notifyOn === 'silent') return true
    if (
      task !== undefined &&
      (task.turnState === 'running' || (task.runningSubagents ?? 0) + (task.runningBgTasks ?? 0) > 0)
    ) {
      return true
    }
    if (ev.notifyOn === 'every_turn') return false
    if (ev.autoHandledByDeliveryOrCi === true) return true
    return task !== undefined && isBoardTaskAutoHandled(task)
  }
  if (task === undefined) {
    // 刚由 evaluateEventBatchAttentionGate 自动安全归档并显式放行汇报的 task.pr_merged 事件，
    // 目标任务已从 board.activeTasks 移除属预期态，须在启动前/落盘前 areTriggerEventsStale 复核中放行。
    if (ev.source === 'task.pr_merged' && ev.autoArchived === true) {
      return ev.notifyOn === 'silent'
    }
    // 已归档/关闭/回滚的本地任务在最新状态板中无对应活跃记录，其延迟/孤儿事件静默拦截免唤醒 LLM；
    // 远端任务的状态板来自周期拉取快照，存在最终一致延迟，不以本地快照误杀远端事件。
    if (
      ev.chatId !== undefined &&
      ev.deviceId === undefined &&
      (ev.source === 'task.error' ||
        ev.source === 'task.pr_merged' ||
        ev.source === 'task.ci_failed' ||
        ev.source === 'task.delivery_paused')
    ) {
      return true
    }
    return false
  }
  if (ev.source === 'task.delivery_paused') {
    if (task.prState === 'merged') return true
    if (task.deliveryPhase !== undefined && task.deliveryPhase !== 'paused') return true
  }
  if (ev.source === 'task.ci_failed') {
    if (task.prState === 'merged') return true
    if (task.ciState === 'passed' || task.ciState === 'pending' || task.ciState === 'running') {
      return true
    }
    if (task.deliveryPhase !== undefined && CI_AUTOPILOT_HANDLING_PHASES.has(task.deliveryPhase)) {
      return true
    }
  }
  return false
}

/**
 * executeHostTurn 启动前复核：若全部触发事件在最新状态板下均已解决或被门控拦截，跳过本轮 LLM 调用。
 */
export function areTriggerEventsStale(
  triggerEvents: readonly HostControlEvent[] | undefined,
  board: HostAgentStateBoard,
): boolean {
  if (triggerEvents === undefined || triggerEvents.length === 0) return false
  return triggerEvents.every(ev => shouldSuppressEventByAttentionGate(ev, board))
}

export interface AttentionGateBatchResult {
  wakeEvents: HostControlEvent[]
  autoArchivedSummaries: string[]
  suppressedCount: number
}

/**
 * 0-Token AttentionGate 批处理过滤：
 * 1. 已解决的 decision_needed、CI/AutoMerge/Autopilot 处理中的事件仅刷新状态板不唤醒 LLM（`every_turn` 例外）；
 * 2. 本地已合并的隔离 Task（task.pr_merged）先由确定性逻辑安全归档（force=false）：
 *    - Mission 阶段任务、Cron 巡检任务及 `notifyOn: 'silent'` 任务保持 0 次唤醒；
 *    - 普通单任务（缺省 / `'terminal'` / `'every_turn'`）归档成功后保留 1 次终态唤醒用于汇报结果（标注 `autoArchived: true`）。
 */
export async function evaluateEventBatchAttentionGate(
  events: readonly HostControlEvent[],
  board: HostAgentStateBoard,
  archiveMergedTask?: (
    ev: HostControlEvent,
  ) => Promise<{ archived: boolean; summary?: string; silent?: boolean }>,
  options?: {
    isLocalTaskActive?: (chatId: string) => Promise<boolean>
    onSuppressed?: (ev: HostControlEvent, reason: string) => void
  },
): Promise<AttentionGateBatchResult> {
  const wakeEvents: HostControlEvent[] = []
  const autoArchivedSummaries: string[] = []
  let suppressedCount = 0

  for (const ev of events) {
    if (shouldSuppressEventByAttentionGate(ev, board)) {
      options?.onSuppressed?.(ev, 'attention_gate')
      suppressedCount += 1
      continue
    }
    if (
      ev.source === 'task.error' &&
      ev.chatId !== undefined &&
      ev.deviceId === undefined &&
      options?.isLocalTaskActive !== undefined
    ) {
      const alive = await options.isLocalTaskActive(ev.chatId).catch(() => false)
      if (!alive) {
        options.onSuppressed?.(ev, 'orphan_local_task_error')
        suppressedCount += 1
        continue
      }
    }
    if (
      ev.source === 'task.pr_merged' &&
      ev.chatId !== undefined &&
      ev.deviceId === undefined &&
      archiveMergedTask !== undefined
    ) {
      const res = await archiveMergedTask(ev).catch(() => ({ archived: false as const }))
      if (res.archived) {
        const isAutoRepair =
          ev.autoRepairFlowId !== undefined && ev.autoRepairFlowId.trim().length > 0
        const prPart = ev.prNumber !== undefined ? ` PR#${String(ev.prNumber)}` : ''
        const archiveSummary =
          res.summary ??
          (isAutoRepair
            ? `[自愈完成] 任务「${ev.taskTitle ?? ev.chatId}」(${ev.chatId})${prPart} 已自动合并并完成安全归档（flow: ${ev.autoRepairFlowId}）`
            : `已自动安全归档合并任务「${ev.taskTitle ?? ev.chatId}」(${ev.chatId})`)
        autoArchivedSummaries.push(archiveSummary)
        const isSilent = isAutoRepair
          ? ev.notifyOn === 'silent'
          : ev.notifyOn === 'silent' || ev.silentAutoArchive === true || res.silent === true
        if (isSilent) {
          suppressedCount += 1
          continue
        }
        wakeEvents.push({
          ...ev,
          autoArchived: true,
          summary: archiveSummary,
        })
        continue
      }
    }
    wakeEvents.push(ev)
  }

  return { wakeEvents, autoArchivedSummaries, suppressedCount }
}

export interface DecisionResolutionRef {
  chatId: string
  requestId?: string
}

/** 判断某条本地 decision_needed 触发事件是否已被指定的 decision_resolved 化解。 */
export function doesDecisionResolutionMatchEvent(
  ev: HostControlEvent,
  resolved: DecisionResolutionRef,
): boolean {
  if (ev.source !== 'task.decision_needed' || ev.deviceId !== undefined) return false
  if (ev.chatId === undefined || ev.chatId !== resolved.chatId) return false
  const evReqId = extractDecisionRequestId(ev)
  if (evReqId !== undefined && resolved.requestId !== undefined) {
    return evReqId === resolved.requestId
  }
  return true
}

/**
 * 追踪在途 event 轮次的触发事件：
 * 当 task.decision_resolved 到达且当前在途 event 轮次仅由已解决的本地 decision_needed 触发时，
 * 立即中止在途 LLM 请求并标记为 stale-aborted，防止发出过时的「待你拍板」催办。
 */
export class InFlightDecisionEventGuard {
  private active: {
    triggerEvents: readonly HostControlEvent[]
    abortCtrl: AbortController
    resolved: DecisionResolutionRef[]
    staleAborted: boolean
  } | null = null

  begin(triggerEvents: readonly HostControlEvent[] | undefined, abortCtrl: AbortController): void {
    if (triggerEvents === undefined || triggerEvents.length === 0) {
      this.active = null
      return
    }
    this.active = {
      triggerEvents,
      abortCtrl,
      resolved: [],
      staleAborted: false,
    }
  }

  end(abortCtrl: AbortController): void {
    if (this.active?.abortCtrl === abortCtrl) {
      this.active = null
    }
  }

  isStaleAborted(abortCtrl: AbortController): boolean {
    return this.active?.abortCtrl === abortCtrl && this.active.staleAborted
  }

  onDecisionResolved(ref: DecisionResolutionRef): boolean {
    const cur = this.active
    if (cur === null || cur.staleAborted) return false
    cur.resolved.push(ref)
    const allResolved = cur.triggerEvents.every(ev =>
      cur.resolved.some(item => doesDecisionResolutionMatchEvent(ev, item)),
    )
    if (!allResolved) return false
    cur.staleAborted = true
    cur.abortCtrl.abort()
    return true
  }
}
