import type { HostAgentStateBoard } from '@starhive/protocol'

import type { ChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import type { ScmManager } from '../scm/manager.js'
import { normalizeProjectPath } from './storeHelpers.js'
import { inspectProjectVcsStatus, type LiveProjectVcsStatus } from './taskBridgeHelpers.js'

export const DEFAULT_PROJECT_VCS_CACHE_TTL_MS = 45_000
export const DEFAULT_PROJECT_VCS_CONCURRENCY = 4
export const DEFAULT_STATE_BOARD_CACHE_TTL_MS = 1_500
export const DEFAULT_BROADCAST_DEBOUNCE_MS = 200

export interface ProjectVcsCacheOptions {
  ttlMs?: number
  concurrency?: number
  now?: () => Date
}

interface CachedVcsEntry {
  status: LiveProjectVcsStatus | null
  expiresAt: number
}

/**
 * 项目 VCS 状态缓存（含 per-project singleflight、并发度上限与显式失效版本号保护）。
 * 同一 Broker 下的设备 HostAgent 与全部 Bot 运行时共享同一实例，避免重复并发 spawn 大量 git 子进程。
 */
export class ProjectVcsCache {
  private readonly ttlMs: number
  private readonly concurrency: number
  private readonly now: () => Date
  private readonly entries = new Map<string, CachedVcsEntry>()
  private readonly inflight = new Map<string, Promise<LiveProjectVcsStatus | null>>()
  private readonly projectGenerations = new Map<string, number>()
  private readonly slotWaiters: Array<() => void> = []
  private activeSlots = 0
  private globalGeneration = 0

  constructor(options?: ProjectVcsCacheOptions) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_PROJECT_VCS_CACHE_TTL_MS
    this.concurrency = Math.max(1, options?.concurrency ?? DEFAULT_PROJECT_VCS_CONCURRENCY)
    this.now = options?.now ?? (() => new Date())
  }

  private async runWithSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeSlots >= this.concurrency) {
      await new Promise<void>(resolve => {
        this.slotWaiters.push(resolve)
      })
    }
    this.activeSlots += 1
    try {
      return await fn()
    } finally {
      this.activeSlots -= 1
      const next = this.slotWaiters.shift()
      if (next !== undefined) next()
    }
  }

  private generationFor(normPath: string): string {
    return `${this.globalGeneration}:${this.projectGenerations.get(normPath) ?? 0}`
  }

  invalidate(projectPath?: string): void {
    if (projectPath === undefined) {
      this.globalGeneration += 1
      this.entries.clear()
      return
    }
    const norm = normalizeProjectPath(projectPath)
    this.projectGenerations.set(norm, (this.projectGenerations.get(norm) ?? 0) + 1)
    this.entries.delete(norm)
  }

  async inspectOne(
    projectPath: string,
    git: GitManager | undefined,
    scm: ScmManager | null | undefined,
  ): Promise<LiveProjectVcsStatus | null> {
    if (git?.inspectDirectory === undefined) return null
    const norm = normalizeProjectPath(projectPath)
    const nowMs = this.now().getTime()
    const cached = this.entries.get(norm)
    if (cached !== undefined && nowMs < cached.expiresAt) {
      return cached.status
    }
    const existing = this.inflight.get(norm)
    if (existing !== undefined) return existing

    const startGen = this.generationFor(norm)
    const promise = this.runWithSlot(() => inspectProjectVcsStatus(norm, git, scm))
      .then(status => {
        if (this.generationFor(norm) === startGen && this.ttlMs > 0) {
          this.entries.set(norm, {
            status,
            expiresAt: this.now().getTime() + this.ttlMs,
          })
        }
        return status
      })
      .finally(() => {
        if (this.inflight.get(norm) === promise) {
          this.inflight.delete(norm)
        }
      })

    this.inflight.set(norm, promise)
    return promise
  }

  async inspectMany(
    projectPaths: readonly string[],
    git: GitManager | undefined,
    scm: ScmManager | null | undefined,
  ): Promise<Map<string, LiveProjectVcsStatus>> {
    const result = new Map<string, LiveProjectVcsStatus>()
    if (git?.inspectDirectory === undefined || projectPaths.length === 0) return result

    const uniquePaths: string[] = []
    const seen = new Set<string>()
    for (const raw of projectPaths) {
      const norm = normalizeProjectPath(raw)
      if (!seen.has(norm)) {
        seen.add(norm)
        uniquePaths.push(norm)
      }
    }

    await Promise.all(
      uniquePaths.map(async norm => {
        const status = await this.inspectOne(norm, git, scm)
        if (status !== null) result.set(norm, status)
      }),
    )
    return result
  }
}

