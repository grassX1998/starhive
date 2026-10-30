/**
 * 会话管理域（docs/21 §1.3「会话管理」）的对外类型。
 *
 * 这个域只叠加 starhive 自己的会话元数据：项目归属、星标/归档投影与
 * "7 天自动归档"时钟。原生会话本身仍归 DSH（`starhive.dshkit` 之后）。
 *
 * @module @starhive/control/sessions-mgmt/types
 */
import type { ProjectId } from '@starhive/contracts'
import type { DshSessionSummary } from '../core/dshkit/index.js'
import type { StoreService } from '../core/store/index.js'

/** 会话管理项目（独立概念，不挂 Scenario）。 */
export interface ManagedProject {
  readonly id: ProjectId
  readonly name: string
  readonly createdAt: string
}

/** 创建/改名项目。 */
export interface UpsertManagedProjectInput {
  /** 省略表示新建；提供已存在 id 时改名。 */
  readonly id?: ProjectId
  readonly name: string
}

export interface UpsertManagedProjectResult {
  readonly project: ManagedProject
  readonly created: boolean
}

/** 时钟重置事件：恢复归档或取消星标都会把 7 天计时重新起算。 */
export type ClockResetKind = 'restore' | 'unstar'

/** 一次已记录的时钟重置。 */
export interface ClockResetRecord {
  readonly nativeSessionId: string
  readonly kind: ClockResetKind
  /** 事件时间（ISO，服务端时钟）。 */
  readonly occurredAt: string
}

/** 一个会话最近一次 restore / unstar 时间。 */
export interface ClockResetTimes {
  readonly restoredAt?: string
  readonly unstarredAt?: string
}

/** `session-project/set` 的结果。 */
export interface SetSessionProjectResult {
  readonly nativeSessionId: string
  readonly projectId: ProjectId | null
  readonly changed: boolean
}

/** `sessions-managed/list` 的投影行（供 web 直接渲染）。 */
export interface ManagedSession {
  readonly sessionId: string
  /** DSH 列表排序键（epoch ms）。 */
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  /** 最后一次人工 prompt；无则为 null。 */
  readonly lastPromptAt: number | null
  /** Host 列表不提供时为空对象。 */
  readonly retainedBy: Readonly<Record<string, number>>
  readonly pinned: boolean
  readonly archived: boolean
  readonly projectId: ProjectId | null
  readonly restoredAt: string | null
  readonly unstarredAt: string | null
  /** `max(lastPromptAt ?? updatedAt, restoredAt, unstarredAt)`；无法计算时为 null。 */
  readonly effectiveActiveAt: number | null
  /** `effectiveActiveAt + 7 天`；无法计算时为 null。 */
  readonly autoArchiveAt: number | null
}

/** 自动归档扫描的豁免原因。 */
export type AutoArchiveSkipReason =
  | 'pinned'
  | 'project'
  | 'running'
  | 'retained'
  | 'invalid_projection'
  | 'active_activity'
  | 'archive_failed'

export interface AutoArchiveSkip {
  readonly sessionId: string
  readonly reason: AutoArchiveSkipReason
}

export interface AutoArchiveFailure {
  readonly sessionId: string
  readonly message: string
}

/** 一次扫描的结果（启动补跑、定时 tick 与测试共用）。 */
export interface AutoArchiveScanReport {
  /** 本次检查的会话数。 */
  readonly evaluated: number
  readonly archived: readonly string[]
  readonly skipped: readonly AutoArchiveSkip[]
  readonly failed: readonly AutoArchiveFailure[]
  /** 上一轮尚未结束时为 true（本轮直接让路）。 */
  readonly busy: boolean
}

/**
 * 会话管理域用到的 dshkit 切片。
 *
 * 保留结构接口而不是直接依赖 `DshKitService` 类，便于单测用可编程 mock；
 * 生产接线传 `ctx.get('starhive.dshkit')`，结构上满足本接口。
 */
export interface SessionsMgmtDshPort {
  listSessions(options?: {
    readonly signal?: AbortSignal
  }): Promise<readonly DshSessionSummary[]>
  pinnedSessionIds(): readonly string[]
  isArchived(sessionId: string): boolean
  archiveSession(sessionId: string): Promise<unknown>
}

/** 服务选项。 */
export interface SessionsMgmtOptions {
  readonly store: StoreService
  readonly dshkit: SessionsMgmtDshPort
  /** 时钟注入（测试用）；默认 `Date.now`。 */
  readonly now?: () => number
}
