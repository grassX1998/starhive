import { randomBytes } from 'node:crypto'

import { silentLogger, type Logger } from '../log.js'
import { sanitizeUntrustedText } from '../shared/untrustedFence.js'
import {
  DEFAULT_SPEC_LOOP_LOCK_TTL_MS,
  SpecLoopSingleFlightLock,
  type SpecLoopLockSnapshot,
  type SpecLoopPhase,
} from './specLoopLock.js'
import {
  DEFAULT_MAX_HISTORY_ENTRIES,
  DEFAULT_MAX_PLAN_CHARS,
  buildFreshBuildPrompt,
  buildFreshPlanPrompt,
  consolidateSpecPlan,
  dedupeSpecWorkItems,
  normalizeWorkKey,
  resolveSpecLoopDeliveryMode,
  type InFlightTaskSnapshot,
  type ProjectSpecLoopPolicy,
  type ResolvedSpecLoopDeliveryMode,
  type SkippedWorkItem,
  type SpecIterationDigest,
  type SpecLoopDeliveryMode,
  type SpecWorkItem,
} from './specLoopPolicy.js'

export interface SpecLoopPlanSessionInput {
  runId: string
  specId: string
  projectPath: string
  iteration: number
  /** 始终为 true：每轮 Plan 必须在干净上下文的新会话中执行，避免 context rot。 */
  freshSession: true
  prompt: string
  inFlightTasks: readonly InFlightTaskSnapshot[]
  activeBranches: readonly string[]
  delivery: ResolvedSpecLoopDeliveryMode
  signal?: AbortSignal
}

export interface SpecLoopPlanSessionOutput {
  chatId: string
  planText: string
  workItems: SpecWorkItem[]
  done?: boolean
  summary?: string
}

export interface SpecLoopBuildSessionInput {
  runId: string
  specId: string
  projectPath: string
  iteration: number
  /** 始终为 true：每轮 Build 必须在干净上下文的新会话中执行。 */
  freshSession: true
  /** 始终为 'worktree'：每个工作项在隔离 Worktree 中执行。 */
  workspaceMode: 'worktree'
  item: SpecWorkItem
  prompt: string
  delivery: ResolvedSpecLoopDeliveryMode
  signal?: AbortSignal
}

export interface SpecLoopBuildSessionOutput {
  chatId: string
  branch?: string
  prUrl?: string
  isDraftPr?: boolean
  status: 'ok' | 'failed'
  summary: string
}

export interface SpecLoopConsolidateSessionInput {
  runId: string
  specId: string
  projectPath: string
  iteration: number
  freshSession: true
  planText: string
  history: readonly SpecIterationDigest[]
  maxPlanChars: number
  signal?: AbortSignal
}

export interface SpecLoopConsolidateSessionOutput {
  chatId?: string
  planText: string
  summary?: string
}

export interface SpecLoopEngineDeps {
  listInFlightTasks: (projectPath: string) => Promise<InFlightTaskSnapshot[]> | InFlightTaskSnapshot[]
  listActiveBranches: (projectPath: string) => Promise<string[]> | string[]
  runPlanSession: (input: SpecLoopPlanSessionInput) => Promise<SpecLoopPlanSessionOutput>
  runBuildSession: (input: SpecLoopBuildSessionInput) => Promise<SpecLoopBuildSessionOutput>
  runConsolidateSession?: (
    input: SpecLoopConsolidateSessionInput,
  ) => Promise<SpecLoopConsolidateSessionOutput>
  lock?: SpecLoopSingleFlightLock
  now?: () => number
  logger?: Logger
  onPhaseChange?: (event: {
    runId: string
    specId: string
    projectPath: string
    iteration: number
    phase: SpecLoopPhase
  }) => void
}

export interface SpecLoopRunRequest {
  projectPath: string
  specId: string
  specContent: string
  initialPlan?: string
  requestedDeliveryMode?: SpecLoopDeliveryMode
  projectPolicy?: ProjectSpecLoopPolicy
  maxIterations?: number
  maxItemsPerIteration?: number
  maxPlanChars?: number
  maxHistoryEntries?: number
  lockTtlMs?: number
  signal?: AbortSignal
}

