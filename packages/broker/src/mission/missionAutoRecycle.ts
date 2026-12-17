import type { MissionLedger } from '@starhive/protocol'

import { listChatMetas, readChatMeta } from '../chat/log.js'
import { computeCopyWorkspaceDiff } from '../chat/storage/copyWorkspace.js'
import { readMissionLedger } from '../chat/storage/missionStore.js'
import { silentLogger, type Logger } from '../log.js'

/** 默认已完成 Mission 0-Token 自动安全回收静置宽限期：24 小时。 */
export const DEFAULT_MISSION_AUTO_RECYCLE_GRACE_MS = 24 * 60 * 60 * 1000

/**
 * 判定 Mission 账本是否满足 0-Token 自动安全回收前提：
 * - `phase === 'completed'`；
 * - 至少包含 1 个阶段，且**全部阶段状态均为 `merged` 或 `completed`**；
 * - 包含 `skipped` 阶段（或任意非 `merged`/`completed` 阶段）的已完成 Mission 严格保留人工验收、不自动回收。
 */
export function isAutoRecyclableMissionLedger(ledger: MissionLedger): boolean {
  if (ledger.phase !== 'completed') return false
  const stages = ledger.stages
  if (stages === undefined || stages.length === 0) return false
  return stages.every(stage => stage.status === 'merged' || stage.status === 'completed')
}

export type MissionAutoRecycleSkipReason =
  | 'stopped'
  | 'in_flight'
  | 'not_eligible'
  | 'has_skipped_stage'
  | 'not_all_merged'
  | 'unapplied_copy_changes'
  | 'active_children'
  | 'archive_blocked'

export interface MissionAutoRecycleOutcome {
  archived: boolean
  reason?: MissionAutoRecycleSkipReason | string
}

export interface MissionAutoArchivedInfo {
  chatId: string
  title: string
  projectPath: string
  at: string
  stageCount: number
}

export interface MissionAutoRecycleDeps {
  brokerRoot: string
  archiveMissionTask: (
    chatId: string,
  ) => Promise<{ ok: boolean; reason?: string; projectPath?: string }>
  onAutoArchived?: (info: MissionAutoArchivedInfo) => void | Promise<void>
  now?: () => Date
  logger?: Logger
}

/**
 * 已完成 Mission 0-Token 自动安全回收器：
 * - 当 Mission 全部阶段均为 `merged` 且无活跃子任务时，在静置宽限期（默认 24 小时）满后自动安全归档；
 * - 支持 Broker 重启后的反熵扫描与剩余宽限期定时器补挂，防止重启后永久遗留；
 * - 严格保护边界：包含 `skipped` 阶段的已完成 Mission 保留人工验收、绝不自动回收；存在活跃子任务时跳过回收。
 */
export class MissionAutoRecycler {
  private readonly graceMs: number
  private readonly now: () => Date
  private readonly logger: Logger
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly generations = new Map<string, number>()
  private readonly inFlight = new Set<string>()
  private stopped = false

  constructor(
    private readonly deps: MissionAutoRecycleDeps,
    graceMs?: number,
  ) {
    this.graceMs = Math.max(0, Math.trunc(graceMs ?? DEFAULT_MISSION_AUTO_RECYCLE_GRACE_MS))
    this.now = deps.now ?? (() => new Date())
    this.logger = deps.logger ?? silentLogger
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
    this.stopped = true
    for (const [chatId, timer] of this.timers.entries()) {
      this.bumpGeneration(chatId)
      clearTimeout(timer)
      this.timers.delete(chatId)
    }
  }

  /** Mission 账本更新通知：若满足全阶段 merged 完成条件则按宽限期挂起回收定时器，否则取消已有定时器。 */
  onMissionUpdated(chatId: string, ledger: MissionLedger): void {
    if (this.stopped) return
    if (!isAutoRecyclableMissionLedger(ledger)) {
      this.cancel(chatId)
      return
    }
    const delayMs = this.computeRemainingDelayMs(ledger.updatedAt)
    this.scheduleTimer(chatId, delayMs)
  }

  /** 任务归档通知：若自身已归档则清理定时器；若某已完成 Mission 的阶段子任务归档则补挂检查。 */
  async onTaskArchived(archivedChatId: string): Promise<void> {
    if (this.stopped) return
    if (this.timers.has(archivedChatId)) {
      this.cancel(archivedChatId)
      return
    }
    const metas = await listChatMetas(this.deps.brokerRoot).catch(() => [])
    for (const meta of metas) {
      if (this.stopped) break
      if (meta.archived === true || meta.closedAt !== undefined) continue
      if (meta.kind !== 'task' || meta.taskKind !== 'orchestrator') continue
      if (this.timers.has(meta.chatId) || this.inFlight.has(meta.chatId)) continue
      const ledger = await readMissionLedger(this.deps.brokerRoot, meta.chatId).catch(() => null)
      if (ledger === null || !isAutoRecyclableMissionLedger(ledger)) continue
      const related = (ledger.stages ?? []).some(stage => stage.chatId === archivedChatId)
      if (!related) continue
      const delayMs = this.computeRemainingDelayMs(ledger.updatedAt || meta.updatedAt)
      this.scheduleTimer(meta.chatId, delayMs)
    }
  }

