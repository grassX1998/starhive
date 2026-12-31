import { resolve } from 'node:path'

import type {
  BrokerEvtBody,
  TaskFailedCheckLogResponse,
  TaskRefreshRemoteResponse,
  TaskRemoteStatus,
} from '@starhive/protocol'

import {
  listChatMetas,
  patchChatMeta,
  readChatMeta,
  withChatMetaLock,
  type ChatMeta,
} from '../chat/log.js'
import type { RemoteMergeStatus } from '../chat/managerParts/types.js'
import type { GitManager } from '../git/runner.js'
import { silentLogger, type Logger } from '../log.js'
import { KeyedLock } from '../shared/keyedLock.js'
import { ScmError } from './errors.js'
import type { ResolvedTaskRemoteContext, ScmManager } from './manager.js'
import { readTaskRemoteStatus, writeTaskRemoteStatus } from './remoteStatusStore.js'

export interface TaskMonitorDeps {
  brokerRoot: string
  scm: ScmManager
  getGit: () => GitManager | undefined
  sendTaskRemoteStatus: (body: BrokerEvtBody<'task.remoteStatus'>) => boolean
  onRemoteStatusChanged?: (chatId: string) => void | Promise<void>
  /** 拉取到远端状态后的交付托管钩子（附加 delivery 状态并执行自动合并/自动修复/解冲突判定）。 */
  onStatusPolled?: (
    chatId: string,
    status: TaskRemoteStatus,
    commit?: (finalStatus: TaskRemoteStatus) => Promise<void>,
  ) => Promise<TaskRemoteStatus>
  isConnected?: () => boolean
  now?: () => Date
  tickIntervalMs?: number
  runningIntervalMs?: number
  openIntervalMs?: number
  idleIntervalMs?: number
  maxConcurrentPolls?: number
  mergeCheckCacheMs?: number
  logger?: Logger
}

export interface TaskMonitor {
  start(): void
  stop(): void
  pollOnce(): Promise<void>
  refreshTask(chatId: string, opts?: { force?: boolean }): Promise<TaskRefreshRemoteResponse>
  failedCheckLog(chatId: string, checkId: string): Promise<TaskFailedCheckLogResponse>
  checkRemoteMerged(
    meta: ChatMeta,
    opts?: { localHeadSha?: string },
  ): Promise<RemoteMergeStatus | null>
  triggerForRepo(repoRoot: string): void
  triggerForChat(chatId: string): void
  scheduleRefresh(chatId: string, delayMs: number): void
  triggerAll(): void
}

interface PollEntry {
  lastPolledAt: number
  nextDueAt: number
  etag?: string
  etagSha?: string
  etagPipelineId?: number
  status?: TaskRemoteStatus
  fingerprint?: string
}

export function statusFingerprint(status: TaskRemoteStatus): string {
  const { syncedAt: _syncedAt, ...rest } = status
  return JSON.stringify(rest)
}

export function computeAdaptiveIntervalMs(
  status: TaskRemoteStatus | undefined,
  connected: boolean,
  intervals: { runningMs: number; openMs: number; idleMs: number },
  nowMs: number,
): number {
  if (!connected) return intervals.idleMs
  let nextMs = intervals.openMs
  if (status !== undefined) {
    if (status.ci.state === 'running' || status.ci.state === 'pending') {
      nextMs = intervals.runningMs
    } else if (
      status.mergedIntoBase ||
      status.pr?.state === 'merged' ||
      status.pr?.state === 'closed'
    ) {
      nextMs = intervals.idleMs
    } else if (
      status.delivery !== undefined &&
      (status.delivery.phase === 'watching' ||
        status.delivery.phase === 'fixing_ci' ||
        status.delivery.phase === 'resolving_conflict' ||
        status.delivery.phase === 'merging')
    ) {
      nextMs = intervals.runningMs
    } else if (status.pr?.state === 'open') {
      nextMs = intervals.openMs
    } else {
      nextMs = intervals.openMs
    }
    if (status.rateLimitedUntil !== undefined) {
      const limitMs = Date.parse(status.rateLimitedUntil)
      if (Number.isFinite(limitMs) && limitMs > nowMs) {
        nextMs = Math.max(nextMs, limitMs - nowMs)
      }
    }
  }
  return nextMs
}

