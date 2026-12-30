import {
  STARHIVE_BOT_ID,
  areProjectPathsEqual,
  isDelegatedTaskForBot,
  isTaskOwnedByBot,
  type BotTaskOwnershipFilter,
  type BrokerEvtBody,
  type HostAgentAutoArchivedTask,
  type HostAgentScope,
  type HostAgentStateBoard,
  type HostAgentStreamEvent,
  type HostAgentSummary,
} from '@starhive/protocol'

import { listChatMetas, loadChatState, readChatMeta, type ChatMeta } from '../chat/log.js'
import { computeCopyWorkspaceDiff } from '../chat/storage/copyWorkspace.js'
import { countRunningTasks, type ReconstructedChat } from '../chat/storage/state-reducer.js'
import type { LoggedChatEvent } from '../chat/storage/paths.js'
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
import { normalizeProjectPath, safeSliceChars, type ArchiveDigestRecord } from './storeHelpers.js'
import { taskProjectOf } from './taskBridgeHelpers.js'

/** 默认静置宽限期（`on_idle_grace` / `ops` / Cron 巡检）：10 分钟。 */
export const DEFAULT_IDLE_GRACE_MS = 10 * 60 * 1000

/** 默认阶段完成宽限期（`on_stage_done`：Mission 无 PR 阶段 / Flow 已提取产出子任务）：60 秒。 */
export const DEFAULT_STAGE_DONE_GRACE_MS = 60 * 1000

/** Node.js `setTimeout` 最大安全延迟（32-bit signed int 上限，约 24.85 天），超限会溢出为 1ms。 */
export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647

/** 操作/只读类任务因安全边界熔断滞留提醒阈值：24 小时。 */
export const TASK_RECYCLE_STALL_THRESHOLD_MS = 24 * 60 * 60 * 1000

/** 右侧子任务面板「最近自动回收」回溯窗口：24 小时。 */
export const RECENT_AUTO_ARCHIVED_WINDOW_MS = 24 * 60 * 60 * 1000

/** 右侧子任务面板「最近自动回收」最多展示条数。 */
export const RECENT_AUTO_ARCHIVED_MAX = 5

export type EffectiveAutoRecyclePolicy = 'on_idle_grace' | 'on_stage_done'

/**
 * 判定任务是否属于传统 Cron 巡检 Worktree 任务（供事件静默等调用方复用）：
 * 覆盖 `cronScout === true` 且 `cronActionMode !== 'task'` 的隔离 Worktree 任务。
 */
export function isCronInspectTaskMeta(meta: ChatMeta): boolean {
  return (
    meta.kind === 'task' &&
    meta.worktree !== undefined &&
    meta.cronScout === true &&
    meta.cronActionMode !== 'task'
  )
}

/**
 * 判定任务是否满足统一 0-Token 自动安全回收资格，并返回生效回收策略：
 * - `recyclePolicy === 'manual'` 永不自动回收；
 * - 显式 `recyclePolicy === 'on_stage_done'` → `'on_stage_done'`（默认 60s）；
 * - 显式 `recyclePolicy === 'on_idle_grace'` → `'on_idle_grace'`（默认 10m）；
 * - `cronScout === true && cronActionMode !== 'task'` / `taskIntent === 'ops'` → `'on_idle_grace'`；
 * - 其余（`execute` / `on_merged` / 交互型 `explore` 与 `plan` / `orchestrator` / 普通对话）返回 `null`。
 */
export function resolveTaskAutoRecyclePolicy(meta: ChatMeta): EffectiveAutoRecyclePolicy | null {
  if (meta.kind !== 'task' || meta.taskKind === 'orchestrator' || meta.recyclePolicy === 'manual') return null
  if (meta.recyclePolicy === 'on_stage_done') return 'on_stage_done'
  if (meta.recyclePolicy === 'on_idle_grace') return 'on_idle_grace'
  if (meta.cronScout === true && meta.cronActionMode !== 'task') return 'on_idle_grace'
  if (meta.taskIntent === 'ops') return 'on_idle_grace'
  if (meta.workspace?.mode === 'copy' && meta.workspace.appliedCopyAt !== undefined && (meta.taskIntent ?? 'execute') === 'execute') return 'on_stage_done'
  return null
}

