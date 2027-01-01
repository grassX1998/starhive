import {
  areProjectPathsEqual,
  resolveMissionStageAdvanceOn,
  type MissionLedger,
  type MissionStage,
  type MissionStageArtifacts,
  type MissionStageInput,
} from '@starhive/protocol'

import type { ChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import { BrokerRequestError } from '../shared/errors.js'
import { extractDeliveryAlertFromDetail, extractStageArtifactsFromDetail } from './contextBuilder.js'
import { mapMissionStage } from './ledgerTransitions.js'
import type { MissionProjectInspection } from './nonGitHandoff.js'
import { isVerifyAutoFixStageId } from './verifyAutoFix.js'
import { isVerifyMissionStage } from './verifyStageBuilder.js'

/** Pre-Verify 远端基线同步退避间隔：10s -> 20s -> 40s，最多 3 次退避重试（0-Token，不扣子任务预算）。 */
export const VERIFY_BASELINE_BACKOFF_DELAYS_MS = [10_000, 20_000, 40_000] as const

/** `advanceOn='pr_merged'` 阶段首次检测到 `idle` 且无 PR 时的防抖复检延迟（20s）。 */
export const DEFAULT_IDLE_NO_PR_DEBOUNCE_MS = 20_000

/** 远端 SCM 限流或瞬态错误时的复检间隔与最大重试次数。 */
export const DEFAULT_IDLE_NO_PR_TRANSIENT_RETRY_MS = 30_000
export const MAX_IDLE_NO_PR_TRANSIENT_RETRIES = 3

/** 仅在存在活跃阶段任务时运行的 0-Token idle-no-PR 周期看门狗默认间隔与宽限期。 */
export const DEFAULT_IDLE_NO_PR_WATCHDOG_INTERVAL_MS = 60_000
export const DEFAULT_IDLE_NO_PR_WATCHDOG_GRACE_MS = 60_000

const ACTIVE_DELIVERY_PHASES = new Set(['watching', 'fixing_ci', 'resolving_conflict', 'merging'])

export interface GitDeliverySnapshot {
  dirtyFiles: number
  aheadOfBase: number
  isAncestorOfBase: boolean
  unpushedCommits: number
  headSha?: string | null
}

export interface VerifyRemoteBaseAlignmentInput {
  projectPath: string
  baseRef: string
  requiredShas: readonly string[]
}

export interface VerifyRemoteBaseAlignmentResult {
  aligned: boolean
  missingShas?: string[]
  errorShas?: string[]
  transientError?: string
  resolvedHeadSha?: string
  resolvedRef?: string
}

export type PreVerifyGateResult =
  | { ok: true; expectedBaseRef?: string; requiredMergeCommits: string[] }
  | { ok: false; defer: boolean; reason: string; blockingStageId?: string }

export type IdlePrStageDecision =
  | { action: 'none' }
  | { action: 'retry_later'; reason: string }
  | { action: 'skip_noop'; summary: string; artifacts: MissionStageArtifacts }
  | { action: 'pause'; reason: string }

function asRec(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
}

/** 判断任务快照是否存在活跃后台任务/子代理或待处理决策（有效空闲门控）。 */
export function hasActiveBackgroundWorkOrDecision(detail: Record<string, unknown> | null): boolean {
  if (detail === null) return false
  const runningSubagents = typeof detail.runningSubagents === 'number' ? detail.runningSubagents : 0
  const runningBgTasks = typeof detail.runningBgTasks === 'number' ? detail.runningBgTasks : 0
  if (runningSubagents > 0 || runningBgTasks > 0) return true
  if (detail.hasPendingDecision === true) return true
  if (Array.isArray(detail.pendingQuestions) && detail.pendingQuestions.length > 0) return true
  if (Array.isArray(detail.pendingApprovals) && detail.pendingApprovals.length > 0) return true
  return false
}

/** 检查任务详情是否处于活跃 PR 交付托管阶段（watching / fixing_ci / resolving_conflict / merging）。 */
export function hasActiveDeliveryPhase(detail: Record<string, unknown> | null | undefined): boolean {
  const remote = asRec(detail?.remoteStatus)
  const delivery = asRec(detail?.delivery) ?? asRec(remote?.delivery)
  const phase = typeof delivery?.phase === 'string' ? delivery.phase : undefined
  return phase !== undefined && ACTIVE_DELIVERY_PHASES.has(phase)
}

/**
 * 单一真相源：判断阶段当前是否存在未合并的 `open` PR 或在途活跃交付托管。
 * 无论 `stage.advanceOn` 是否被误设为 `completed`，只要返回 `true` 均严禁按 `completed` 提前放行。
 */
export function hasUnmergedOpenPr(
  detail: Record<string, unknown> | null | undefined,
  stage: Pick<MissionStage, 'artifacts'>,
): boolean {
  const extracted = extractStageArtifactsFromDetail(detail, stage.artifacts)
  const prState = extracted.artifacts?.prState
  if (prState === 'merged' || prState === 'closed') return false
  if (prState === 'open') return true
  return hasActiveDeliveryPhase(detail)
}

/**
 * 建单/改图/启动期硬约束：
 * 对 `workspaceTarget === 'project'`、`kind === 'execute'`、`vcsKind === 'git-remote'`
 * 且有效工作区为 `worktree`（PR 交付模式）的阶段，硬拒绝 `advanceOn: 'completed'`。
 */
export async function assertGitRemotePrStagesAdvanceOn(
  stages: ReadonlyArray<
    Pick<
      MissionStageInput,
      'id' | 'title' | 'kind' | 'workspaceTarget' | 'projectPath' | 'advanceOn' | 'workspaceMode'
    >
  >,
  inspectProject: ((projectPath: string) => Promise<MissionProjectInspection | null>) | undefined,
): Promise<void> {
  if (inspectProject === undefined || stages.length === 0) return
  const cache = new Map<string, MissionProjectInspection | null>()
  for (const stage of stages) {
    if (stage.kind === 'verify' || stage.kind === 'time_gate') continue
    if ((stage.workspaceTarget ?? 'project') !== 'project') continue
    if (stage.projectPath === undefined || stage.projectPath.trim().length === 0) continue
    if (resolveMissionStageAdvanceOn(stage) !== 'completed') continue
    if (stage.workspaceMode === 'inplace' || stage.workspaceMode === 'copy') continue
    let info = cache.get(stage.projectPath)
    if (info === undefined) {
      info = await inspectProject(stage.projectPath).catch(() => null)
      cache.set(stage.projectPath, info)
    }
    if (info?.vcsKind === 'git-remote') {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `阶段「${stage.title}」(${stage.id}) 位于 git-remote 仓库且使用 worktree PR 交付模式，禁止配置 advanceOn="completed"（必须使用 advanceOn="pr_merged"）；如确需原地不走 PR，请显式指定 workspaceMode="inplace"`,
      )
    }
  }
}