export interface SpecLoopBuildRecord {
  itemId: string
  title: string
  chatId: string
  branch?: string
  prUrl?: string
  isDraftPr?: boolean
  status: 'ok' | 'failed'
  summary: string
}

export interface SpecLoopIterationRecord {
  iteration: number
  planChatId: string
  consolidateChatId?: string
  acceptedItems: SpecWorkItem[]
  skippedItems: SkippedWorkItem[]
  builds: SpecLoopBuildRecord[]
  planCompressed: boolean
  summary: string
}

export type SpecLoopRunStatus =
  | 'converged'
  | 'max_iterations'
  | 'locked'
  | 'failed'
  | 'aborted'

export interface SpecLoopRunResult {
  runId: string
  specId: string
  projectPath: string
  status: SpecLoopRunStatus
  delivery: ResolvedSpecLoopDeliveryMode
  iterations: SpecLoopIterationRecord[]
  finalPlan: string
  history: SpecIterationDigest[]
  startedAt: string
  finishedAt: string
  durationMs: number
  lockHolder?: SpecLoopLockSnapshot
  evictedExpiredLock?: SpecLoopLockSnapshot
  error?: string
}

const DEFAULT_MAX_ITERATIONS = 5
const DEFAULT_MAX_ITEMS_PER_ITERATION = 3

/**
 * Fresh-Context Spec-Loop 迭代引擎（plan / build / consolidate）：
 * - 项目/Spec 级单飞锁防并发重入，支持租约超时自动回收与异常必释放；
 * - 每轮迭代在干净上下文（freshSession）+ 隔离 Worktree 中运行，避免长会话 context rot；
 * - 注入活跃 Task 与分支清单执行 In-Flight 双向去重；
 * - 严格默认 `draft_pr` 交付姿态，仅项目级显式配置允许升档为 `autopilot`；
 * - 每轮末尾执行有界 `consolidate` 压缩，保障上下文预算可控。
 */
export class FreshContextSpecLoopEngine {
  private readonly lock: SpecLoopSingleFlightLock
  private readonly now: () => number
  private readonly logger: Logger

  constructor(private readonly deps: SpecLoopEngineDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.lock = deps.lock ?? new SpecLoopSingleFlightLock({ now: this.now })
    this.logger = deps.logger ?? silentLogger
  }

  inspectLock(projectPath: string, specId: string): SpecLoopLockSnapshot | null {
    return this.lock.inspect(projectPath, specId)
  }

  listActiveLocks(): SpecLoopLockSnapshot[] {
    return this.lock.listActive()
  }

  private emitPhase(
    runId: string,
    specId: string,
    projectPath: string,
    iteration: number,
    phase: SpecLoopPhase,
  ): void {
    this.deps.onPhaseChange?.({ runId, specId, projectPath, iteration, phase })
  }

  async run(request: SpecLoopRunRequest): Promise<SpecLoopRunResult> {
    const runId = `specloop_${randomBytes(6).toString('hex')}`
    const startedMs = this.now()
    const delivery = resolveSpecLoopDeliveryMode({
      ...(request.requestedDeliveryMode !== undefined
        ? { requestedMode: request.requestedDeliveryMode }
        : {}),
      ...(request.projectPolicy !== undefined ? { projectPolicy: request.projectPolicy } : {}),
    })

    const maxIterations = Math.max(1, Math.trunc(request.maxIterations ?? DEFAULT_MAX_ITERATIONS))
    const maxItemsPerIteration = Math.max(
      1,
      Math.trunc(request.maxItemsPerIteration ?? DEFAULT_MAX_ITEMS_PER_ITERATION),
    )
    const maxPlanChars = Math.max(256, Math.trunc(request.maxPlanChars ?? DEFAULT_MAX_PLAN_CHARS))
    const maxHistoryEntries = Math.max(
      1,
      Math.trunc(request.maxHistoryEntries ?? DEFAULT_MAX_HISTORY_ENTRIES),
    )
    const lockTtlMs = request.lockTtlMs ?? DEFAULT_SPEC_LOOP_LOCK_TTL_MS

    const acquired = this.lock.tryAcquire({
      projectPath: request.projectPath,
      specId: request.specId,
      runId,
      ttlMs: lockTtlMs,
      phase: 'planning',
      iteration: 0,
    })

    if (!acquired.acquired) {
      const finishedMs = this.now()
      return {
        runId,
        specId: request.specId,
        projectPath: request.projectPath,
        status: 'locked',
        delivery,
        iterations: [],
        finalPlan: request.initialPlan ?? '',
        history: [],
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs),
        lockHolder: acquired.existing,
      }
    }