export interface SharedStateBoardCacheOptions {
  boardTtlMs?: number
  vcsTtlMs?: number
  vcsConcurrency?: number
  now?: () => Date
}

interface CachedBoardEntry {
  board: HostAgentStateBoard
  expiresAt: number
}

interface CachedMetasEntry {
  metas: ChatMeta[]
  expiresAt: number
}

/**
 * 跨设备 HostAgent 与多个 Bot 运行时共享的状态板加速缓存：
 * - `vcs`: 项目级 VCS 探测 TTL + singleflight + 并发度限流缓存；
 * - `chatMetas`: 同一 brokerRoot 的 `listChatMetas` 短 TTL + singleflight 缓存；
 * - `boards`: 按 `(partition, scope, projectFilter)` 分区的 `buildStateBoard` 短 TTL + singleflight 缓存。
 */
export class SharedStateBoardCache {
  readonly vcs: ProjectVcsCache
  private readonly boardTtlMs: number
  private readonly now: () => Date
  private readonly boardEntries = new Map<string, CachedBoardEntry>()
  private readonly boardInflight = new Map<string, Promise<HostAgentStateBoard>>()
  private readonly metasEntries = new Map<string, CachedMetasEntry>()
  private readonly metasInflight = new Map<string, Promise<ChatMeta[]>>()
  private boardGeneration = 0

  constructor(options?: SharedStateBoardCacheOptions) {
    this.now = options?.now ?? (() => new Date())
    this.boardTtlMs = options?.boardTtlMs ?? DEFAULT_STATE_BOARD_CACHE_TTL_MS
    this.vcs = new ProjectVcsCache({
      ...(options?.vcsTtlMs !== undefined ? { ttlMs: options.vcsTtlMs } : {}),
      ...(options?.vcsConcurrency !== undefined ? { concurrency: options.vcsConcurrency } : {}),
      now: this.now,
    })
  }

  invalidateBoard(): void {
    this.boardGeneration += 1
    this.boardEntries.clear()
    this.metasEntries.clear()
  }

  invalidateVcs(projectPath?: string): void {
    this.vcs.invalidate(projectPath)
    this.invalidateBoard()
  }

  async getChatMetas(brokerRoot: string, loader: () => Promise<ChatMeta[]>): Promise<ChatMeta[]> {
    const nowMs = this.now().getTime()
    const cached = this.metasEntries.get(brokerRoot)
    if (cached !== undefined && nowMs < cached.expiresAt) {
      return cached.metas
    }
    const existing = this.metasInflight.get(brokerRoot)
    if (existing !== undefined) return existing

    const startGen = this.boardGeneration
    const promise = loader()
      .then(metas => {
        if (this.boardGeneration === startGen && this.boardTtlMs > 0) {
          this.metasEntries.set(brokerRoot, {
            metas,
            expiresAt: this.now().getTime() + this.boardTtlMs,
          })
        }
        return metas
      })
      .finally(() => {
        if (this.metasInflight.get(brokerRoot) === promise) {
          this.metasInflight.delete(brokerRoot)
        }
      })

    this.metasInflight.set(brokerRoot, promise)
    return promise
  }