/** 判定任务是否属于允许 `TaskAutoRecycler` 自动安全回收的范围。 */
export function isAutoRecyclableTaskMeta(meta: ChatMeta): boolean {
  return resolveTaskAutoRecyclePolicy(meta) !== null
}

function defaultGraceMsFor(policy: EffectiveAutoRecyclePolicy): number {
  return policy === 'on_stage_done' ? DEFAULT_STAGE_DONE_GRACE_MS : DEFAULT_IDLE_GRACE_MS
}

/** 判定可自动回收任务是否已熔断滞留超过阈值（`max(24h, 默认宽限期)`，不强删，仅用于状态板与前端轻量提醒）。 */
export function isRecycleStalledTaskMeta(
  meta: ChatMeta,
  nowMs: number,
  isRunning: boolean,
): boolean {
  if (meta.archived === true || meta.closedAt !== undefined) return false
  if (isRunning) return false
  const policy = resolveTaskAutoRecyclePolicy(meta)
  if (policy === null) return false
  const updatedMs = Date.parse(meta.updatedAt)
  if (!Number.isFinite(updatedMs)) return false
  const thresholdMs = Math.max(TASK_RECYCLE_STALL_THRESHOLD_MS, defaultGraceMsFor(policy))
  return nowMs - updatedMs >= thresholdMs
}

/**
 * 从 `archiveDigests` 投影最近 24h 内最多 5 条 0-Token 自动安全回收任务（供右侧子任务面板回溯，严禁计入活跃计数）。
 */
export function buildRecentAutoArchivedTasks(input: {
  digests: readonly ArchiveDigestRecord[]
  metas: readonly ChatMeta[]
  nowMs: number
  projectPathFilter?: string
}): HostAgentAutoArchivedTask[] {
  const { digests, metas, nowMs, projectPathFilter } = input
  if (digests.length === 0) return []
  const metaById = new Map<string, ChatMeta>()
  for (const m of metas) metaById.set(m.chatId, m)

  const items: HostAgentAutoArchivedTask[] = []
  for (const d of digests) {
    if (d.kind !== 'task') continue
    if (d.autoArchived !== true && !d.line.includes('自动安全归档')) continue
    const atMs = Date.parse(d.at)
    if (!Number.isFinite(atMs) || nowMs - atMs > RECENT_AUTO_ARCHIVED_WINDOW_MS) continue
    const meta = metaById.get(d.refId)
    const projectPath = d.projectPath ?? (meta !== undefined ? taskProjectOf(meta) : '')
    if (projectPath === '') continue
    const normProj = normalizeProjectPath(projectPath)
    if (projectPathFilter !== undefined && !areProjectPathsEqual(normProj, projectPathFilter)) continue
    const title = safeSliceChars(d.taskTitle ?? meta?.title ?? d.refId, 200)
    items.push({
      chatId: d.refId, title, projectPath: normProj, archivedAt: d.at, summary: safeSliceChars(d.line, 400),
      ...(meta?.taskIntent !== undefined ? { taskIntent: meta.taskIntent } : {}),
      ...(d.deviceId !== undefined ? { deviceId: d.deviceId } : {}),
      ...(d.deviceHostname !== undefined ? { deviceHostname: d.deviceHostname } : {}),
    })
  }
  items.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt))
  return items.slice(0, RECENT_AUTO_ARCHIVED_MAX)
}

/**
 * 多 Bot 宿主上的回收归属判定：
 * - 委托任务仅由执行方负责自动回收，委托方不重复回收；
 * - 复用 `isTaskOwnedByBot`：`scenario` Bot 仅回收显式归属自身的任务，`bot:starhive` 统一兜底本机无主、历史 `bot:host:*` 与已归档 Scenario Bot 残留任务。
 */
export function matchesAutoRecycleOwner(
  meta: ChatMeta,
  filter: BotTaskOwnershipFilter | undefined,
): boolean {
  if (meta.parentTask !== undefined) return false
  if (filter === undefined) return true
  // 委托任务仅由执行方负责自动回收，委托方不重复回收
  if (isDelegatedTaskForBot(meta.orchestrator, filter.botId)) return false
  return isTaskOwnedByBot(meta.orchestrator, filter)
}