  /** Broker 启动时反熵扫描：为重启前已完成的合规 Mission 补挂剩余宽限期定时器。 */
  async scanPendingOnStart(): Promise<number> {
    this.stopped = false
    const metas = await listChatMetas(this.deps.brokerRoot).catch(() => [])
    let scheduled = 0
    for (const meta of metas) {
      if (this.stopped) break
      if (meta.archived === true || meta.closedAt !== undefined) continue
      if (meta.kind !== 'task' || meta.taskKind !== 'orchestrator') continue
      if (this.timers.has(meta.chatId) || this.inFlight.has(meta.chatId)) continue
      const ledger = await readMissionLedger(this.deps.brokerRoot, meta.chatId).catch(() => null)
      if (ledger === null || !isAutoRecyclableMissionLedger(ledger)) continue
      const delayMs = this.computeRemainingDelayMs(ledger.updatedAt || meta.updatedAt)
      this.scheduleTimer(meta.chatId, delayMs)
      scheduled += 1
    }
    return scheduled
  }

  /** 实时复核保护边界并执行 0-Token 非强制安全归档。 */
  async tryRecycle(chatId: string): Promise<MissionAutoRecycleOutcome> {
    if (this.stopped) return { archived: false, reason: 'stopped' }
    if (this.inFlight.has(chatId)) return { archived: false, reason: 'in_flight' }
    this.inFlight.add(chatId)
    try {
      const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
      if (
        meta === null ||
        meta.archived === true ||
        meta.closedAt !== undefined ||
        meta.kind !== 'task' ||
        meta.taskKind !== 'orchestrator'
      ) {
        return { archived: false, reason: 'not_eligible' }
      }

      const ledger = await readMissionLedger(this.deps.brokerRoot, chatId).catch(() => null)
      if (ledger === null || ledger.phase !== 'completed') {
        return { archived: false, reason: 'not_eligible' }
      }
      const stages = ledger.stages ?? []
      if (stages.length === 0) {
        return { archived: false, reason: 'not_eligible' }
      }
      if (stages.some(stage => stage.status === 'skipped')) {
        return { archived: false, reason: 'has_skipped_stage' }
      }
      if (!stages.every(stage => stage.status === 'merged' || stage.status === 'completed')) {
        return { archived: false, reason: 'not_all_merged' }
      }

      const allMetas = await listChatMetas(this.deps.brokerRoot).catch(() => [])
      const metaById = new Map(allMetas.map(m => [m.chatId, m]))
      for (const stage of stages) {
        if (stage.chatId === undefined) continue
        const stageMeta = metaById.get(stage.chatId)
        if (
          stageMeta?.workspace?.mode === 'copy' &&
          stageMeta.workspace.cleanedAt === undefined
        ) {
          const copyDiff = await computeCopyWorkspaceDiff(
            this.deps.brokerRoot,
            stageMeta.chatId,
            stageMeta.workspace.rootPath,
            { maxFiles: 1 },
          ).catch(() => null)
          if (copyDiff !== null && copyDiff.files.length > 0) {
            this.logger.info(
              `mission auto-recycle skipped for ${chatId}: unapplied_copy_changes (${stageMeta.chatId})`,
            )
            return { archived: false, reason: 'unapplied_copy_changes' }
          }
        }
      }
      const stageChatIds = new Set<string>()
      for (const stage of stages) {
        if (stage.chatId !== undefined) stageChatIds.add(stage.chatId)
      }
      const hasActiveChild = allMetas.some(
        other =>
          other.chatId !== chatId &&
          other.archived !== true &&
          (other.orchestrator?.parentTaskId === chatId || stageChatIds.has(other.chatId)),
      )
      if (hasActiveChild) {
        this.logger.info(`mission auto-recycle skipped for ${chatId}: active_children`)
        return { archived: false, reason: 'active_children' }
      }

      const res = await this.deps.archiveMissionTask(chatId)
      if (!res.ok) {
        this.logger.info(
          `mission auto-recycle skipped for ${chatId}: ${res.reason ?? 'archive_blocked'}`,
        )
        return { archived: false, reason: res.reason ?? 'archive_blocked' }
      }

      const at = this.now().toISOString()
      const projectPath = res.projectPath ?? meta.projectPath ?? meta.cwd
      const title = meta.title ?? ledger.goal.slice(0, 80)
      await Promise.resolve(
        this.deps.onAutoArchived?.({
          chatId,
          title,
          projectPath,
          at,
          stageCount: stages.length,
        }),
      ).catch(err => {
        this.logger.warn(
          `mission auto-recycle onAutoArchived hook failed for ${chatId}: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
      return { archived: true }
    } finally {
      this.inFlight.delete(chatId)
    }
  }

  private computeRemainingDelayMs(baseIso: string): number {
    const parsed = Date.parse(baseIso)
    const elapsedMs = Number.isFinite(parsed) ? Math.max(0, this.now().getTime() - parsed) : 0
    return Math.max(0, this.graceMs - elapsedMs)
  }

  private bumpGeneration(chatId: string): number {
    const next = (this.generations.get(chatId) ?? 0) + 1
    this.generations.set(chatId, next)
    return next
  }

  private scheduleTimer(chatId: string, delayMs: number): void {
    const gen = this.bumpGeneration(chatId)
    const existing = this.timers.get(chatId)
    if (existing !== undefined) clearTimeout(existing)

    const timer = setTimeout(() => {
      if (this.timers.get(chatId) === timer) {
        this.timers.delete(chatId)
      }
      if (this.stopped || this.generations.get(chatId) !== gen) return
      void this.tryRecycle(chatId).catch(error => {
        this.logger.warn(
          `mission auto-recycle failed for ${chatId}: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    }, delayMs)
    timer.unref?.()
    this.timers.set(chatId, timer)
  }
}