  async getOrBuildBoard(
    key: string,
    builder: () => Promise<HostAgentStateBoard>,
  ): Promise<HostAgentStateBoard> {
    const nowMs = this.now().getTime()
    const cached = this.boardEntries.get(key)
    if (cached !== undefined && nowMs < cached.expiresAt) {
      return cached.board
    }
    const existing = this.boardInflight.get(key)
    if (existing !== undefined) return existing

    const startGen = this.boardGeneration
    const promise = builder()
      .then(board => {
        if (this.boardGeneration === startGen && this.boardTtlMs > 0) {
          this.boardEntries.set(key, {
            board,
            expiresAt: this.now().getTime() + this.boardTtlMs,
          })
        }
        return board
      })
      .finally(() => {
        if (this.boardInflight.get(key) === promise) {
          this.boardInflight.delete(key)
        }
      })

    this.boardInflight.set(key, promise)
    return promise
  }
}

/**
 * Leading + Trailing Coalesce 防抖广播调度器：
 * - 空闲且不在合并窗口内时立即执行（无首帧延迟）；
 * - 执行期间或合并窗口内的多次连续触发全部合并为最多 1 次 trailing 补发；
 * - 同一时间严格最多 1 个在途执行 + 1 个待补发，防止 peer 批量断连/重连引发级联广播风暴。
 */
export class CoalescedBroadcaster {
  private readonly debounceMs: number
  private readonly now: () => number
  private timer: NodeJS.Timeout | null = null
  private inflight: Promise<void> | null = null
  private pendingTrailing = false
  private lastFinishedAt = 0
  private stopped = false
  private activeResolvers: Array<() => void> = []
  private trailingResolvers: Array<() => void> = []

  constructor(
    private readonly run: () => Promise<void>,
    debounceMs = DEFAULT_BROADCAST_DEBOUNCE_MS,
    now: () => number = () => Date.now(),
  ) {
    this.debounceMs = Math.max(0, debounceMs)
    this.now = now
  }

  schedule(): Promise<void> {
    if (this.stopped) return Promise.resolve()

    if (this.inflight !== null) {
      this.pendingTrailing = true
      return new Promise<void>(resolve => {
        this.trailingResolvers.push(resolve)
      })
    }

    const elapsed = this.lastFinishedAt > 0 ? this.now() - this.lastFinishedAt : this.debounceMs
    const remaining = this.debounceMs - elapsed
    if (remaining > 0) {
      return new Promise<void>(resolve => {
        this.trailingResolvers.push(resolve)
        if (this.timer === null) {
          this.armTimer(remaining)
        }
      })
    }

    return new Promise<void>(resolve => {
      this.activeResolvers.push(resolve)
      this.startRun()
    })
  }

  private armTimer(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.stopped) {
        this.flushResolvers(this.trailingResolvers)
        return
      }
      this.activeResolvers.push(...this.trailingResolvers.splice(0, this.trailingResolvers.length))
      this.startRun()
    }, delayMs)
    this.timer.unref?.()
  }

  private startRun(): void {
    if (this.stopped) {
      this.flushResolvers(this.activeResolvers)
      this.flushResolvers(this.trailingResolvers)
      return
    }
    const batchResolvers = this.activeResolvers.splice(0, this.activeResolvers.length)
    const task = this.run()
      .catch(() => undefined)
      .finally(() => {
        if (this.inflight === task) {
          this.inflight = null
        }
        this.lastFinishedAt = this.now()
        this.flushResolvers(batchResolvers)
        if (this.stopped) {
          this.pendingTrailing = false
          this.flushResolvers(this.trailingResolvers)
          return
        }
        if (this.pendingTrailing) {
          this.pendingTrailing = false
          if (this.timer === null) {
            this.armTimer(this.debounceMs)
          }
        }
      })
    this.inflight = task
  }

  private flushResolvers(list: Array<() => void>): void {
    while (list.length > 0) {
      list.shift()?.()
    }
  }

  stop(): void {
    this.stopped = true
    this.pendingTrailing = false
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.flushResolvers(this.activeResolvers)
    this.flushResolvers(this.trailingResolvers)
  }
}
