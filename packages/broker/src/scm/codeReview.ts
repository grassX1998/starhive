import { randomUUID } from 'node:crypto'

import type {
  ChatEngine,
  ChatMode,
  CodeReviewDiffStats,
  CodeReviewReport,
  TaskReviewGetResponse,
  TaskReviewRunBody,
  TaskReviewRunResponse,
} from '@starhive/protocol'

import { createEngineAdapter } from '../chat/adapters/index.js'
import type {
  AgentRuntimeProvider,
  EngineAdapterFactory,
  EngineRuntime,
} from '../chat/contracts.js'
import { readChatMeta } from '../chat/log.js'
import { computeUnifiedTaskDiff } from '../chat/workspace/driver.js'
import type { GitManager } from '../git/runner.js'
import { silentLogger, type Logger } from '../log.js'
import { KeyedLock } from '../shared/keyedLock.js'
import { buildCodeReviewPrompt, parseCodeReviewModelOutput } from './codeReviewPrompt.js'
import { appendTaskCodeReview, readTaskCodeReviews } from './codeReviewStore.js'
import { ScmError } from './errors.js'
import { readTaskRemoteStatus } from './remoteStatusStore.js'

const DEFAULT_REVIEW_TIMEOUT_MS = 180_000
const DEFAULT_DIFF_MAX_CHARS = 120_000
const MAX_RAW_EXCERPT_CHARS = 4_000

/**
 * 跨引擎异构优先级表：优先选择与作者不同模型家族/执行器的引擎，最大化对抗评审互补性；
 * 若所有异构引擎均不可用，最后才优雅降级回作者自身引擎并显式标注。
 */
export const HETEROGENEOUS_ENGINE_PREFERENCE: Record<ChatEngine, readonly ChatEngine[]> = {
  claude: ['codex', 'agy', 'opencode', 'dsh', 'omo'],
  codex: ['claude', 'agy', 'opencode', 'dsh', 'omo'],
  agy: ['claude', 'codex', 'opencode', 'dsh', 'omo'],
  opencode: ['claude', 'codex', 'agy', 'dsh', 'omo'],
  dsh: ['claude', 'codex', 'agy', 'opencode', 'omo'],
  omo: ['codex', 'agy', 'opencode', 'dsh', 'claude'],
}

export interface SelectedReviewerEngine {
  engine: ChatEngine
  runtime: EngineRuntime
  heterogeneous: boolean
  degraded: boolean
  degradedReason?: string
}

export interface ReviewExecutionInput {
  chatId: string
  engine: ChatEngine
  runtime: EngineRuntime
  cwd: string
  prompt: string
  timeoutMs: number
}

export interface ReviewExecutionResult {
  rawText: string
  model?: string
}

export type CodeReviewExecutor = (input: ReviewExecutionInput) => Promise<ReviewExecutionResult>

export interface CodeReviewServiceDeps {
  brokerRoot: string
  getGit: () => GitManager | undefined
  runtimeProvider: AgentRuntimeProvider
  adapterFactory?: EngineAdapterFactory
  executor?: CodeReviewExecutor
  timeoutMs?: number
  now?: () => Date
  logger?: Logger
}

export interface CodeReviewService {
  runReview(input: TaskReviewRunBody): Promise<TaskReviewRunResponse>
  getReviews(chatId: string): Promise<TaskReviewGetResponse>
}

function isUnavailable(
  resolved: EngineRuntime | { unavailable: { reason: string; message: string } },
): resolved is { unavailable: { reason: string; message: string } } {
  return 'unavailable' in resolved
}

/** 为各引擎选择最严格的只读 ChatMode。 */
export function readOnlyModeForEngine(engine: ChatEngine): ChatMode {
  return engine === 'codex' || engine === 'omo' ? 'read-only' : 'plan'
}

/**
 * 异构对抗评审引擎选择算法：
 * 1. 若调用方显式指定 `preferredEngine`，严格校验该引擎可用性；若与作者同引擎则显式标记 `degraded: true`。
 * 2. 默认按 `HETEROGENEOUS_ENGINE_PREFERENCE[authorEngine]` 探测首个可用异构引擎。
 * 3. 若所有异构引擎均不可用，尝试优雅降级回 `authorEngine` 并显式标注 `heterogeneous: false, degraded: true`。
 */
