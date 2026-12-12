import type {
  BrokerEvtBody,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSummary,
} from '@starhive/protocol'

import { listChatMetas, loadChatState, readChatMeta, type ChatMeta } from '../chat/log.js'
import type { Logger } from '../log.js'
import { readTaskDeliveryState } from '../scm/deliveryStore.js'
import { readTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import {
  DEVICE_HOST_ID,
  DEVICE_HOST_SCOPE,
  type HostAgentMetaRecord,
  type HostAgentStore,
} from './store.js'
import { taskProjectOf } from './taskBridgeHelpers.js'

/** 默认定时巡检任务自动安全回收静置宽限期：10 分钟。 */
export const DEFAULT_CRON_RECYCLE_GRACE_MS = 10 * 60 * 1000

/**
 * 判定任务是否属于允许 0-Token 自动安全回收的定时巡检 Worktree 任务：
 * 覆盖所有 `cronScout === true` 且非显式执行模式（`cronActionMode !== 'task'`）的任务，
 * 严格排除手动任务与 Cron `task` 执行模式（有 PR / 交付记录或脏改动仍由后续门禁拦截）。
 */
export function isCronInspectTaskMeta(meta: ChatMeta): boolean {
  return (
    meta.kind === 'task' &&
    meta.worktree !== undefined &&
    meta.cronScout === true &&
    meta.cronActionMode !== 'task'
  )
}

export type CronRecycleSkipReason =
  | 'stopped_or_draining'
  | 'in_flight'
  | 'not_eligible'
  | 'out_of_scope'
  | 'actively_running'
  | 'not_idle'
  | 'pending_decision'
  | 'errored_without_reply'
  | 'awaiting_confirmation'
  | 'has_pr_or_delivery'
  | 'archive_blocked'

export interface CronRecycleOutcome {
  archived: boolean
  reason?: CronRecycleSkipReason | string
}

export interface CronAutoRecycleDeps {
  brokerRoot: string
  store: HostAgentStore
  confirmations: TaskConfirmationStore
  ensureMeta: () => HostAgentMetaRecord
  isManagedProject: (projectPath: string) => boolean
  isIgnoredChat?: (chatId: string) => boolean
  isStopped: () => boolean
  isDraining: () => boolean
  isTaskActivelyRunning: (chatId: string) => Promise<boolean>
  archiveTask: (
    chatId: string,
    scope: HostAgentScope,
    force: boolean,
    origin: 'user' | 'event',
  ) => Promise<{ ok: boolean; reason?: string; projectPath?: string }>
  buildStateBoard: (scope: HostAgentScope) => Promise<HostAgentStateBoard>
  buildSummary: (meta: HostAgentMetaRecord, board: HostAgentStateBoard) => Promise<HostAgentSummary>
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  now: () => Date
  logger: Logger
}

/**
 * 定时巡检类（Cron `proposal` / `report_only`）Worktree 任务 0-Token 自动安全回收器：
 * - 任务正常进入 `idle` 后等待宽限期（默认 10 分钟），期间若重新运行、收到新消息、进入待决策或发生异常则自动取消；
 * - 宽限期满后实时复核全部保护边界（运行态、待决策、待确认、PR/Delivery 状态），
 *   并复用现有 `archiveTask(force=false, origin='event')` 安全门禁（严禁 `force=true`）；
 * - 归档成功后仅写 0-Token 归档摘要与系统动态条（`task.auto_archived`），不唤醒 Host Agent LLM。
 */
export class CronScoutAutoRecycler {
  private readonly graceMs: number
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly generations = new Map<string, number>()
  private readonly inFlight = new Set<string>()

  constructor(
    private readonly deps: CronAutoRecycleDeps,
    graceMs?: number,
  ) {
    this.graceMs = Math.max(0, Math.trunc(graceMs ?? DEFAULT_CRON_RECYCLE_GRACE_MS))
  }

  pendingCount(): number {
    return this.timers.size
  }

  hasPending(chatId: string): boolean {
    return this.timers.has(chatId)
  }

  cancel(chatId: string): void {
    this.bumpGeneration(chatId)
    const timer = this.timers.get(chatId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.timers.delete(chatId)
    }
  }

  stop(): void {
    for (const [chatId, timer] of this.timers.entries()) {
      this.bumpGeneration(chatId)
      clearTimeout(timer)
      this.timers.delete(chatId)
    }
  }

  onChatEvent(body: BrokerEvtBody<'chat.event'>): void {
    if (body.subscriptionId !== undefined) return
    if (this.deps.isStopped() || this.deps.isDraining()) return
    if (this.deps.isIgnoredChat?.(body.chatId) === true) return

    const ev = body.event
    if (
      (ev.type === 'message' && ev.message.role === 'user') ||
      ev.type === 'question_req' ||
      ev.type === 'approval_req' ||
      ev.type === 'error' ||
      (ev.type === 'turn_state' && ev.state !== 'idle')
    ) {
      this.cancel(body.chatId)
      return
    }
    if (ev.type === 'turn_state' && ev.state === 'idle') {
      const gen = this.bumpGeneration(body.chatId)
      void this.scheduleIfEligible(body.chatId, gen, this.graceMs).catch(() => undefined)
    }
  }

  /** 启动时反熵扫描：为重启前已进入空闲的 Cron 巡检任务补挂剩余宽限期定时器。 */
  async scanPendingOnStart(): Promise<void> {
    if (this.deps.isStopped() || this.deps.isDraining()) return
    const metas = await listChatMetas(this.deps.brokerRoot).catch(() => [])
    const nowMs = this.deps.now().getTime()
    for (const meta of metas) {
      if (meta.archived === true || meta.closedAt !== undefined) continue
      if (this.deps.isIgnoredChat?.(meta.chatId) === true) continue
      if (!isCronInspectTaskMeta(meta)) continue
      const proj = taskProjectOf(meta)
      if (!this.deps.isManagedProject(proj)) continue
      if (this.timers.has(meta.chatId) || this.inFlight.has(meta.chatId)) continue
      const updatedMs = Date.parse(meta.updatedAt)
      const elapsedMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0
      const delayMs = Math.max(0, this.graceMs - elapsedMs)
      const gen = this.bumpGeneration(meta.chatId)
      await this.scheduleIfEligible(meta.chatId, gen, delayMs).catch(() => undefined)
    }
  }

  private bumpGeneration(chatId: string): number {
    const next = (this.generations.get(chatId) ?? 0) + 1
    this.generations.set(chatId, next)
    return next
  }

  private async scheduleIfEligible(chatId: string, expectedGen: number, delayMs: number): Promise<void> {
    if (this.deps.isStopped() || this.deps.isDraining()) return
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    if (meta === null || meta.archived === true || meta.closedAt !== undefined) return
    if (!isCronInspectTaskMeta(meta)) return
    const proj = taskProjectOf(meta)
    if (!this.deps.isManagedProject(proj)) return
    if (this.generations.get(chatId) !== expectedGen) return
    if (this.deps.isStopped() || this.deps.isDraining()) return

    const existing = this.timers.get(chatId)
    if (existing !== undefined) clearTimeout(existing)

    const timer = setTimeout(() => {
      if (this.timers.get(chatId) === timer) {
        this.timers.delete(chatId)
      }
      if (this.generations.get(chatId) !== expectedGen) return
      void this.tryRecycle(chatId).catch(error => {
        this.deps.logger.warn(
          `cron auto-recycle failed for ${chatId}: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    }, delayMs)
    timer.unref?.()
    this.timers.set(chatId, timer)
  }

  /** 执行全套保护边界复核并走非强制安全归档门禁（force=false）。 */
  async tryRecycle(chatId: string): Promise<CronRecycleOutcome> {
    if (this.deps.isStopped() || this.deps.isDraining()) {
      return { archived: false, reason: 'stopped_or_draining' }
    }
    if (this.inFlight.has(chatId)) {
      return { archived: false, reason: 'in_flight' }
    }
    this.inFlight.add(chatId)
    try {
      const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
      if (meta === null || meta.archived === true || meta.closedAt !== undefined || !isCronInspectTaskMeta(meta)) {
        return { archived: false, reason: 'not_eligible' }
      }
      const proj = taskProjectOf(meta)
      if (!this.deps.isManagedProject(proj)) {
        return { archived: false, reason: 'out_of_scope' }
      }
      if (await this.deps.isTaskActivelyRunning(chatId)) {
        return { archived: false, reason: 'actively_running' }
      }

      const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
      if (loaded === null) {
        return { archived: false, reason: 'not_idle' }
      }
      if (loaded.state.turnState !== 'idle') {
        return { archived: false, reason: 'not_idle' }
      }
      if (loaded.state.questions.size > 0 || loaded.state.pending.size > 0) {
        return { archived: false, reason: 'pending_decision' }
      }
      const hasErrorEvent = loaded.log.events.some(entry => entry.event.type === 'error')
      const hasAssistantReply = loaded.state.messages.some(m => m.role === 'assistant')
      if (hasErrorEvent && !hasAssistantReply) {
        return { archived: false, reason: 'errored_without_reply' }
      }

      const confirmation = this.deps.confirmations.getByChatId(chatId)
      if (confirmation !== null && confirmation.state !== 'resolved') {
        return { archived: false, reason: 'awaiting_confirmation' }
      }

      const [remote, delivery] = await Promise.all([
        readTaskRemoteStatus(this.deps.brokerRoot, chatId).catch(() => null),
        readTaskDeliveryState(this.deps.brokerRoot, chatId).catch(() => null),
      ])
      if (remote?.pr !== undefined || (delivery !== null && delivery.phase !== 'off')) {
        return { archived: false, reason: 'has_pr_or_delivery' }
      }

      // 严格复用现有安全归档门禁（force=false，严禁 force=true）：存在脏文件或未合并提交时由底层直接拦截。
      const res = await this.deps.archiveTask(chatId, DEVICE_HOST_SCOPE, false, 'event')
      if (!res.ok) {
        this.deps.logger.info(
          `cron auto-recycle skipped for ${chatId}: ${res.reason ?? 'archive_blocked'}`,
        )
        return { archived: false, reason: res.reason ?? 'archive_blocked' }
      }

      const at = this.deps.now().toISOString()
      this.deps.confirmations.resolve(chatId, at)
      const modeLabel =
        meta.cronActionMode === 'proposal'
          ? '提案巡检'
          : meta.cronActionMode === 'report_only'
            ? '只读汇报'
            : '巡检侦察'
      const title = meta.title ?? chatId
      const label = `任务「${title}」(${chatId})`
      const projectPath = res.projectPath ?? proj
      this.deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
        at,
        kind: 'task',
        refId: chatId,
        line: `定时巡检（${modeLabel}）无改动完成，自动安全归档${label}`,
        projectPath,
      })

      const hostMeta = this.deps.ensureMeta()
      const entry = this.deps.store.appendTranscriptEntry(hostMeta, {
        at,
        kind: 'system_event',
        source: 'task.auto_archived',
        summary: `${label} 为定时巡检任务（${modeLabel}）且无未合并改动，静置宽限期满已由 0-Token 规则自动安全归档回收 Worktree`,
        projectPath,
        chatId,
      })
      const board = await this.deps.buildStateBoard(DEVICE_HOST_SCOPE)
      this.deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
      this.deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'state_board', board })
      this.deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
        type: 'summary_updated',
        summary: await this.deps.buildSummary(hostMeta, board),
      })
      return { archived: true }
    } finally {
      this.inFlight.delete(chatId)
    }
  }
}