/**
 * Pre-Verify 合并态硬门禁：
 * 1. 校验所有非 skipped 的 `project` 业务实施阶段均无未合并 `open` PR，且 `advanceOn='pr_merged'` 阶段均已达 `merged`；
 * 2. 收集同项目全部已合并上游阶段的 `mergeCommitSha` 与一致的 `baseRef` 供远端基线一致性核验与 `__verify__` 继承。
 */
export function evaluatePreVerifyGate(
  ledger: MissionLedger,
  verifyStage: MissionStage,
  defaultBaseRef?: string,
): PreVerifyGateResult {
  const executeStages = (ledger.stages ?? []).filter(
    s =>
      s.id !== verifyStage.id &&
      !isVerifyMissionStage(s) &&
      s.kind !== 'time_gate' &&
      (s.workspaceTarget ?? 'project') === 'project',
  )
  for (const s of executeStages) {
    if (s.status === 'skipped') continue
    if (s.status === 'running' || s.status === 'pr_open' || s.status === 'pending') {
      return {
        ok: false,
        defer: true,
        blockingStageId: s.id,
        reason: `前置阶段「${s.title}」(${s.id}) 仍在进行中（状态：${s.status}），延后派发终态验收`,
      }
    }
    if (s.artifacts?.prState === 'open' || (s.advanceOn === 'pr_merged' && s.status !== 'merged')) {
      const prHint = s.artifacts?.prState !== undefined ? `，prState=${s.artifacts.prState}` : ''
      return {
        ok: false,
        defer: false,
        blockingStageId: s.id,
        reason: `前置阶段「${s.title}」(${s.id}) 尚未完成 PR 合并（状态：${s.status}${prHint}），已阻断提前派发终态验收`,
      }
    }
  }

  const commitSet = new Set<string>()
  const baseRefSet = new Set<string>()
  for (const s of executeStages) {
    if (s.status !== 'merged') continue
    if (!areProjectPathsEqual(s.projectPath, verifyStage.projectPath)) continue
    const sha = s.artifacts?.mergeCommitSha?.trim()
    if (sha !== undefined && sha.length > 0) commitSet.add(sha)
    const ref = (s.artifacts?.baseRef ?? s.baseRef)?.trim()
    if (ref !== undefined && ref.length > 0) baseRefSet.add(ref)
  }

  const baseRefs = [...baseRefSet]
  const expectedBaseRef =
    verifyStage.baseRef?.trim() ||
    (baseRefs.length === 1 ? baseRefs[0] : undefined) ||
    defaultBaseRef?.trim() ||
    baseRefs[baseRefs.length - 1]

  return {
    ok: true,
    ...(expectedBaseRef !== undefined && expectedBaseRef.length > 0 ? { expectedBaseRef } : {}),
    requiredMergeCommits: [...commitSet],
  }
}