/** 扫描本机未归档的可自动回收任务，返回需要唤醒以执行重启反熵回收的托管 Bot ID 集合（无主或历史 `bot:host:*` 统一归口 `bot:starhive`）。 */
export async function findHostedBotIdsWithPendingRecycles(
  brokerRoot: string,
  hostedBotIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const result = new Set<string>()
  if (hostedBotIds.size === 0) return result
  const metas = await listChatMetas(brokerRoot).catch(() => [])
  for (const meta of metas) {
    if (meta.archived === true || meta.closedAt !== undefined || meta.parentTask !== undefined) continue
    if (resolveTaskAutoRecyclePolicy(meta) === null) continue
    const botId = meta.orchestrator?.botId?.trim()
    if (botId !== undefined && hostedBotIds.has(botId)) {
      result.add(botId)
    } else if (
      (botId === undefined || botId.startsWith('bot:host:')) &&
      hostedBotIds.has(STARHIVE_BOT_ID)
    ) {
      result.add(STARHIVE_BOT_ID)
    }
  }
  return result
}

export type TaskRecycleSkipReason =
  | 'stopped_or_draining'
  | 'in_flight'
  | 'manual_policy'
  | 'not_eligible'
  | 'out_of_scope'
  | 'actively_running'
  | 'not_idle'
  | 'interrupted'
  | 'pending_decision'
  | 'latest_turn_error'
  | 'no_assistant_reply'
  | 'awaiting_confirmation'
  | 'has_unconfirmed_plan'
  | 'has_active_subtasks'
  | 'has_active_triggers'
  | 'pr_closed_unmerged'
  | 'has_pr_or_delivery'
  | 'archive_blocked'

export interface TaskRecycleOutcome {
  archived: boolean
  reason?: TaskRecycleSkipReason | string
}

export interface TaskAutoRecycleOptions {
  idleGraceMs?: number
  stageDoneGraceMs?: number
}

export interface TaskAutoRecycleDeps {
  brokerRoot: string
  store: HostAgentStore
  confirmations: TaskConfirmationStore
  ensureMeta: () => HostAgentMetaRecord
  isManagedProject: (projectPath: string) => boolean
  /** 归属过滤：在多 Bot 宿主上限定当前运行时仅回收自身负责的任务。 */
  isOwnedTask?: (meta: ChatMeta) => boolean
  isIgnoredChat?: (chatId: string) => boolean
  /** 若存在绑定该任务的启用态 TaskTrigger，禁止自动回收以防触发链路静默断裂。 */
  hasActiveTriggers?: (chatId: string) => boolean | Promise<boolean>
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
  /** 定时器挂起、取消或熔断跳过时触发，便于刷新状态板与 ChatSummary 中的 `autoRecycleAt`。 */
  onScheduleChanged?: (chatId: string) => void; onAutoArchived?: (chatId: string) => void
  now: () => Date
  logger: Logger
}

function inspectLatestTurnHealth(loaded: {
  state: ReconstructedChat
  log: { events: readonly LoggedChatEvent[] }
}): { ok: true } | { ok: false; reason: 'latest_turn_error' | 'interrupted' | 'no_assistant_reply' } {
  const events = loaded.log.events
  let lastUserEventIdx = -1
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]?.event
    if (ev?.type === 'message' && ev.message.role === 'user') { lastUserEventIdx = i; break }
  }
  const latestTurnEvents = lastUserEventIdx >= 0 ? events.slice(lastUserEventIdx + 1) : events
  if (latestTurnEvents.some(entry => entry.event.type === 'error')) return { ok: false, reason: 'latest_turn_error' }
  if (latestTurnEvents.some(entry => entry.event.type === 'turn_state' && entry.event.state === 'interrupted')) {
    return { ok: false, reason: 'interrupted' }
  }

  const messages = loaded.state.messages
  let lastUserMsgIdx = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') { lastUserMsgIdx = i; break }
  }
  const latestTurnMessages = lastUserMsgIdx >= 0 ? messages.slice(lastUserMsgIdx + 1) : messages
  const hasValidAssistantReply = latestTurnMessages.some(m => m.role === 'assistant' && m.text.trim().length > 0)
  return hasValidAssistantReply ? { ok: true } : { ok: false, reason: 'no_assistant_reply' }
}