export async function selectReviewerEngine(
  authorEngine: ChatEngine,
  runtimeProvider: AgentRuntimeProvider,
  preferredEngine?: ChatEngine,
): Promise<SelectedReviewerEngine> {
  if (preferredEngine !== undefined) {
    const resolved = await runtimeProvider.resolve(preferredEngine)
    if (isUnavailable(resolved)) {
      throw new ScmError(
        'SERVICE_UNAVAILABLE',
        `指定的评审引擎 ${preferredEngine} 不可用：${resolved.unavailable.message}`,
      )
    }
    const heterogeneous = preferredEngine !== authorEngine
    return {
      engine: preferredEngine,
      runtime: resolved,
      heterogeneous,
      degraded: !heterogeneous,
      ...(!heterogeneous
        ? { degradedReason: `显式指定了与作者相同的评审引擎（${preferredEngine}）` }
        : {}),
    }
  }

  const unavailableReasons: string[] = []
  for (const candidate of HETEROGENEOUS_ENGINE_PREFERENCE[authorEngine]) {
    const resolved = await runtimeProvider.resolve(candidate)
    if (!isUnavailable(resolved)) {
      return {
        engine: candidate,
        runtime: resolved,
        heterogeneous: true,
        degraded: false,
      }
    }
    unavailableReasons.push(`${candidate}(${resolved.unavailable.reason})`)
  }

  const fallback = await runtimeProvider.resolve(authorEngine)
  if (!isUnavailable(fallback)) {
    return {
      engine: authorEngine,
      runtime: fallback,
      heterogeneous: false,
      degraded: true,
      degradedReason: `未检测到可用的异构评审引擎（${unavailableReasons.join(', ')}），已优雅降级为作者同源引擎 ${authorEngine}`,
    }
  }

  throw new ScmError(
    'SERVICE_UNAVAILABLE',
    `当前无可用评审引擎：异构候选不可用（${unavailableReasons.join(', ')}），作者引擎 ${authorEngine} 也不可用（${fallback.unavailable.message}）`,
  )
}

/** 通过统一 EngineAdapter 启动一次性严格只读单轮评审会话，自动拒绝所有写审批与交互提问。 */
export async function executeAdapterCodeReview(
  input: ReviewExecutionInput,
  adapterFactory: EngineAdapterFactory = createEngineAdapter,
  logger: Logger = silentLogger,
): Promise<ReviewExecutionResult> {
  const adapter = adapterFactory(input.engine)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeoutMs)
  const reviewChatId = `review-${input.chatId}-${randomUUID().slice(0, 8)}`
  const mode = readOnlyModeForEngine(input.engine)

  let collectedDelta = ''
  let lastAssistantMessage = ''
  let reportedModel: string | undefined = input.runtime.model
  let errorMessage: string | null = null

  try {
    await adapter.start({
      chatId: reviewChatId,
      cwd: input.cwd,
      mode,
      runtime: input.runtime,
      signal: controller.signal,
    })

    const consumePromise = (async () => {
      for await (const event of adapter.events()) {
        if (event.type === 'text_delta') {
          collectedDelta += event.text
          continue
        }
        if (event.type === 'assistant_message') {
          lastAssistantMessage = event.text
          continue
        }
        if (event.type === 'model_changed') {
          reportedModel = event.model
          continue
        }
        if (event.type === 'approval') {
          await adapter
            .answer(event.nativeRef, 'reject', {
              message: 'Adversarial code review is strictly read-only; write/exec approvals are denied.',
            })
            .catch(err => {
              logger.debug(`codeReview reject approval failed: ${String(err)}`)
            })
          continue
        }
        if (event.type === 'question') {
          if (adapter.answerQuestion !== undefined) {
            await adapter
              .answerQuestion(event.nativeRef, { status: 'cancelled' })
              .catch(() => undefined)
          }
          continue
        }
        if (event.type === 'error') {
          errorMessage = event.message
          continue
        }
        if (event.type === 'turn_finished') {
          if (event.state === 'failed' && errorMessage === null) {
            errorMessage = `评审轮次异常结束（${event.reason ?? 'failed'}）`
          }
          break
        }
        if (event.type === 'exited') {
          break
        }
      }
    })()

    await adapter.send({
      clientMessageId: `review-${randomUUID().slice(0, 12)}`,
      text: input.prompt,
    })

    await consumePromise

    const rawText = (lastAssistantMessage.trim().length > 0 ? lastAssistantMessage : collectedDelta).trim()
    if (rawText.length === 0) {
      if (controller.signal.aborted) {
        throw new ScmError('TIMEOUT', `跨引擎评审超时（>${Math.round(input.timeoutMs / 1000)}s）`)
      }
      throw new ScmError('INTERNAL', errorMessage ?? '评审引擎未返回任何输出')
    }

    return {
      rawText,
      ...(reportedModel !== undefined && reportedModel.trim().length > 0
        ? { model: reportedModel.trim() }
        : {}),
    }
  } finally {
    clearTimeout(timer)
    await adapter.close().catch(() => undefined)
  }
}

function summarizeDiffStatsFromPatch(patch: string, truncated: boolean): CodeReviewDiffStats {
  let filesChanged = 0
  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      filesChanged += 1
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      additions += 1
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1
    }
  }
  return { filesChanged, additions, deletions, truncated }
}