export function createTaskMonitor(deps: TaskMonitorDeps): TaskMonitor {
  const now = deps.now ?? (() => new Date())
  const logger = deps.logger ?? silentLogger
  const tickIntervalMs = Math.max(20, Math.trunc(deps.tickIntervalMs ?? 5_000))
  const intervals = {
    runningMs: Math.max(20, Math.trunc(deps.runningIntervalMs ?? 20_000)),
    openMs: Math.max(50, Math.trunc(deps.openIntervalMs ?? 60_000)),
    idleMs: Math.max(100, Math.trunc(deps.idleIntervalMs ?? 300_000)),
  }
  const maxConcurrentPolls = Math.max(1, Math.trunc(deps.maxConcurrentPolls ?? 3))
  const mergeCheckCacheMs = Math.max(0, Math.trunc(deps.mergeCheckCacheMs ?? 15_000))

  const entries = new Map<string, PollEntry>()
  const inFlight = new Map<string, Promise<TaskRefreshRemoteResponse>>()
  const activePolls = new Set<string>()
  const chatLocks = new KeyedLock()
  const scheduledRefreshes = new Map<string, ReturnType<typeof setTimeout>>()
  const pendingFollowupRefresh = new Set<string>()
  let timer: ReturnType<typeof setInterval> | null = null
  let polling = false
  let stopped = false

  function clearScheduledRefresh(chatId: string): void {
    const existing = scheduledRefreshes.get(chatId)
    if (existing !== undefined) {
      clearTimeout(existing)
      scheduledRefreshes.delete(chatId)
    }
  }

  async function resolveLocalHeadSha(
    ctx: ResolvedTaskRemoteContext,
    workRoot: string,
  ): Promise<string | undefined> {
    const git = deps.getGit()
    if (git === undefined) return undefined
    const check = await git
      .mergeCheck({
        root: workRoot,
        branch: ctx.branch,
        baseRef: ctx.baseBranch,
      })
      .catch(() => null)
    // 刚切分支且尚无新提交时 headSha 等于基线 commit，不传给无 PR 的 CI 轮询以避免误报历史基线 CI 失败
    if (check === null || check.headSha === null || !check.hasCommits) return undefined
    return check.headSha
  }

  async function pollMeta(
    meta: ChatMeta,
    opts: { force?: boolean; respectConfigDisabled?: boolean },
  ): Promise<TaskRefreshRemoteResponse | null> {
    activePolls.add(meta.chatId)
    try {
      return await chatLocks.run(meta.chatId, async () => {
        clearScheduledRefresh(meta.chatId)
        const ctx = await deps.scm.resolveTaskRemote(meta)
        if (ctx === null) {
          if (opts.force === true) {
            throw new ScmError(
              'BAD_REQUEST',
              '当前 Task 未绑定有效远端或访问令牌，请先在「设置 → 远端仓库」或「项目设置」配置',
            )
          }
          const nowMs = now().getTime()
          entries.set(meta.chatId, {
            lastPolledAt: nowMs,
            nextDueAt: nowMs + intervals.idleMs,
          })
          return null
        }
        if (meta.workspace?.vcsKind === 'git-local') {
          let upgraded = false
          await withChatMetaLock(deps.brokerRoot, meta.chatId, async () => {
            const latest = await readChatMeta(deps.brokerRoot, meta.chatId)
            if (latest?.workspace?.vcsKind !== 'git-local') return
            const {
              autoMergeLocal: _autoMergeLocal,
              autoMergeLocalStrategy: _autoMergeLocalStrategy,
              ...restWs
            } = latest.workspace
            await patchChatMeta(deps.brokerRoot, meta.chatId, {
              workspace: { ...restWs, vcsKind: 'git-remote' },
              updatedAt: now().toISOString(),
            })
            upgraded = true
          }).catch(() => undefined)
          if (upgraded) {
            await deps.onRemoteStatusChanged?.(meta.chatId)
          }
        }
        if (opts.respectConfigDisabled === true && ctx.config?.ciMonitorEnabled === false) {
          const nowMs = now().getTime()
          entries.set(meta.chatId, {
            ...(entries.get(meta.chatId) ?? {}),
            lastPolledAt: nowMs,
            nextDueAt: nowMs + intervals.idleMs,
          })
          return null
        }

        const workRoot = meta.worktree?.path ?? meta.cwd
        const headSha = await resolveLocalHeadSha(ctx, workRoot)
        let entry = entries.get(meta.chatId)
        let previous = entry?.status
        if (previous === undefined) {
          previous = (await readTaskRemoteStatus(deps.brokerRoot, meta.chatId)) ?? undefined
        }
        const prevFingerprint =
          entry?.fingerprint ?? (previous !== undefined ? statusFingerprint(previous) : undefined)

        const result = await deps.scm.pollTaskRemote(ctx, {
          ...(headSha !== undefined ? { headSha } : {}),
          ...(opts.force !== true && entry?.etag !== undefined ? { etag: entry.etag } : {}),
          ...(opts.force !== true && entry?.etagSha !== undefined
            ? { etagSha: entry.etagSha }
            : {}),
          ...(opts.force !== true && entry?.etagPipelineId !== undefined
            ? { etagPipelineId: entry.etagPipelineId }
            : {}),
          ...(previous !== undefined ? { previous } : {}),
        })

        let committed = false
        const commitFinalStatus = async (committedStatus: TaskRemoteStatus): Promise<void> => {
          committed = true
          const nowMs = now().getTime()
          const connected = deps.isConnected?.() ?? true
          const nextInterval = computeAdaptiveIntervalMs(committedStatus, connected, intervals, nowMs)
          const fp = statusFingerprint(committedStatus)
          const changed = fp !== prevFingerprint

          entry = {
            lastPolledAt: nowMs,
            nextDueAt: nowMs + nextInterval,
            ...(result.etag !== undefined ? { etag: result.etag } : {}),
            ...(result.etagSha !== undefined ? { etagSha: result.etagSha } : {}),
            ...(result.etagPipelineId !== undefined
              ? { etagPipelineId: result.etagPipelineId }
              : {}),
            status: committedStatus,
            fingerprint: fp,
          }
          entries.set(meta.chatId, entry)

          if (changed || opts.force === true || previous === undefined) {
            await writeTaskRemoteStatus(deps.brokerRoot, meta.chatId, committedStatus)
            deps.sendTaskRemoteStatus({ chatId: meta.chatId, status: committedStatus })
            await deps.onRemoteStatusChanged?.(meta.chatId)
          }
        }

        const finalStatus =
          deps.onStatusPolled !== undefined
            ? await deps.onStatusPolled(meta.chatId, result.status, commitFinalStatus).catch(error => {
                logger.warn(
                  `delivery autopilot hook failed for ${meta.chatId}: ${(error as Error).message}`,
                )
                return result.status
              })
            : result.status

        if (!committed) {
          await commitFinalStatus(finalStatus)
        }

        return { remoteStatus: finalStatus }
      })
    } finally {
      activePolls.delete(meta.chatId)
    }
  }

  async function refreshTask(
    chatId: string,
    opts: { force?: boolean } = {},
  ): Promise<TaskRefreshRemoteResponse> {
    const existing = inFlight.get(chatId)
    if (existing !== undefined) return existing

    const run = (async (): Promise<TaskRefreshRemoteResponse> => {
      const meta = await readChatMeta(deps.brokerRoot, chatId)
      if (meta === null) {
        throw new ScmError('NOT_FOUND', `对话不存在：${chatId}`)
      }
      if (meta.kind !== 'task') {
        throw new ScmError('BAD_REQUEST', '仅 Task 会话支持远端 PR/CI 状态查询')
      }
      const res = await pollMeta(meta, { force: true, respectConfigDisabled: false })
      if (res === null) {
        throw new ScmError('BAD_REQUEST', '当前 Task 未绑定远端账号或无可查询分支')
      }
      return res
    })().finally(() => {
      if (inFlight.get(chatId) === run) inFlight.delete(chatId)
      if (pendingFollowupRefresh.delete(chatId) && !stopped) {
        triggerForChat(chatId)
      }
    })
    inFlight.set(chatId, run)
    return run
  }

  async function pollOnce(): Promise<void> {
    if (stopped || polling) return
    polling = true
    try {
      const metas = await listChatMetas(deps.brokerRoot).catch(() => [] as ChatMeta[])
      if (stopped) return
      const activeTasks = metas.filter(
        meta =>
          meta.kind === 'task' &&
          meta.archived !== true &&
          meta.closedAt === undefined &&
          meta.worktree !== undefined &&
          meta.worktree.cleanedAt === undefined,
      )
      const activeIds = new Set(activeTasks.map(item => item.chatId))
      for (const id of entries.keys()) {
        if (!activeIds.has(id)) {
          entries.delete(id)
          clearScheduledRefresh(id)
          pendingFollowupRefresh.delete(id)
        }
      }

      const nowMs = now().getTime()
      const due = activeTasks.filter(meta => {
        if (inFlight.has(meta.chatId) || activePolls.has(meta.chatId)) return false
        const entry = entries.get(meta.chatId)
        if (entry === undefined) return true
        if (entry.status?.rateLimitedUntil !== undefined) {
          const untilMs = Date.parse(entry.status.rateLimitedUntil)
          if (Number.isFinite(untilMs) && nowMs < untilMs) return false
        }
        return nowMs >= entry.nextDueAt
      })
      if (due.length === 0) return

      let cursor = 0
      const workers = Array.from(
        { length: Math.min(maxConcurrentPolls, due.length) },
        async () => {
          while (cursor < due.length && !stopped) {
            const target = due[cursor++]!
            try {
              await pollMeta(target, { force: false, respectConfigDisabled: true })
            } catch (error) {
              logger.warn(
                `task monitor poll failed for ${target.chatId}: ${(error as Error).message}`,
              )
              const t = now().getTime()
              entries.set(target.chatId, {
                ...(entries.get(target.chatId) ?? {}),
                lastPolledAt: t,
                nextDueAt: t + intervals.idleMs,
              })
            }
          }
        },
      )
      await Promise.all(workers)
    } finally {
      polling = false
    }
  }

  async function failedCheckLog(
    chatId: string,
    checkId: string,
  ): Promise<TaskFailedCheckLogResponse> {
    const meta = await readChatMeta(deps.brokerRoot, chatId)
    if (meta === null) {
      throw new ScmError('NOT_FOUND', `对话不存在：${chatId}`)
    }
    const ctx = await deps.scm.resolveTaskRemote(meta)
    if (ctx === null) {
      throw new ScmError('UNAUTHORIZED', '未找到关联的远端账号或访问令牌')
    }
    return deps.scm.fetchFailedCheckLog(ctx, checkId)
  }

  async function checkRemoteMerged(
    meta: ChatMeta,
    opts?: { localHeadSha?: string },
  ): Promise<RemoteMergeStatus | null> {
    const cachedEntry = entries.get(meta.chatId)
    const diskCached =
      cachedEntry?.status ?? (await readTaskRemoteStatus(deps.brokerRoot, meta.chatId).catch(() => null))

    const normalizeSha = (sha: string | undefined): string | undefined => {
      const trimmed = sha?.trim().toLowerCase()
      return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
    }

    const toMergeStatus = (status: TaskRemoteStatus): RemoteMergeStatus => {
      const merged = status.mergedIntoBase || status.pr?.state === 'merged'
      return {
        merged,
        ...(merged && status.headSha !== undefined ? { mergedHeadSha: status.headSha } : {}),
        ...(status.pr !== undefined ? { prState: status.pr.state, prUrl: status.pr.url } : {}),
        ciState: status.ci.state,
      }
    }

    const requestedLocalHead = normalizeSha(opts?.localHeadSha)

    if (diskCached !== null) {
      const quick = toMergeStatus(diskCached)
      const cachedMergedHead = normalizeSha(quick.mergedHeadSha)
      if (
        quick.merged &&
        cachedMergedHead !== undefined &&
        (requestedLocalHead === undefined || cachedMergedHead === requestedLocalHead)
      ) {
        return quick
      }
      const nowMs = now().getTime()
      const syncedMs = Date.parse(diskCached.syncedAt)
      if (
        cachedEntry !== undefined &&
        nowMs - cachedEntry.lastPolledAt < mergeCheckCacheMs
      ) {
        return quick
      }
      if (Number.isFinite(syncedMs) && nowMs - syncedMs < mergeCheckCacheMs) {
        return quick
      }
    }

    try {
      const existing = inFlight.get(meta.chatId)
      const fresh =
        existing !== undefined
          ? await existing
          : await pollMeta(meta, { force: false, respectConfigDisabled: false })
      if (fresh !== null) return toMergeStatus(fresh.remoteStatus)
    } catch {
      // 静默降级为最近缓存，避免网络异常阻塞归档检查
    }
    return diskCached !== null ? toMergeStatus(diskCached) : null
  }

  function triggerForChat(chatId: string): void {
    if (stopped) return
    clearScheduledRefresh(chatId)
    if (inFlight.has(chatId)) {
      pendingFollowupRefresh.add(chatId)
      return
    }
    void refreshTask(chatId, { force: true }).catch(() => undefined)
  }

  function scheduleRefresh(chatId: string, delayMs: number): void {
    clearScheduledRefresh(chatId)
    if (stopped) return
    const entry = entries.get(chatId)
    const nowMs = now().getTime()
    if (entry?.status?.rateLimitedUntil !== undefined) {
      const untilMs = Date.parse(entry.status.rateLimitedUntil)
      if (Number.isFinite(untilMs) && untilMs > nowMs) return
    }
    const clampedDelayMs = Math.max(20, Math.min(60_000, Math.trunc(delayMs)))
    const handle = setTimeout(() => {
      scheduledRefreshes.delete(chatId)
      triggerForChat(chatId)
    }, clampedDelayMs)
    handle.unref?.()
    scheduledRefreshes.set(chatId, handle)
  }

  function triggerForRepo(repoRoot: string): void {
    if (stopped) return
    void (async () => {
      const resolvedRoot = resolve(repoRoot)
      const mainRoot =
        (await deps.getGit()?.resolveMainRepoRoot?.(resolvedRoot).catch(() => null)) ?? resolvedRoot
      if (stopped) return
      const metas = await listChatMetas(deps.brokerRoot).catch(() => [] as ChatMeta[])
      if (stopped) return
      for (const meta of metas) {
        if (stopped) return
        if (meta.kind !== 'task' || meta.archived === true || meta.closedAt !== undefined) continue
        const matchesWorktree =
          meta.worktree !== undefined && resolve(meta.worktree.path) === resolvedRoot
        const matchesProject =
          meta.projectPath !== undefined && resolve(meta.projectPath) === resolve(mainRoot)
        if (matchesWorktree || matchesProject) {
          triggerForChat(meta.chatId)
        }
      }
    })()
  }

  function triggerAll(): void {
    if (stopped) return
    for (const [chatId, entry] of entries.entries()) {
      entries.set(chatId, { ...entry, nextDueAt: 0 })
    }
    void pollOnce()
  }

  function start(): void {
    stopped = false
    if (timer !== null) return
    void pollOnce()
    timer = setInterval(() => {
      void pollOnce()
    }, tickIntervalMs)
    timer.unref?.()
  }

  function stop(): void {
    stopped = true
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    for (const handle of scheduledRefreshes.values()) {
      clearTimeout(handle)
    }
    scheduledRefreshes.clear()
    pendingFollowupRefresh.clear()
  }

  return {
    start,
    stop,
    pollOnce,
    refreshTask,
    failedCheckLog,
    checkRemoteMerged,
    triggerForRepo,
    triggerForChat,
    scheduleRefresh,
    triggerAll,
  }
}