function describeAutoArchivedTask(
  meta: ChatMeta,
  policy: EffectiveAutoRecyclePolicy,
): { digestLine: string; eventSummary: string } {
  const title = meta.title ?? meta.chatId
  const label = `任务「${title}」(${meta.chatId})`
  const carrier = meta.worktree !== undefined ? '回收 Worktree' : '归档记录'
  if (meta.cronScout === true && meta.cronActionMode !== 'task') {
    const modeLabel =
      meta.cronActionMode === 'plan'
        ? '方案巡检'
        : meta.cronActionMode === 'report_only'
          ? '只读汇报'
          : '巡检侦察'
    return {
      digestLine: `定时巡检（${modeLabel}）无改动完成，自动安全归档${label}`,
      eventSummary: `${label} 为定时巡检任务（${modeLabel}）且无未合并改动，静置宽限期满已由 0-Token 规则自动安全归档${carrier}`,
    }
  }
  const intentLabel =
    meta.taskIntent === 'ops'
      ? '设备运维'
      : meta.taskIntent === 'explore'
        ? '只读调研'
        : meta.taskIntent === 'plan'
          ? '方案设计'
          : policy === 'on_stage_done'
            ? '阶段子任务'
            : '无交付任务'
  const reasonLabel = policy === 'on_stage_done' ? '阶段产出已落盘且宽限期满' : '静置宽限期满'
  return {
    digestLine: `${intentLabel}完成，自动安全归档${label}`,
    eventSummary: `${label}（${intentLabel}）${reasonLabel}，已由 0-Token 规则自动安全归档${carrier}`,
  }
}

/**
 * 统一 0-Token 无交付任务自动安全回收器（覆盖所有托管 Bot 运行时）：
 * - 覆盖 `taskIntent === 'ops'`、`cronScout && cronActionMode !== 'task'`，
 *   以及显式 `recyclePolicy === 'on_idle_grace'`（默认 10 分钟）/ `'on_stage_done'`（默认 60 秒）任务；
 * - `recyclePolicy === 'manual'` 与默认交互型 `explore` / `plan` 永不自动回收；严禁自动回收 `prState === 'closed'` 且未合并的代码交付任务；
 * - 期间收到 `user` 消息、重新 `running`、出现决策或 `error` 时立即取消定时器；
 * - 宽限期满后全量实时复核保护边界（待确认、未定稿 planFiles、活跃关联 subtasks、活跃 TaskTrigger），严格走 `archiveTask(force=false, origin='event')`（严禁 `force=true`）；
 * - 归档后写入 `archiveDigest` 与 `task.auto_archived` 系统动态条，不唤醒 LLM。
 */
export class TaskAutoRecycler {
  private readonly idleGraceMs: number
  private readonly stageDoneGraceMs: number
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly scheduledAt = new Map<string, string>()
  private readonly blockedReasons = new Map<string, string>()
  private readonly generations = new Map<string, number>()
  private readonly inFlight = new Set<string>()
  private readonly pendingToolRecheck = new Set<string>()

  constructor(
    private readonly deps: TaskAutoRecycleDeps,
    options?: number | TaskAutoRecycleOptions,
  ) {
    if (typeof options === 'number') {
      this.idleGraceMs = Math.max(0, Math.trunc(options))
      this.stageDoneGraceMs = DEFAULT_STAGE_DONE_GRACE_MS
    } else {
      this.idleGraceMs = Math.max(0, Math.trunc(options?.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS))
      this.stageDoneGraceMs = Math.max(0, Math.trunc(options?.stageDoneGraceMs ?? DEFAULT_STAGE_DONE_GRACE_MS))
    }
  }

  pendingCount(): number { return this.timers.size }
  hasPending(chatId: string): boolean { return this.timers.has(chatId) }
  getAutoRecycleAt(chatId: string): string | undefined { return this.scheduledAt.get(chatId) }
  getBlockedReason(chatId: string): string | undefined { return this.blockedReasons.get(chatId) }

  cancel(chatId: string): void {
    this.bumpGeneration(chatId)
    const timer = this.timers.get(chatId)
    const hadScheduled = this.scheduledAt.delete(chatId)
    this.blockedReasons.delete(chatId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.timers.delete(chatId)
    }
    if (timer !== undefined || hadScheduled) {
      this.deps.onScheduleChanged?.(chatId)
    }
  }