    const iterations: SpecLoopIterationRecord[] = []
    let currentPlan = request.initialPlan ?? ''
    let history: SpecIterationDigest[] = []
    const completedKeys = new Set<string>()
    const localDispatchedTasks: InFlightTaskSnapshot[] = []
    const localDispatchedBranches = new Set<string>()
    let status: SpecLoopRunStatus = 'max_iterations'
    let errorMessage: string | undefined

    try {
      for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
        if (request.signal?.aborted) {
          status = 'aborted'
          break
        }

        // 1. PLAN 阶段（干净上下文 + 注入最新活跃 Task 与分支清单）
        this.lock.renew(acquired.key, acquired.token, {
          ttlMs: lockTtlMs,
          phase: 'planning',
          iteration,
        })
        this.emitPhase(runId, request.specId, request.projectPath, iteration, 'planning')

        const [remoteTasks, remoteBranches] = await Promise.all([
          Promise.resolve(this.deps.listInFlightTasks(request.projectPath)),
          Promise.resolve(this.deps.listActiveBranches(request.projectPath)),
        ])
        const mergedTasks = [...remoteTasks, ...localDispatchedTasks]
        const mergedBranches = Array.from(new Set([...remoteBranches, ...localDispatchedBranches]))

        const planPrompt = buildFreshPlanPrompt({
          specId: request.specId,
          iteration,
          specContent: request.specContent,
          currentPlan,
          inFlightTasks: mergedTasks,
          activeBranches: mergedBranches,
          history,
          delivery,
        })

        const planOut = await this.deps.runPlanSession({
          runId,
          specId: request.specId,
          projectPath: request.projectPath,
          iteration,
          freshSession: true,
          prompt: planPrompt,
          inFlightTasks: mergedTasks,
          activeBranches: mergedBranches,
          delivery,
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        })

        currentPlan = planOut.planText
        const deduped = dedupeSpecWorkItems({
          candidates: planOut.workItems,
          inFlightTasks: mergedTasks,
          activeBranches: mergedBranches,
          completedKeys,
        })
        const selectedItems = deduped.accepted.slice(0, maxItemsPerIteration)

        // 2. BUILD 阶段（每个工作项在独立会话 + 隔离 Worktree 中执行）
        const builds: SpecLoopBuildRecord[] = []
        if (selectedItems.length > 0 && planOut.done !== true) {
          this.lock.renew(acquired.key, acquired.token, {
            ttlMs: lockTtlMs,
            phase: 'building',
            iteration,
          })
          this.emitPhase(runId, request.specId, request.projectPath, iteration, 'building')

          for (const item of selectedItems) {
            if (request.signal?.aborted) {
              status = 'aborted'
              break
            }
            const buildPrompt = buildFreshBuildPrompt({
              specId: request.specId,
              iteration,
              item,
              currentPlan,
              delivery,
            })
            const buildOut = await this.deps.runBuildSession({
              runId,
              specId: request.specId,
              projectPath: request.projectPath,
              iteration,
              freshSession: true,
              workspaceMode: 'worktree',
              item,
              prompt: buildPrompt,
              delivery,
              ...(request.signal !== undefined ? { signal: request.signal } : {}),
            })

            builds.push({
              itemId: item.id,
              title: item.title,
              chatId: buildOut.chatId,
              ...(buildOut.branch !== undefined ? { branch: buildOut.branch } : {}),
              ...(buildOut.prUrl !== undefined ? { prUrl: buildOut.prUrl } : {}),
              ...(buildOut.isDraftPr !== undefined ? { isDraftPr: buildOut.isDraftPr } : {}),
              status: buildOut.status,
              summary: sanitizeUntrustedText(buildOut.summary, { maxChars: 1_000 }),
            })

            // 双向去重回填：已派发的工作项立即进入本 run 的 in-flight 与 completed 视图
            localDispatchedTasks.push({
              chatId: buildOut.chatId,
              title: item.title,
              specItemId: item.id,
              ...(item.fingerprint !== undefined ? { fingerprint: item.fingerprint } : {}),
              ...(buildOut.branch !== undefined ? { branch: buildOut.branch } : {}),
            })
            if (buildOut.branch !== undefined) {
              localDispatchedBranches.add(buildOut.branch)
            }
            if (buildOut.status === 'ok') {
              completedKeys.add(normalizeWorkKey(item.id))
              if (item.fingerprint !== undefined) {
                completedKeys.add(normalizeWorkKey(item.fingerprint))
              }
            }
          }
        }

        if (status === 'aborted') break

        // 3. CONSOLIDATE 阶段（可选语义整理 + 确定性有界压缩兜底）
        this.lock.renew(acquired.key, acquired.token, {
          ttlMs: lockTtlMs,
          phase: 'consolidating',
          iteration,
        })
        this.emitPhase(runId, request.specId, request.projectPath, iteration, 'consolidating')

        const iterSummary =
          planOut.summary ??
          (builds.length > 0
            ? builds.map(b => `${b.itemId}:${b.status}`).join(', ')
            : deduped.skipped.length > 0
              ? `all ${deduped.skipped.length} candidates deduplicated`
              : 'no remaining work items')

        const nextDigest: SpecIterationDigest = {
          iteration,
          dispatchedIds: builds.map(b => b.itemId),
          skippedIds: deduped.skipped.map(s => s.item.id),
          summary: sanitizeUntrustedText(iterSummary, { maxChars: 600 }),
        }
        const rawHistory = [...history, nextDigest]

        let consolidateChatId: string | undefined
        let planToConsolidate = currentPlan
        if (this.deps.runConsolidateSession !== undefined) {
          const consOut = await this.deps.runConsolidateSession({
            runId,
            specId: request.specId,
            projectPath: request.projectPath,
            iteration,
            freshSession: true,
            planText: currentPlan,
            history: rawHistory,
            maxPlanChars,
            ...(request.signal !== undefined ? { signal: request.signal } : {}),
          })
          consolidateChatId = consOut.chatId
          planToConsolidate = consOut.planText
        }

        const consolidated = consolidateSpecPlan({
          planText: planToConsolidate,
          history: rawHistory,
          maxPlanChars,
          maxHistoryEntries,
        })
        currentPlan = consolidated.planText
        history = consolidated.history

        iterations.push({
          iteration,
          planChatId: planOut.chatId,
          ...(consolidateChatId !== undefined ? { consolidateChatId } : {}),
          acceptedItems: selectedItems,
          skippedItems: deduped.skipped,
          builds,
          planCompressed: consolidated.compressed,
          summary: nextDigest.summary,
        })

        if (planOut.done === true || selectedItems.length === 0) {
          status = 'converged'
          break
        }
      }
    } catch (error) {
      status = request.signal?.aborted ? 'aborted' : 'failed'
      errorMessage = error instanceof Error ? error.message : String(error)
      this.logger.warn(`spec-loop failed (${request.specId}/${runId}): ${errorMessage}`)
    } finally {
      this.lock.release(acquired.key, acquired.token)
      this.emitPhase(runId, request.specId, request.projectPath, iterations.length, 'idle')
    }

    const finishedMs = this.now()
    return {
      runId,
      specId: request.specId,
      projectPath: request.projectPath,
      status,
      delivery,
      iterations,
      finalPlan: currentPlan,
      history,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: Math.max(0, finishedMs - startedMs),
      ...(acquired.evictedExpiredHolder !== undefined
        ? { evictedExpiredLock: acquired.evictedExpiredHolder }
        : {}),
      ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    }
  }
}
