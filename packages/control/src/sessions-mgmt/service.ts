/**
 * `SessionsMgmtService` — 会话管理的 starhive 元数据面（docs/21 §1.3）.
 *
 * 三张表只保存 DSH 原生会话之外的元数据：项目（独立概念，不挂 Scenario）、
 * 会话单归属、恢复/取消星标的时钟重置事件。原生会话列表、归档集合与 pin
 * 集合都经 `starhive.dshkit` 读取/写入。
 *
 * 自动归档（7 天）：
 * - 时钟 = `max(lastPromptAt ?? updatedAt, 最新 restoredAt, 最新 unstarredAt)`；
 * - 严格超过 7 天才归档（恰好 7 天不归档）；
 * - 豁免 = 已归档（目标态）/ 星标 / 项目内 / 运行中 / 被 retain / 投影异常；
 * - 归档不传 `stopActivity`：活动拒绝（`archive_active`）本轮跳过、下轮再看；
 * - 归档动作与生效的豁免判定各写一条审计。
 *
 * @module @starhive/control/sessions-mgmt/service
 */
import {
  nativeSessionIdSchema,
  newProjectId,
  projectIdSchema,
  type ProjectId,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import { SessionsMgmtError } from './errors.js'
import {
  SESSIONS_MGMT_MIGRATIONS,
  SESSIONS_MGMT_REPOSITORY,
  SESSIONS_MGMT_STATEMENTS,
} from './repository.js'
import type {
  AutoArchiveScanReport,
  AutoArchiveSkip,
  AutoArchiveSkipReason,
  ClockResetKind,
  ClockResetRecord,
  ClockResetTimes,
  ManagedProject,
  ManagedSession,
  SetSessionProjectResult,
  SessionsMgmtDshPort,
  SessionsMgmtOptions,
  UpsertManagedProjectInput,
  UpsertManagedProjectResult,
} from './types.js'

/** 7 天自动归档窗口。 */
export const AUTO_ARCHIVE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000

/** 审计主体（与其它 control 域一致）。 */
export const SESSIONS_MGMT_ACTOR = 'control:sessions-mgmt'

type SessionsMgmtRepository = RepositoryHandle<typeof SESSIONS_MGMT_STATEMENTS>

const CLOCK_RESET_KINDS: readonly ClockResetKind[] = ['restore', 'unstar']

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new SessionsMgmtError('invalid_project', `row has a non-string "${key}"`)
  }
  return value
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function parseIso(value: string): number | undefined {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function hasRetention(retainedBy: Readonly<Record<string, number>> | undefined): boolean {
  if (retainedBy === undefined) return false
  return Object.values(retainedBy).some((count) => finite(count) && count > 0)
}

export class SessionsMgmtService {
  readonly store: StoreService

  readonly #repo: SessionsMgmtRepository
  readonly #dshkit: SessionsMgmtDshPort
  readonly #now: () => number
  #scanning = false

  constructor(options: SessionsMgmtOptions) {
    this.store = options.store
    this.#dshkit = options.dshkit
    this.#now = options.now ?? Date.now
    this.#repo = options.store.registerRepository(SESSIONS_MGMT_REPOSITORY, {
      migrations: SESSIONS_MGMT_MIGRATIONS,
      statements: SESSIONS_MGMT_STATEMENTS,
    })
  }

  // -------------------------------------------------------------------------
  // Project CRUD (independent concept; delete unbinds, never archives)
  // -------------------------------------------------------------------------

  listProjects(): ManagedProject[] {
    return this.#repo.all('list_projects').map((row) => this.#projectView(row))
  }

  getProject(projectId: string): ManagedProject | undefined {
    const id = projectIdSchema.safeParse(projectId)
    if (!id.success) return undefined
    const row = this.#repo.get('get_project', id.data)
    return row === undefined ? undefined : this.#projectView(row)
  }

  upsertProject(input: UpsertManagedProjectInput): UpsertManagedProjectResult {
    const name = input.name.trim()
    if (name.length === 0) {
      throw new SessionsMgmtError('invalid_project', 'project name must not be empty')
    }
    let id: ProjectId
    if (input.id === undefined) {
      id = newProjectId()
    } else {
      const parsed = projectIdSchema.safeParse(input.id)
      if (!parsed.success) {
        throw new SessionsMgmtError('invalid_project', 'project id must be prj_*', {
          projectId: input.id,
        })
      }
      id = parsed.data
    }

    return this.store.withTx(() => {
      const existing = this.#repo.get('get_project', id)
      if (existing !== undefined) {
        const current = this.#projectView(existing)
        if (current.name === name) return { project: current, created: false }
      }
      const createdAt =
        existing === undefined ? new Date(this.#now()).toISOString() : str(existing, 'created_at')
      this.#repo.run('upsert_project', id, name, createdAt)
      this.store.audit(SESSIONS_MGMT_ACTOR, 'project.upsert', `project:${id}`, {
        created: existing === undefined,
        name,
      })
      return {
        project: this.#projectView(this.#repo.get('get_project', id) as Row),
        created: existing === undefined,
      }
    })
  }

  /**
   * 删除项目 = 解绑全部成员。绝不归档会话（docs/21 §1.3）。
   */
  deleteProject(projectId: string): boolean {
    const id = projectIdSchema.safeParse(projectId)
    if (!id.success) return false
    return this.store.withTx(() => {
      const row = this.#repo.get('get_project', id.data)
      if (row === undefined) return false
      const bound = Number(
        (
          this.#repo.get('count_session_projects_by_project', id.data) ?? {
            binding_count: 0,
          }
        ).binding_count ?? 0,
      )
      this.#repo.run('delete_session_projects_by_project', id.data)
      this.#repo.run('delete_project', id.data)
      this.store.audit(SESSIONS_MGMT_ACTOR, 'project.delete', `project:${id.data}`, {
        name: str(row, 'name'),
        unboundSessions: bound,
      })
      return true
    })
  }

  // -------------------------------------------------------------------------
  // Session metadata
  // -------------------------------------------------------------------------

  /** 单归属绑定；`null` 表示解绑。 */
  setProject(nativeSessionId: string, projectId: ProjectId | null): SetSessionProjectResult {
    const sessionId = this.#requireSessionId(nativeSessionId)
    let target: ProjectId | null = null
    if (projectId !== null) {
      const parsed = projectIdSchema.safeParse(projectId)
      if (!parsed.success) {
        throw new SessionsMgmtError('invalid_project', 'project id must be prj_*', { projectId })
      }
      if (this.#repo.get('get_project', parsed.data) === undefined) {
        throw new SessionsMgmtError('project_not_found', 'project does not exist', {
          projectId: parsed.data,
        })
      }
      target = parsed.data
    }

    return this.store.withTx(() => {
      const existing = this.#repo.get('get_session_project', sessionId)
      const current = existing === undefined ? null : str(existing, 'project_id')
      if (current === target) {
        return { nativeSessionId: sessionId, projectId: target, changed: false }
      }
      if (target === null) {
        this.#repo.run('delete_session_project', sessionId)
        this.store.audit(SESSIONS_MGMT_ACTOR, 'session.project.clear', `session:${sessionId}`, {
          previousProjectId: current,
        })
      } else {
        this.#repo.run(
          'upsert_session_project',
          sessionId,
          target,
          new Date(this.#now()).toISOString(),
        )
        this.store.audit(SESSIONS_MGMT_ACTOR, 'session.project.set', `session:${sessionId}`, {
          projectId: target,
          previousProjectId: current,
        })
      }
      return { nativeSessionId: sessionId, projectId: target, changed: true }
    })
  }

  /** 记录一次时钟重置（恢复归档 / 取消星标）。 */
  recordClockReset(nativeSessionId: string, kind: ClockResetKind): ClockResetRecord {
    const sessionId = this.#requireSessionId(nativeSessionId)
    if (!CLOCK_RESET_KINDS.includes(kind)) {
      throw new SessionsMgmtError('invalid_clock_reset', 'kind must be restore or unstar', {
        kind,
      })
    }
    const occurredAt = new Date(this.#now()).toISOString()
    return this.store.withTx(() => {
      this.#repo.run('insert_clock_reset', sessionId, kind, occurredAt)
      this.store.audit(SESSIONS_MGMT_ACTOR, 'session.clock.reset', `session:${sessionId}`, {
        kind,
        occurredAt,
      })
      return { nativeSessionId: sessionId, kind, occurredAt }
    })
  }

  /**
   * 合并 DSH 会话列表 + 项目归属 + 时钟重置 + pin/归档状态的投影。
   * 顺序沿用 DSH 列表（按 updatedAt 倒序）。
   */
  async listManaged(options: { readonly signal?: AbortSignal } = {}): Promise<ManagedSession[]> {
    const sessions = await this.#dshkit.listSessions(options)
    const bindings = this.#bindings()
    const resets = this.#latestResets()
    const pinned = new Set(this.#dshkit.pinnedSessionIds())

    return sessions.map((session) => {
      const sessionId = String(session.sessionId)
      const clock = resets.get(sessionId)
      const lastPromptAt = finite(session.lastPromptAt) ? session.lastPromptAt : null
      const base = lastPromptAt ?? (finite(session.updatedAt) ? session.updatedAt : undefined)
      const effectiveActiveAt = this.#effectiveActiveAt(base, clock)
      return {
        sessionId,
        updatedAt: session.updatedAt,
        running: session.running === true,
        blank: session.blank === true,
        lastPromptAt,
        retainedBy: session.retainedBy ?? {},
        pinned: pinned.has(sessionId),
        archived: this.#dshkit.isArchived(sessionId),
        projectId: bindings.get(sessionId) ?? null,
        restoredAt: clock?.restoredAt ?? null,
        unstarredAt: clock?.unstarredAt ?? null,
        effectiveActiveAt,
        autoArchiveAt:
          effectiveActiveAt === null ? null : effectiveActiveAt + AUTO_ARCHIVE_INTERVAL_MS,
      }
    })
  }

  // -------------------------------------------------------------------------
  // 7-day auto archive
  // -------------------------------------------------------------------------

  /**
   * 执行一轮自动归档。列表读取失败向上抛（插件 tick 记日志、下轮重试）；
   * 单个会话的归档失败只记审计并继续，绝不炸整轮。
   */
  async scanOnce(): Promise<AutoArchiveScanReport> {
    if (this.#scanning) {
      return { evaluated: 0, archived: [], skipped: [], failed: [], busy: true }
    }
    this.#scanning = true
    try {
      const sessions = await this.#dshkit.listSessions()
      const nowMs = this.#now()
      const bindings = this.#bindings()
      const resets = this.#latestResets()
      const pinned = new Set(this.#dshkit.pinnedSessionIds())

      const archived: string[] = []
      const skipped: AutoArchiveSkip[] = []
      const failed: { readonly sessionId: string; readonly message: string }[] = []

      for (const session of sessions) {
        const sessionId = typeof session.sessionId === 'string' ? session.sessionId : ''
        const subjectId = sessionId.length > 0 ? sessionId : '<unknown>'
        // 已在归档集合：目标态，静默跳过（重复归档本身也是 no-op）。
        if (sessionId.length > 0 && this.#dshkit.isArchived(sessionId)) continue

        const updatedAtValid = finite(session.updatedAt)
        const lastPromptAt = finite(session.lastPromptAt) ? session.lastPromptAt : undefined
        if (sessionId.length === 0 || (!updatedAtValid && lastPromptAt === undefined)) {
          skipped.push({ sessionId: subjectId, reason: 'invalid_projection' })
          this.#auditSkip(subjectId, 'invalid_projection', {})
          continue
        }

        const clock = resets.get(sessionId)
        const base = lastPromptAt ?? session.updatedAt
        const effectiveActiveAt = this.#effectiveActiveAt(base, clock)
        if (effectiveActiveAt === null) {
          skipped.push({ sessionId, reason: 'invalid_projection' })
          this.#auditSkip(sessionId, 'invalid_projection', {})
          continue
        }
        const dueAt = effectiveActiveAt + AUTO_ARCHIVE_INTERVAL_MS
        if (nowMs <= dueAt) continue

        const reasons: AutoArchiveSkipReason[] = []
        if (pinned.has(sessionId)) reasons.push('pinned')
        if (bindings.has(sessionId)) reasons.push('project')
        if (session.running === true) reasons.push('running')
        if (hasRetention(session.retainedBy)) reasons.push('retained')
        if (reasons.length > 0) {
          for (const reason of reasons) {
            skipped.push({ sessionId, reason })
            this.#auditSkip(sessionId, reason, { effectiveActiveAt, dueAt })
          }
          continue
        }

        try {
          await this.#dshkit.archiveSession(sessionId)
          archived.push(sessionId)
          this.#audit('session.auto-archive.archive', `session:${sessionId}`, {
            effectiveActiveAt,
            dueAt,
          })
        } catch (error) {
          const code = (error as { readonly code?: unknown }).code
          if (code === 'archive_active') {
            skipped.push({ sessionId, reason: 'active_activity' })
            this.#auditSkip(sessionId, 'active_activity', { effectiveActiveAt, dueAt })
            continue
          }
          const message = error instanceof Error ? error.message : String(error)
          skipped.push({ sessionId, reason: 'archive_failed' })
          failed.push({ sessionId, message })
          this.#auditSkip(sessionId, 'archive_failed', { effectiveActiveAt, dueAt, message })
        }
      }

      return { evaluated: sessions.length, archived, skipped, failed, busy: false }
    } finally {
      this.#scanning = false
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  #requireSessionId(value: string): string {
    const parsed = nativeSessionIdSchema.safeParse(value)
    if (!parsed.success) {
      throw new SessionsMgmtError('invalid_session', 'nativeSessionId must be a non-empty string', {
        nativeSessionId: value,
      })
    }
    return parsed.data
  }

  #projectView(row: Row): ManagedProject {
    const parsed = projectIdSchema.safeParse(str(row, 'id'))
    if (!parsed.success) {
      throw new SessionsMgmtError('invalid_project', 'stored project id must be prj_*')
    }
    return {
      id: parsed.data,
      name: str(row, 'name'),
      createdAt: str(row, 'created_at'),
    }
  }

  #bindings(): Map<string, ProjectId> {
    const bindings = new Map<string, ProjectId>()
    for (const row of this.#repo.all('list_session_projects')) {
      const parsed = projectIdSchema.safeParse(str(row, 'project_id'))
      if (parsed.success) bindings.set(str(row, 'native_session_id'), parsed.data)
    }
    return bindings
  }

  /** 每类时钟重置取最新一条；行按 `occurred_at DESC, id DESC` 返回。 */
  #latestResets(): Map<string, ClockResetTimes> {
    const resets = new Map<string, { restoredAt?: string; unstarredAt?: string }>()
    for (const row of this.#repo.all('list_clock_resets')) {
      const sessionId = str(row, 'native_session_id')
      const kind = str(row, 'kind')
      const occurredAt = str(row, 'occurred_at')
      if (parseIso(occurredAt) === undefined) continue
      const entry = resets.get(sessionId) ?? {}
      if (kind === 'restore' && entry.restoredAt === undefined) entry.restoredAt = occurredAt
      if (kind === 'unstar' && entry.unstarredAt === undefined) entry.unstarredAt = occurredAt
      resets.set(sessionId, entry)
    }
    return resets
  }

  #effectiveActiveAt(base: number | undefined, clock: ClockResetTimes | undefined): number | null {
    const candidates: number[] = []
    if (base !== undefined && Number.isFinite(base)) candidates.push(base)
    const restored = clock?.restoredAt === undefined ? undefined : parseIso(clock.restoredAt)
    if (restored !== undefined) candidates.push(restored)
    const unstarred = clock?.unstarredAt === undefined ? undefined : parseIso(clock.unstarredAt)
    if (unstarred !== undefined) candidates.push(unstarred)
    return candidates.length === 0 ? null : Math.max(...candidates)
  }

  #auditSkip(sessionId: string, reason: AutoArchiveSkipReason, detail: Record<string, unknown>): void {
    this.#audit('session.auto-archive.skip', `session:${sessionId}`, { reason, ...detail })
  }

  /** Scanner audits stand alone (no business write to commit with). */
  #audit(action: string, subject: string, detail: Record<string, unknown>): void {
    this.store.withTx(() => {
      this.store.audit(SESSIONS_MGMT_ACTOR, action, subject, detail)
    })
  }
}