/** 创建跨引擎异构对抗评审服务（按 chatId 串行加锁，结果持久化于 `<chatDir>/reviews.json`）。 */
export function createCodeReviewService(deps: CodeReviewServiceDeps): CodeReviewService {
  const logger = deps.logger ?? silentLogger
  const timeoutMs = Math.max(5_000, Math.trunc(deps.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS))
  const now = deps.now ?? (() => new Date())
  const executor: CodeReviewExecutor =
    deps.executor ??
    (input => executeAdapterCodeReview(input, deps.adapterFactory ?? createEngineAdapter, logger))
  const locks = new KeyedLock()

  async function runReview(input: TaskReviewRunBody): Promise<TaskReviewRunResponse> {
    return locks.run(input.chatId, async () => {
      const startedAt = now().getTime()
      const meta = await readChatMeta(deps.brokerRoot, input.chatId)
      if (meta === null) {
        throw new ScmError('NOT_FOUND', `对话不存在：${input.chatId}`)
      }
      const git = deps.getGit()
      const wsMode = meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
      const vcsKind = meta.workspace?.vcsKind ?? (meta.worktree !== undefined ? 'git-remote' : 'non-git')
      const requiresGit = wsMode === 'worktree' || vcsKind === 'git-remote' || vcsKind === 'git-local'
      if (requiresGit && git === undefined) {
        throw new ScmError('SERVICE_UNAVAILABLE', 'Git 服务未就绪')
      }

      const workRoot = meta.worktree?.path ?? meta.workspace?.rootPath ?? meta.cwd
      const baseRef = input.baseRef?.trim() || meta.worktree?.baseBranch
      const branch = meta.worktree?.branch

      const [unifiedDiff, remoteStatus] = await Promise.all([
        computeUnifiedTaskDiff({
          brokerRoot: deps.brokerRoot,
          meta,
          git,
          ...(baseRef !== undefined ? { baseRef } : {}),
          maxChars: DEFAULT_DIFF_MAX_CHARS,
        }),
        readTaskRemoteStatus(deps.brokerRoot, input.chatId),
      ])

      const diffPatch = unifiedDiff.patch.trim()
      if (diffPatch.length === 0) {
        throw new ScmError('BAD_REQUEST', '当前工作区相对基线无代码改动，无需执行评审')
      }

      const diffTruncated = unifiedDiff.truncated === true
      const patchStats = summarizeDiffStatsFromPatch(diffPatch, diffTruncated)
      const diffStats: CodeReviewDiffStats = {
        filesChanged: Math.max(unifiedDiff.files.length, patchStats.filesChanged),
        additions: Math.max(unifiedDiff.totalAdded, patchStats.additions),
        deletions: Math.max(unifiedDiff.totalRemoved, patchStats.deletions),
        truncated: diffTruncated,
      }

      const selected = await selectReviewerEngine(
        meta.engine,
        deps.runtimeProvider,
        input.reviewerEngine,
      )

      const prompt = buildCodeReviewPrompt({
        ...(branch !== undefined ? { branch } : {}),
        ...(baseRef !== undefined ? { baseBranch: baseRef } : {}),
        ...(remoteStatus?.headSha !== undefined ? { headSha: remoteStatus.headSha } : {}),
        ...(remoteStatus?.pr?.title !== undefined ? { prTitle: remoteStatus.pr.title } : {}),
        ...(unifiedDiff.aheadCommits !== undefined && unifiedDiff.aheadCommits.length > 0
          ? { commitSubjects: unifiedDiff.aheadCommits }
          : {}),
        ...(unifiedDiff.files.length > 0
          ? { changedFiles: unifiedDiff.files.map(f => `${f.status}: ${f.path}`) }
          : {}),
        diffPatch,
        diffTruncated,
        ...(input.focus !== undefined ? { focus: input.focus } : {}),
      })

      const execution = await executor({
        chatId: input.chatId,
        engine: selected.engine,
        runtime: selected.runtime,
        cwd: workRoot,
        prompt,
        timeoutMs,
      })

      const parsed = parseCodeReviewModelOutput(execution.rawText)
      const finishedAt = now()
      const durationMs = Math.max(0, finishedAt.getTime() - startedAt)

      const report: CodeReviewReport = {
        reviewId: `rev_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        chatId: input.chatId,
        createdAt: finishedAt.toISOString(),
        verdict: parsed.verdict,
        summary: parsed.summary,
        findings: parsed.findings,
        authorEngine: meta.engine,
        reviewerEngine: selected.engine,
        ...(execution.model !== undefined ? { reviewerModel: execution.model } : {}),
        heterogeneous: selected.heterogeneous,
        degraded: selected.degraded,
        ...(selected.degradedReason !== undefined ? { degradedReason: selected.degradedReason } : {}),
        ...(baseRef !== undefined ? { baseBranch: baseRef } : {}),
        ...(remoteStatus?.headSha !== undefined ? { headSha: remoteStatus.headSha } : {}),
        diffStats,
        durationMs,
        rawOutputExcerpt: execution.rawText.slice(0, MAX_RAW_EXCERPT_CHARS),
      }

      await appendTaskCodeReview(deps.brokerRoot, input.chatId, report)
      return { report }
    })
  }

  async function getReviews(chatId: string): Promise<TaskReviewGetResponse> {
    const meta = await readChatMeta(deps.brokerRoot, chatId)
    if (meta === null) {
      throw new ScmError('NOT_FOUND', `对话不存在：${chatId}`)
    }
    return readTaskCodeReviews(deps.brokerRoot, chatId)
  }

  return {
    runReview,
    getReviews,
  }
}