/** 通过主仓锁内原子 `git fetch` + 三态 `merge-base --is-ancestor` 核验远端基线已包含全部上游合并提交。 */
export async function verifyRemoteBaseAlignmentWithGit(
  git: GitManager | null,
  input: VerifyRemoteBaseAlignmentInput,
): Promise<VerifyRemoteBaseAlignmentResult> {
  if (git === null) return { aligned: true }
  const baseRef = input.baseRef.trim()
  if (baseRef.length === 0) return { aligned: true }
  if (git.verifyRemoteBaseAlignment !== undefined) {
    try {
      return await git.verifyRemoteBaseAlignment({
        root: input.projectPath,
        baseRef,
        requiredShas: input.requiredShas,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { aligned: false, transientError: `远端基线校验异常：${msg.slice(0, 240)}` }
    }
  }
  try {
    await git.fetch({ root: input.projectPath, ref: baseRef })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { aligned: false, transientError: `git fetch ${baseRef} 失败：${msg.slice(0, 240)}` }
  }

  if (input.requiredShas.length === 0) {
    return { aligned: true }
  }

  const candidates = baseRef.startsWith('refs/')
    ? [baseRef, 'FETCH_HEAD']
    : baseRef.startsWith('origin/')
      ? [`refs/remotes/${baseRef}`, 'FETCH_HEAD']
      : [`refs/remotes/origin/${baseRef}`, 'FETCH_HEAD']

  let targetRef: string | undefined
  let resolvedHeadSha: string | undefined
  for (const candidate of candidates) {
    const sha = await git.resolveRefSha?.(input.projectPath, candidate).catch(() => null)
    if (sha !== null && sha !== undefined && sha.length > 0) {
      targetRef = candidate
      resolvedHeadSha = sha
      break
    }
  }
  if (targetRef === undefined) {
    return { aligned: false, transientError: `无法解析远端基线引用 ${baseRef}` }
  }

  if (git.isAncestor === undefined) {
    return { aligned: true, ...(resolvedHeadSha !== undefined ? { resolvedHeadSha } : {}) }
  }

  const missingShas: string[] = []
  const errorShas: string[] = []
  const errorDetails: string[] = []
  for (const sha of input.requiredShas) {
    try {
      const ok = await git.isAncestor(input.projectPath, sha, targetRef)
      if (!ok) missingShas.push(sha)
    } catch (err) {
      errorShas.push(sha)
      const msg = err instanceof Error ? err.message : String(err)
      errorDetails.push(`${sha.slice(0, 8)}: ${msg.slice(0, 160)}`)
    }
  }
  if (errorDetails.length > 0) {
    return {
      aligned: false,
      ...(missingShas.length > 0 ? { missingShas } : {}),
      errorShas,
      transientError: `git merge-base --is-ancestor 校验异常（${targetRef}=${resolvedHeadSha?.slice(0, 8) ?? 'unknown'}）：${errorDetails.join('; ')}`.slice(
        0,
        400,
      ),
      ...(resolvedHeadSha !== undefined ? { resolvedHeadSha } : {}),
      resolvedRef: targetRef,
    }
  }
  return {
    aligned: missingShas.length === 0,
    ...(missingShas.length > 0 ? { missingShas } : {}),
    ...(resolvedHeadSha !== undefined ? { resolvedHeadSha } : {}),
    resolvedRef: targetRef,
  }
}

/** 采集常规 worktree 任务的轻量 Git 交付事实快照（避开 `starhiveBaseSha` 陷阱）。 */
export async function collectGitDeliverySnapshot(
  meta: Pick<ChatMeta, 'worktree'>,
  git: GitManager | null,
): Promise<GitDeliverySnapshot | undefined> {
  if (
    git === null ||
    meta.worktree === undefined ||
    meta.worktree.cleanedAt !== undefined ||
    meta.worktree.detached === true
  ) {
    return undefined
  }
  try {
    const [mc, ahead] = await Promise.all([
      git.mergeCheck({
        root: meta.worktree.path,
        branch: meta.worktree.branch,
        baseRef: meta.worktree.baseBranch,
      }),
      git.aheadOfBase?.(meta.worktree.path, meta.worktree.baseBranch, meta.worktree.branch) ??
        Promise.resolve(null),
    ])
    const isAncestorOfBase = mc.isAncestor || ahead?.isAncestorOfBase === true
    const aheadOfBase =
      ahead !== null
        ? ahead.aheadOfBase
        : isAncestorOfBase
          ? 0
          : Math.max(mc.unpushedCommits, mc.hasCommits === true ? 1 : 0)
    return {
      dirtyFiles: mc.dirtyFiles,
      aheadOfBase,
      isAncestorOfBase,
      unpushedCommits: mc.unpushedCommits,
      headSha: mc.headSha,
    }
  } catch {
    return undefined
  }
}

function parseGitDeliverySnapshot(detail: Record<string, unknown> | null | undefined): GitDeliverySnapshot | undefined {
  const raw = asRec(detail?.gitDeliverySnapshot)
  if (raw === undefined) return undefined
  if (
    typeof raw.dirtyFiles !== 'number' ||
    typeof raw.aheadOfBase !== 'number' ||
    typeof raw.isAncestorOfBase !== 'boolean'
  ) {
    return undefined
  }
  return {
    dirtyFiles: raw.dirtyFiles,
    aheadOfBase: raw.aheadOfBase,
    isAncestorOfBase: raw.isAncestorOfBase,
    unpushedCommits: typeof raw.unpushedCommits === 'number' ? raw.unpushedCommits : 0,
    ...(typeof raw.headSha === 'string' || raw.headSha === null ? { headSha: raw.headSha } : {}),
  }
}

function detectRemoteTransientUnavailable(
  detail: Record<string, unknown> | null | undefined,
  nowMs: number,
): string | undefined {
  const remote = asRec(detail?.remoteStatus)
  if (remote === undefined) return undefined
  if (typeof remote.rateLimitedUntil === 'string') {
    const untilMs = Date.parse(remote.rateLimitedUntil)
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      return `远端 SCM 触发限流（至 ${remote.rateLimitedUntil}）`
    }
  }
  if (typeof remote.error === 'string' && remote.error.trim().length > 0 && remote.pr === undefined) {
    return remote.error.trim().slice(0, 200)
  }
  return undefined
}

/**
 * 单一决策器：判定 `advanceOn === 'pr_merged'` 阶段进入 `idle` 且无 PR 时的确定性去向。
 * - 远端限流/瞬态错 → `retry_later`；
 * - B1（`verify-fix-*` 且 True No-op：`dirtyFiles === 0 && (aheadOfBase === 0 || isAncestorOfBase)`）→ `skip_noop`；
 * - B2（`verify-fix-*` 存在未交付改动或快照缺失）与 B3（普通 `execute` PR 阶段）→ Fail-Closed `pause`。
 */
export function evaluateIdlePrStageWithoutPr(
  stage: MissionStage,
  detail: Record<string, unknown> | null,
  nowMs: number,
): IdlePrStageDecision {
  if (stage.advanceOn !== 'pr_merged' || stage.chatId === undefined || detail === null) {
    return { action: 'none' }
  }
  if (detail.turnState !== 'idle' || hasActiveBackgroundWorkOrDecision(detail)) {
    return { action: 'none' }
  }
  const extracted = extractStageArtifactsFromDetail(detail, stage.artifacts)
  const alert = extractDeliveryAlertFromDetail(detail)
  if (
    extracted.artifacts?.prState !== undefined ||
    extracted.artifacts?.prNumber !== undefined ||
    hasActiveDeliveryPhase(detail) ||
    alert.paused ||
    alert.downgradedToDraft
  ) {
    return { action: 'none' }
  }

  const transientReason = detectRemoteTransientUnavailable(detail, nowMs)
  if (transientReason !== undefined) {
    return { action: 'retry_later', reason: transientReason }
  }

  const snap = parseGitDeliverySnapshot(detail)
  const isTrueNoOp =
    snap !== undefined &&
    snap.dirtyFiles === 0 &&
    (snap.aheadOfBase === 0 || snap.isAncestorOfBase === true)

  if (isVerifyAutoFixStageId(stage.id)) {
    if (isTrueNoOp) {
      const summary =
        '对齐最新远端基线后工作区零差异、未创建 PR（no-op），自动跳过本修复阶段并推进重跑终态验收'
      return {
        action: 'skip_noop',
        summary,
        artifacts: { ...(extracted.artifacts ?? {}), noOp: true, summary },
      }
    }
    const reason =
      snap !== undefined
        ? `自动修复阶段「${stage.title}」(${stage.id}) 已空闲但未创建 PR（存在未交付改动：dirtyFiles=${snap.dirtyFiles}，aheadOfBase=${snap.aheadOfBase}），Mission 已自动暂停`
        : `自动修复阶段「${stage.title}」(${stage.id}) 已空闲且未检测到 PR（无法确认零差异快照），Mission 已自动暂停`
    return { action: 'pause', reason }
  }

  const reason = isTrueNoOp
    ? `阶段「${stage.title}」(${stage.id}) 已空闲且工作区零改动、未创建 PR（advanceOn=pr_merged），Mission 已自动暂停等待处理`
    : snap !== undefined
      ? `阶段「${stage.title}」(${stage.id}) 已空闲但未创建 PR（存在 ${snap.dirtyFiles} 个未提交改动、${snap.aheadOfBase} 个领先基线提交未交付），Mission 已自动暂停`
      : `阶段「${stage.title}」(${stage.id}) 已空闲但未检测到关联 PR（advanceOn=pr_merged），Mission 已自动暂停`
  return { action: 'pause', reason }
}

/** 原子将 B1 no-op `verify-fix-*` 阶段收口为 `skipped`（保留 `artifacts.noOp: true`、不写入 errorReason）。 */
export function applyStageNoOpSkipped(
  prev: MissionLedger,
  stageId: string,
  summary: string,
  artifacts: MissionStageArtifacts,
  nowIso: string,
  stillWaiting: (ledger: MissionLedger) => boolean,
): MissionLedger {
  const mapped = mapMissionStage(
    prev,
    stageId,
    s => {
      const next: MissionStage = {
        ...s,
        status: 'skipped' as const,
        artifacts,
        summary: summary.slice(0, 2000),
        completedAt: nowIso,
        updatedAt: nowIso,
      }
      delete next.errorReason
      delete next.waitingUntil
      delete next.waitingHolderChatId
      delete next.waitingAttempt
      return next
    },
    nowIso,
  )
  if (mapped.phase === 'waiting_trigger' && !stillWaiting(mapped)) {
    const resumed: MissionLedger = { ...mapped, phase: 'running', updatedAt: nowIso }
    delete resumed.waitingReason
    return resumed
  }
  return mapped
}

/** Pre-Verify 远端基线同步退避：保持阶段 `pending`、不扣预算、不增 `failureCount`，持久化 `waitingAttempt` 并挂起 `waiting_trigger`。 */
export function applyVerifyBaselineWaiting(
  prev: MissionLedger,
  stageId: string,
  retryAtIso: string,
  waitingReason: string,
  nowIso: string,
  attempt?: number,
): MissionLedger {
  const safeAttempt =
    attempt !== undefined ? Math.min(10, Math.max(0, Math.floor(attempt))) : undefined
  const next = mapMissionStage(
    prev,
    stageId,
    s => ({
      ...s,
      status: 'pending' as const,
      waitingUntil: retryAtIso,
      ...(safeAttempt !== undefined ? { waitingAttempt: safeAttempt } : {}),
      updatedAt: nowIso,
    }),
    nowIso,
  )
  return {
    ...next,
    phase: 'waiting_trigger',
    waitingReason: waitingReason.slice(0, 300),
    updatedAt: nowIso,
  }
}