  stop(): void {
    for (const [chatId, timer] of this.timers.entries()) {
      this.bumpGeneration(chatId)
      clearTimeout(timer)
      this.timers.delete(chatId)
    }
    this.scheduledAt.clear()
    this.blockedReasons.clear()
    this.pendingToolRecheck.clear()
  }

  /** 显式为指定任务挂起自动回收定时器（供 Mission 无 PR 阶段落盘或外部策略变更后触发）。 */
  schedule(chatId: string, delayOverrideMs?: number): void {
    if (this.deps.isStopped() || this.deps.isDraining()) return
    if (this.deps.isIgnoredChat?.(chatId) === true) return
    const gen = this.bumpGeneration(chatId)
    void this.scheduleIfEligible(chatId, gen, delayOverrideMs).catch(() => undefined)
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
      ev.type === 'workspace_promoted' ||
      ev.type === 'workspace_promotion_req' ||
      (ev.type === 'turn_state' && ev.state !== 'idle')
    ) {
      this.cancel(body.chatId)
      return
    }
    if (ev.type === 'turn_state' && ev.state === 'idle') {
      const gen = this.bumpGeneration(body.chatId)
      void this.scheduleIfEligible(body.chatId, gen).catch(() => undefined)
      return
    }
    if (
      ev.type === 'tool_call' &&
      (ev.status === 'succeeded' || ev.status === 'failed' || ev.status === 'cancelled') &&
      !this.timers.has(body.chatId)
    ) {
      if (this.inFlight.has(body.chatId)) {
        this.pendingToolRecheck.add(body.chatId)
        return
      }
      void this.maybeScheduleAfterToolSettled(body.chatId).catch(() => undefined)
    }
  }

  /** 启动时反熵扫描：为重启前已进入空闲的可回收任务补挂剩余宽限期定时器。 */
  async scanPendingOnStart(): Promise<void> {
    if (this.deps.isStopped() || this.deps.isDraining()) return
    const metas = await listChatMetas(this.deps.brokerRoot).catch(() => [])
    const nowMs = this.deps.now().getTime()
    for (const meta of metas) {
      if (meta.archived === true || meta.closedAt !== undefined) continue
      if (this.deps.isIgnoredChat?.(meta.chatId) === true) continue
      const policy = resolveTaskAutoRecyclePolicy(meta)
      if (policy === null) continue
      if (this.deps.isOwnedTask !== undefined && !this.deps.isOwnedTask(meta)) continue
      const proj = taskProjectOf(meta)
      if (!this.deps.isManagedProject(proj)) continue
      if (this.timers.has(meta.chatId) || this.inFlight.has(meta.chatId)) continue
      const updatedMs = Date.parse(meta.updatedAt)
      const elapsedMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0
      const delayMs = Math.max(0, this.graceMsFor(policy) - elapsedMs)
      const gen = this.bumpGeneration(meta.chatId)
      await this.scheduleIfEligible(meta.chatId, gen, delayMs).catch(() => undefined)
    }
  }

  private graceMsFor(policy: EffectiveAutoRecyclePolicy): number {
    return policy === 'on_stage_done' ? this.stageDoneGraceMs : this.idleGraceMs
  }

  private bumpGeneration(chatId: string): number {
    const next = (this.generations.get(chatId) ?? 0) + 1
    this.generations.set(chatId, next)
    return next
  }

  /** 分段挂起定时器，单次延迟钳制在 `MAX_SAFE_TIMEOUT_MS` 内以规避 32-bit 溢出。 */
  private armTimer(chatId: string, expectedGen: number, remainingMs: number): void {
    const existing = this.timers.get(chatId)
    if (existing !== undefined) clearTimeout(existing)

    const clamped = Math.max(0, Math.trunc(remainingMs))
    const sliceMs = Math.min(clamped, MAX_SAFE_TIMEOUT_MS)
    const startedAtMs = this.deps.now().getTime()
    const timer = setTimeout(() => {
      if (this.timers.get(chatId) === timer) this.timers.delete(chatId)
      if (this.generations.get(chatId) !== expectedGen) return
      if (this.deps.isStopped() || this.deps.isDraining()) {
        this.scheduledAt.delete(chatId)
        return
      }
      const elapsedMs = Math.max(sliceMs, this.deps.now().getTime() - startedAtMs)
      const leftMs = Math.max(0, clamped - elapsedMs)
      if (leftMs > 0) {
        this.armTimer(chatId, expectedGen, leftMs)
        return
      }
      this.scheduledAt.delete(chatId)
      void this.tryRecycle(chatId).catch(error => {
        this.deps.logger.warn(
          `task auto-recycle failed for ${chatId}: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    }, sliceMs)
    timer.unref?.()
    this.timers.set(chatId, timer)
  }

  private async scheduleIfEligible(
    chatId: string,
    expectedGen: number,
    delayOverrideMs?: number,
  ): Promise<void> {
    if (this.deps.isStopped() || this.deps.isDraining()) return
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    if (meta === null || meta.archived === true || meta.closedAt !== undefined) return
    const policy = resolveTaskAutoRecyclePolicy(meta)
    if (policy === null) return
    if (this.deps.isOwnedTask !== undefined && !this.deps.isOwnedTask(meta)) return
    const proj = taskProjectOf(meta)
    if (!this.deps.isManagedProject(proj)) return
    if (this.generations.get(chatId) !== expectedGen) return
    if (this.deps.isStopped() || this.deps.isDraining()) return

    const delayMs = Math.max(0, Math.trunc(delayOverrideMs ?? this.graceMsFor(policy)))
    this.armTimer(chatId, expectedGen, delayMs)
    this.blockedReasons.delete(chatId)
    this.scheduledAt.set(chatId, new Date(this.deps.now().getTime() + delayMs).toISOString())
    this.deps.onScheduleChanged?.(chatId)
  }

  private async maybeScheduleAfterToolSettled(chatId: string): Promise<void> {
    if (this.deps.isStopped() || this.deps.isDraining() || this.timers.has(chatId) || this.inFlight.has(chatId)) return
    const startGen = this.generations.get(chatId) ?? 0
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    if (meta === null || meta.archived === true || meta.closedAt !== undefined) return
    if (resolveTaskAutoRecyclePolicy(meta) === null) return
    if (this.deps.isOwnedTask !== undefined && !this.deps.isOwnedTask(meta)) return
    if (!this.deps.isManagedProject(taskProjectOf(meta))) return
    const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
    if (loaded === null || loaded.state.turnState !== 'idle') return
    const bg = countRunningTasks(loaded.state.runningTools, loaded.state.turnState)
    if (bg.runningSubagents > 0 || bg.runningBgTasks > 0) return
    if ((this.generations.get(chatId) ?? 0) !== startGen || this.timers.has(chatId) || this.inFlight.has(chatId)) return
    const gen = this.bumpGeneration(chatId)
    await this.scheduleIfEligible(chatId, gen)
  }

  /** 执行全套保护边界复核并走非强制安全归档门禁（严禁 force=true）。 */
  async tryRecycle(chatId: string): Promise<TaskRecycleOutcome> {
    if (this.deps.isStopped() || this.deps.isDraining()) return { archived: false, reason: 'stopped_or_draining' }
    if (this.inFlight.has(chatId)) return { archived: false, reason: 'in_flight' }
    this.inFlight.add(chatId)
    try {
      const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
      if (meta === null || meta.archived === true || meta.closedAt !== undefined) return { archived: false, reason: 'not_eligible' }
      if (meta.recyclePolicy === 'manual') return { archived: false, reason: 'manual_policy' }
      const policy = resolveTaskAutoRecyclePolicy(meta)
      if (policy === null) return { archived: false, reason: 'not_eligible' }
      if (this.deps.isOwnedTask !== undefined && !this.deps.isOwnedTask(meta)) return { archived: false, reason: 'out_of_scope' }
      const proj = taskProjectOf(meta)
      if (!this.deps.isManagedProject(proj)) return { archived: false, reason: 'out_of_scope' }
      if (await this.deps.isTaskActivelyRunning(chatId)) return { archived: false, reason: 'actively_running' }

      const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
      if (loaded === null) return { archived: false, reason: 'not_idle' }
      if (loaded.state.turnState === 'interrupted') return { archived: false, reason: 'interrupted' }
      if (loaded.state.turnState !== 'idle') return { archived: false, reason: 'not_idle' }
      const bg = countRunningTasks(loaded.state.runningTools, loaded.state.turnState)
      if (bg.runningSubagents > 0 || bg.runningBgTasks > 0) return { archived: false, reason: 'actively_running' }
      if (loaded.state.questions.size > 0 || loaded.state.pending.size > 0) return { archived: false, reason: 'pending_decision' }
      const health = inspectLatestTurnHealth(loaded)
      if (!health.ok) return { archived: false, reason: health.reason }

      const confirmation = this.deps.confirmations.getByChatId(chatId)
      if (confirmation !== null && confirmation.state !== 'resolved') return { archived: false, reason: 'awaiting_confirmation' }
      if (policy !== 'on_stage_done' && meta.planFiles !== undefined && meta.planFiles.length > 0) return { archived: false, reason: 'has_unconfirmed_plan' }
      if (await this.hasActiveSubtasks(meta)) return { archived: false, reason: 'has_active_subtasks' }
      if (this.deps.hasActiveTriggers !== undefined && (await this.deps.hasActiveTriggers(chatId))) return { archived: false, reason: 'has_active_triggers' }

      const [remote, delivery] = await Promise.all([
        readTaskRemoteStatus(this.deps.brokerRoot, chatId).catch(() => null),
        readTaskDeliveryState(this.deps.brokerRoot, chatId).catch(() => null),
      ])
      if (remote?.pr !== undefined) {
        return { archived: false, reason: remote.pr.state === 'closed' && remote.mergedIntoBase !== true ? 'pr_closed_unmerged' : 'has_pr_or_delivery' }
      }
      if (delivery !== null && delivery.phase !== 'off') return { archived: false, reason: 'has_pr_or_delivery' }
      if (meta.workspace?.mode === 'copy' && meta.workspace.readonly !== true) {
        const copyDiff = await computeCopyWorkspaceDiff(this.deps.brokerRoot, chatId, meta.workspace.rootPath, { maxFiles: 1 }).catch(() => null)
        if (copyDiff === null || copyDiff.files.length > 0 || copyDiff.truncated === true) {
          return { archived: false, reason: 'archive_blocked' }
        }
      }

      // 严格复用现有安全归档门禁（force=false，严禁 force=true）：存在脏文件或未合并提交时由底层直接拦截。
      const res = await this.deps.archiveTask(chatId, DEVICE_HOST_SCOPE, false, 'event')
      if (!res.ok) {
        const blockReason = res.reason ?? 'archive_blocked'
        this.scheduledAt.delete(chatId)
        this.blockedReasons.set(chatId, blockReason)
        this.deps.onScheduleChanged?.(chatId)
        this.deps.logger.info(`task auto-recycle skipped for ${chatId}: ${blockReason}`)
        return { archived: false, reason: blockReason }
      }

      this.scheduledAt.delete(chatId)
      this.blockedReasons.delete(chatId)
      const at = this.deps.now().toISOString()
      this.deps.confirmations.resolve(chatId, at)
      const projectPath = res.projectPath ?? proj
      const { digestLine, eventSummary } = describeAutoArchivedTask(meta, policy)
      this.deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
        at,
        kind: 'task',
        refId: chatId,
        line: digestLine,
        projectPath,
        autoArchived: true,
      })

      const hostMeta = this.deps.ensureMeta()
      const entry = this.deps.store.appendTranscriptEntry(hostMeta, {
        at,
        kind: 'system_event',
        source: 'task.auto_archived',
        summary: eventSummary,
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
      this.deps.onAutoArchived?.(chatId); return { archived: true }
    } finally {
      this.inFlight.delete(chatId)
      if (this.pendingToolRecheck.delete(chatId) && !this.timers.has(chatId)) {
        void this.maybeScheduleAfterToolSettled(chatId).catch(() => undefined)
      }
    }
  }

  private async hasActiveSubtasks(meta: ChatMeta): Promise<boolean> {
    if (meta.subtasks?.some(edge => edge.snapshot?.archived !== true) === true) return true
    const metas = await listChatMetas(this.deps.brokerRoot).catch(() => [])
    return metas.some(
      other =>
        other.chatId !== meta.chatId &&
        other.archived !== true &&
        other.closedAt === undefined &&
        other.parentTask?.parent.chatId === meta.chatId,
    )
  }
}
