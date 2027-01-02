import {
  areProjectPathsEqual,
  buildMissionProgress,
  type ChatApprovalDecision,
  type ChatAttachment,
  type FlowStagingDraft,
  type SourceTrust,
  type HostAgentPendingDecision,
  type HostAgentScope,
  type MissionProgress,
  type ProjectVcsKind,
  type TaskBlueprintRef,
  type TaskDeliveryOverride,
  type TaskFindingMeta,
  type TaskIntent,
  type TaskLocalMergeStrategy,
  type TaskOrchestratorRef,
  type TaskRecyclePolicy,
  type TaskTriggerOrigin,
} from '@starhive/protocol'

import { patchChatMeta, readChatMeta, readMissionLedger, withChatMetaLock, type ChatMeta, type TaskNotifyPolicy } from '../chat/log.js'
import { isTaintedTaskSource } from '../chat/managerParts/taskGovernance.js'
import { computeCopyWorkspaceDiff } from '../chat/storage/copyWorkspace.js'
import type { ReconstructedChat } from '../chat/storage/state-reducer.js'
import { computeUnifiedTaskDiff } from '../chat/workspace/driver.js'
import type { GitManager } from '../git/runner.js'
import type { ScmManager } from '../scm/manager.js'
import { isOwnedBotUiTask } from './botUiWorkspaceAuth.js'
import { isCompletedMissionOwnerPlan } from '../mission/ownerPlanBinding.js'
import { normalizeProjectPath, safeSliceChars } from './storeHelpers.js'
import type { DelegatedTurnContext } from './types.js'

export function taskProjectOf(meta: ChatMeta): string {
  return normalizeProjectPath(meta.projectPath ?? meta.cwd)
}

export function matchesScope(
  meta: ChatMeta,
  scope: HostAgentScope,
  managedProjects: readonly string[] = [],
): boolean {
  const proj = taskProjectOf(meta)
  if (scope.kind === 'project') {
    return areProjectPathsEqual(proj, normalizeProjectPath(scope.projectPath))
  }
  if (managedProjects.length === 0) return true
  return managedProjects.some(p => areProjectPathsEqual(normalizeProjectPath(p), proj))
}

export function normalizeApprovalDecision(raw?: string): ChatApprovalDecision {
  if (raw === 'once' || raw === 'session' || raw === 'reject') return raw
  throw new Error(
    `非法或缺失审批决策值 "${String(raw ?? '')}"，必须显式指定 once / session / reject`,
  )
}

export async function detectBaseRef(
  git: GitManager | undefined,
  projectPath: string,
): Promise<string> {
  if (git === undefined) return 'main'
  try {
    const info = await git.branches({ root: projectPath })
    if (info.current && info.current.trim().length > 0) return info.current.trim()
    const preferred = info.branches.find(b => b.name === 'main' || b.name === 'master')
    if (preferred !== undefined) return preferred.name
  } catch {
    // 非 git 或查询失败回退 HEAD
  }
  return 'HEAD'
}

export interface HostCreateTaskInput {
  projectPath: string
  title: string
  prompt: string
  engine?: import('@starhive/protocol').EngineName
  model?: string
  branch?: string
  baseRef?: string
  workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy' | 'none'
  allowSharedInplace?: boolean
  readonly?: boolean
  cronScout?: boolean
  cronActionMode?: 'plan' | 'report_only' | 'task'
  autoMergeLocal?: boolean
  autoMergeLocalStrategy?: TaskLocalMergeStrategy
  deliveryOverride?: TaskDeliveryOverride
  triggerOrigin?: TaskTriggerOrigin
  delegation?: DelegatedTurnContext
  taskIntent?: TaskIntent
  recyclePolicy?: TaskRecyclePolicy
  notifyOn?: TaskNotifyPolicy
  findingMeta?: TaskFindingMeta
  blueprintRef?: TaskBlueprintRef
  sourceTrust?: SourceTrust
  taintSources?: string[]
  stagingDrafts?: FlowStagingDraft[]
  attachments?: readonly ChatAttachment[]
  autoEventChainDepth?: number
  orchestrator?: TaskOrchestratorRef
}

/**
 * 合并任务直接参数与跨 Bot 委托上下文中的 `sourceTrust` / `taintSources`：
 * 任一来源为 `'untrusted'` 或合并去重后的 `taintSources` 非空时，强制降级为 `sourceTrust: 'untrusted'`。
 */
export function mergeTaskSourceTrust(input: {
  sourceTrust?: SourceTrust
  taintSources?: readonly string[]
  delegation?: DelegatedTurnContext
}): { sourceTrust?: SourceTrust; taintSources?: string[] } {
  const mergedTaints: string[] = []
  const seen = new Set<string>()
  for (const list of [input.taintSources, input.delegation?.taintSources]) {
    if (list === undefined) continue
    for (const raw of list) {
      const trimmed = raw.trim()
      if (trimmed.length === 0 || seen.has(trimmed)) continue
      seen.add(trimmed)
      mergedTaints.push(trimmed)
    }
  }
  const hasUntrusted =
    input.sourceTrust === 'untrusted' ||
    input.delegation?.sourceTrust === 'untrusted' ||
    mergedTaints.length > 0
  const sourceTrust: SourceTrust | undefined = hasUntrusted
    ? 'untrusted'
    : (input.sourceTrust ?? input.delegation?.sourceTrust)
  return {
    ...(sourceTrust !== undefined ? { sourceTrust } : {}),
    ...(mergedTaints.length > 0 ? { taintSources: mergedTaints } : {}),
  }
}

/**
 * 解析 Host Agent 派发 Task 的默认语义与工作区策略：
 * - `device-workspace`：默认 `taskIntent: 'ops'` + `workspaceMode: 'inplace'` + `allowSharedInplace: true`，不再建 Worktree/分支；
 * - `explore` / `plan` 且未显式指定 `workspaceMode`（或显式为 `'auto'`）：在 Git 仓库下保持透传 `workspaceMode: 'auto'` + `readonly: true`，
 *   交由底层 `tasks.ts` + `shouldUseReadonlyDetachedWorktree()` 根据主目录健康度与无人值守巡检标志决定走 `inplace` 或只读 detached worktree；
 * - 显式指定 `workspaceMode: 'inplace'` 或 `'worktree'` 时按调用方语义保留（非 `execute` 的 `deliveryMode` 仍强制 `'none'`）。
 */
export function resolveHostCreateTaskOptions(args: {
  input: HostCreateTaskInput
  normalizedProj: string
  deviceWorkspacePath: string
  isGitReady: boolean
}): {
  taskIntent: TaskIntent
  workspaceMode: 'auto' | 'worktree' | 'inplace' | 'copy' | 'none'
  allowSharedInplace: boolean
  readonly: boolean
} {
  const isDeviceWorkspace = args.normalizedProj === args.deviceWorkspacePath
  const taskIntent: TaskIntent = args.input.taskIntent ?? (isDeviceWorkspace ? 'ops' : 'execute')
  const explicitMode = args.input.workspaceMode
  let workspaceMode: 'auto' | 'worktree' | 'inplace' | 'copy' | 'none' = explicitMode ?? 'auto'
  let readonly = args.input.readonly === true || taskIntent === 'explore'
  let allowSharedInplace = args.input.allowSharedInplace === true

  if (isDeviceWorkspace) {
    if (explicitMode === undefined || explicitMode === 'auto') workspaceMode = 'inplace'
    if (args.input.allowSharedInplace === undefined) allowSharedInplace = true
  } else if (
    (taskIntent === 'explore' || taskIntent === 'plan') &&
    (explicitMode === undefined || explicitMode === 'auto') &&
    args.isGitReady
  ) {
    workspaceMode = 'auto'
    readonly = true
  }

  return { taskIntent, workspaceMode, allowSharedInplace, readonly }
}

/** 持久化任务汇报策略 `notifyOn` 到 `meta.json`。 */
export async function persistTaskNotifyPolicy(
  brokerRoot: string,
  chatId: string,
  notifyOn: TaskNotifyPolicy | undefined,
): Promise<void> {
  if (notifyOn === undefined) return
  await patchChatMeta(brokerRoot, chatId, { notifyOn }).catch(() => undefined)
}

export interface HostMergeTaskLocalInput {
  chatId: string
  scope: HostAgentScope
  strategy?: TaskLocalMergeStrategy
  autoArchive?: boolean
  origin?: 'user' | 'event'
  taintSources?: readonly string[]
}

export type LocalMergeGateResult =
  | { allowed: true; strategy?: TaskLocalMergeStrategy }
  | { allowed: false; reason: string }

/**
 * 后台事件 Turn 受控自动本地合并门禁：
 * - user Turn 直接放行（沿用底层 git.mergeLocal 的工作区干净与冲突保护）；
 * - event Turn 必须同时满足：Owner 归属校验、Worktree Task、纯本地 Git (`vcsKind === 'git-local'`)、
 *   任务显式开启 `autoMergeLocal === true`，且严格按配置的 `autoMergeLocalStrategy`（默认 `ff-only`）执行。
 */
export function formatDecisionAnswers(
  raw: Record<string, string | string[]> | undefined,
): Record<string, string[]> {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('回答问题时 answers 必须为非空对象')
  }
  const entries = Object.entries(raw)
  if (entries.length === 0) {
    throw new Error('回答问题时 answers 不能为空对象')
  }
  const formatted: Record<string, string[]> = {}
  for (const [key, value] of entries) {
    if (typeof value === 'string') {
      formatted[key] = [value]
    } else if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every(item => typeof item === 'string')
    ) {
      formatted[key] = value
    } else {
      throw new Error(`问题答案 "${key}" 必须为字符串或非空字符串数组`)
    }
  }
  return formatted
}

export interface LiveProjectVcsStatus {
  vcsKind: ProjectVcsKind
  remoteProvider?: 'github' | 'gitlab'
  remoteRepo?: string
  scmBound: boolean
  defaultBranch?: string
}

/** 实时探测托管项目的 VCS 形态、主远端仓库与 SCM 账号绑定状态（无过期缓存）。 */
export async function inspectProjectVcsStatus(
  projectPath: string,
  git: GitManager | undefined,
  scm: ScmManager | null | undefined,
): Promise<LiveProjectVcsStatus | null> {
  if (git?.inspectDirectory === undefined) return null
  const inspected = await git.inspectDirectory(projectPath).catch(() => null)
  if (inspected === null) return null
  const primaryRemote =
    inspected.remotes.find(item => item.name === 'origin') ?? inspected.remotes[0]
  const scmBound =
    inspected.hasRemotes && scm !== null && scm !== undefined
      ? await scm
          .isProjectScmBound(projectPath, {
            detected: {
              remotes: inspected.remotes,
              ...(inspected.defaultBranch !== undefined ? { defaultBranch: inspected.defaultBranch } : {}),
            },
            mainRepoRoot: inspected.repoRoot ?? null,
          })
          .catch(() => false)
      : false
  return {
    vcsKind: inspected.vcsKind,
    ...(primaryRemote?.provider !== undefined ? { remoteProvider: primaryRemote.provider } : {}),
    ...(primaryRemote?.ownerRepo !== undefined ? { remoteRepo: primaryRemote.ownerRepo } : {}),
    scmBound,
    ...(inspected.defaultBranch !== undefined ? { defaultBranch: inspected.defaultBranch } : {}),
  }
}

export async function inspectProjectsVcsMap(
  projectPaths: readonly string[],
  git: GitManager | undefined,
  scm: ScmManager | null | undefined,
  opts?: { concurrency?: number },
): Promise<Map<string, LiveProjectVcsStatus>> {
  const result = new Map<string, LiveProjectVcsStatus>()
  if (git?.inspectDirectory === undefined || projectPaths.length === 0) return result
  const uniquePaths = [...new Set(projectPaths)]
  const concurrency = Math.max(1, opts?.concurrency ?? 4)
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, uniquePaths.length) }, async () => {
    while (cursor < uniquePaths.length) {
      const proj = uniquePaths[cursor++]!
      const status = await inspectProjectVcsStatus(proj, git, scm)
      if (status !== null) result.set(proj, status)
    }
  })
  await Promise.all(workers)
  return result
}

export type ProjectDeliveryMode = 'pr' | 'pr-unbound' | 'local-merge' | 'none'

export function deriveProjectDeliveryMode(
  vcsKind: ProjectVcsKind | undefined,
  scmBound: boolean | undefined,
  workspaceMode?: string,
  taskIntent?: TaskIntent,
): ProjectDeliveryMode {
  if (taskIntent !== undefined && taskIntent !== 'execute') return 'none'
  if (workspaceMode !== undefined && workspaceMode !== 'worktree') return 'none'
  if (vcsKind === 'git-remote') return scmBound === true ? 'pr' : 'pr-unbound'
  if (vcsKind === 'git-local') return 'local-merge'
  return 'none'
}

export function collectTaskPendingDecisions(
  meta: ChatMeta,
  proj: string,
  state: ReconstructedChat | null,
): {
  taskDecisions: HostAgentPendingDecision[]
  blockedKind?: 'question' | 'approval' | 'promotion'
  blockedSummary?: string
} {
  let blockedKind: 'question' | 'approval' | 'promotion' | undefined
  let blockedSummary: string | undefined
  const taskDecisions: HostAgentPendingDecision[] = []
  if (state === null) return { taskDecisions }
  for (const [reqId, q] of state.questions) {
    const firstQ = q.questions[0]
    const summary = firstQ?.question ?? '等待回答提问'
    const options = firstQ?.options.map(o => o.label)
    const questionOptions = firstQ?.options.map(o => ({ label: o.label, value: o.value }))
    if (blockedKind === undefined) {
      blockedKind = 'question'
      blockedSummary = summary.slice(0, 500)
    }
    taskDecisions.push({
      chatId: meta.chatId,
      taskTitle: safeSliceChars(meta.title ?? meta.chatId, 200),
      projectPath: proj,
      ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
      kind: 'question',
      requestId: reqId,
      summary: summary.slice(0, 2000),
      ...(options !== undefined && options.length > 0 ? { options: options.slice(0, 16) } : {}),
      ...(firstQ?.key !== undefined ? { questionKey: firstQ.key } : {}),
      ...(questionOptions !== undefined && questionOptions.length > 0
        ? { questionOptions: questionOptions.slice(0, 16) }
        : {}),
      ...(firstQ?.allowOther !== undefined ? { allowOther: firstQ.allowOther } : {}),
      ...(q.questions.length > 1 ? { multiQuestion: true } : {}),
      ...(q.questions.length > 0 ? { questions: q.questions.slice(0, 4) } : {}),
      ...(meta.orchestrator?.parentTaskId !== undefined
        ? { parentTaskId: meta.orchestrator.parentTaskId }
        : {}),
      ...(meta.orchestrator?.parentTaskTitle !== undefined
        ? { parentTaskTitle: meta.orchestrator.parentTaskTitle }
        : {}),
      createdAt: meta.updatedAt,
    })
  }
  for (const [reqId, ap] of state.pending) {
    const summary = `${ap.tool}: ${ap.summary ?? '等待审批'}`
    if (blockedKind === undefined) {
      blockedKind = 'approval'
      blockedSummary = summary.slice(0, 500)
    }
    taskDecisions.push({
      chatId: meta.chatId,
      taskTitle: safeSliceChars(meta.title ?? meta.chatId, 200),
      projectPath: proj,
      ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
      kind: 'approval',
      requestId: reqId,
      summary: summary.slice(0, 2000),
      options: [...ap.choices],
      approvalKind: ap.kind,
      tool: ap.tool,
      ...(ap.command !== undefined ? { command: ap.command.slice(0, 4000) } : {}),
      ...(ap.target !== undefined ? { target: ap.target } : {}),
      choices: [...ap.choices],
      ...(meta.orchestrator?.parentTaskId !== undefined
        ? { parentTaskId: meta.orchestrator.parentTaskId }
        : {}),
      ...(meta.orchestrator?.parentTaskTitle !== undefined
        ? { parentTaskTitle: meta.orchestrator.parentTaskTitle }
        : {}),
      createdAt: meta.updatedAt,
    })
  }
  for (const [reqId, prom] of state.promotions ?? []) {
    const modeLabel =
      prom.targetMode === 'worktree'
        ? '隔离 Worktree'
        : prom.targetMode === 'copy'
          ? '副本工作区'
          : '原地可写'
    const summary = `申请晋升至${modeLabel}：${prom.reason}`
    if (blockedKind === undefined) {
      blockedKind = 'promotion'
      blockedSummary = summary.slice(0, 500)
    }
    taskDecisions.push({
      chatId: meta.chatId,
      taskTitle: safeSliceChars(meta.title ?? meta.chatId, 200),
      projectPath: proj,
      ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
      kind: 'promotion',
      requestId: reqId,
      summary: summary.slice(0, 2000),
      promotionTargetMode: prom.targetMode,
      ...(prom.baseRef !== undefined ? { promotionBaseRef: prom.baseRef } : {}),
      ...(prom.branch !== undefined ? { promotionBranch: prom.branch } : {}),
      ...(prom.suggestedMessage !== undefined
        ? { promotionSuggestedMessage: prom.suggestedMessage }
        : {}),
      ...(meta.orchestrator?.parentTaskId !== undefined
        ? { parentTaskId: meta.orchestrator.parentTaskId }
        : {}),
      ...(meta.orchestrator?.parentTaskTitle !== undefined
        ? { parentTaskTitle: meta.orchestrator.parentTaskTitle }
        : {}),
      createdAt: prom.requestedAt,
    })
  }
  return {
    taskDecisions,
    ...(blockedKind !== undefined ? { blockedKind } : {}),
    ...(blockedSummary !== undefined ? { blockedSummary } : {}),
  }
}

/** 当纯本地项目升级为远端仓库后，自动将既有活跃 Worktree Task 的元信息升级为 git-remote。 */
export async function upgradeLocalTaskToRemoteIfNeeded(
  brokerRoot: string,
  chatId: string,
  nowIso: string,
): Promise<boolean> {
  let upgraded = false
  await withChatMetaLock(brokerRoot, chatId, async () => {
    const latest = await readChatMeta(brokerRoot, chatId)
    if (latest?.workspace?.vcsKind !== 'git-local') return
    const {
      autoMergeLocal: _autoMergeLocal,
      autoMergeLocalStrategy: _autoMergeLocalStrategy,
      ...restWs
    } = latest.workspace
    await patchChatMeta(brokerRoot, chatId, {
      workspace: { ...restWs, vcsKind: 'git-remote' },
      updatedAt: nowIso,
    })
    upgraded = true
  }).catch(() => undefined)
  return upgraded
}

export function evaluateEventTurnLocalMergeGate(input: {
  meta: ChatMeta
  origin: 'user' | 'event'
  requestedStrategy?: TaskLocalMergeStrategy
  ownerCheck?: { allowed: boolean; reason?: string }
  liveVcsKind?: ProjectVcsKind
  taintSources?: readonly string[]
}): LocalMergeGateResult {
  const { meta, origin, requestedStrategy, ownerCheck, liveVcsKind, taintSources } = input
  if (origin !== 'event') {
    return requestedStrategy !== undefined
      ? { allowed: true, strategy: requestedStrategy }
      : { allowed: true }
  }
  const normalizedTaints = taintSources?.map(s => s.trim()).filter(s => s.length > 0) ?? []
  if (normalizedTaints.length > 0) {
    return {
      allowed: false,
      reason: `安全拦截：当前后台事件 Turn 包含外部不可信/CI 失败污点来源（${normalizedTaints.join(', ')}），禁止自动执行本地合并，请交由用户确认`,
    }
  }
  if (isTaintedTaskSource(meta)) {
    return {
      allowed: false,
      reason:
        '安全拦截：目标任务携带外部不可信来源污点，后台事件 Turn 禁止自动执行本地合并，请交由用户确认',
    }
  }
  if (ownerCheck !== undefined && !ownerCheck.allowed) {
    return {
      allowed: false,
      reason: ownerCheck.reason ?? '该任务由远端总控节点主控，后台事件禁止非 Owner 节点自动合并',
    }
  }
  if (meta.kind !== 'task' || meta.worktree === undefined) {
    return {
      allowed: false,
      reason: '权限拒绝：后台事件 Turn 仅允许自动合并隔离 Git Worktree Task',
    }
  }
  const effectiveVcsKind = liveVcsKind ?? meta.workspace?.vcsKind
  if (effectiveVcsKind !== 'git-local') {
    return {
      allowed: false,
      reason:
        '权限拒绝：后台事件 Turn 仅允许对纯本地 Git 仓库（vcsKind=git-local）任务执行本地自动合并；含远端仓库的任务请走 PR 交付闭环',
    }
  }
  if (meta.workspace?.autoMergeLocal !== true) {
    return {
      allowed: false,
      reason:
        '权限拒绝：该任务未显式开启受控自动本地合并（autoMergeLocal=true），后台事件 Turn 不允许自动合入，请登记待确认交由用户确认',
    }
  }
  const configuredStrategy: TaskLocalMergeStrategy =
    meta.workspace.autoMergeLocalStrategy ?? 'ff-only'
  if (requestedStrategy !== undefined && requestedStrategy !== configuredStrategy) {
    return {
      allowed: false,
      reason: `权限拒绝：后台事件 Turn 必须严格按任务配置策略 ${configuredStrategy} 执行本地合并（拒绝覆写为 ${requestedStrategy}）`,
    }
  }
  return { allowed: true, strategy: configuredStrategy }
}

export { isTaskOwnedByBot, type BotTaskOwnershipFilter } from '@starhive/protocol'

/** 构造本机 Bot 派发任务的 `TaskOrchestratorRef`（供 `task.create` 原子写入与兼容回填复用）。 */
export function buildTaskBotOrchestrator(input: {
  selfDeviceId: string; hostname?: string
  botId: string; botName: string; boundAt: string; delegation?: DelegatedTurnContext
}): TaskOrchestratorRef {
  const d = input.delegation
  return {
    deviceId: input.selfDeviceId, hostId: input.botId, botId: input.botId, botName: input.botName,
    ...(d !== undefined ? { delegatedFromBotId: d.callerBotId, delegatedFromBotName: d.callerBotName, delegatedFromDeviceId: d.callerDeviceId, delegationId: d.delegationId } : {}),
    ...(input.hostname !== undefined && input.hostname.length > 0 ? { hostname: input.hostname } : {}),
    boundAt: input.boundAt,
  }
}

/** 为本机由 Bot（Starhive / Scenario Bot）派发的任务写入 `meta.orchestrator.botId` 归属元信息。 */
export async function bindTaskBotOrchestrator(input: {
  brokerRoot: string; chatId: string; selfDeviceId: string; hostname?: string
  botId: string; botName: string; boundAt: string; delegation?: DelegatedTurnContext
}): Promise<void> {
  await patchChatMeta(input.brokerRoot, input.chatId, { orchestrator: buildTaskBotOrchestrator(input) }).catch(() => undefined)
}

export {
  pauseTaskDeliveryImpl,
  resumeTaskDeliveryImpl,
  type HostPauseTaskDeliveryInput,
  type HostPauseTaskDeliveryResult,
  type HostResumeTaskDeliveryInput,
  type HostResumeTaskDeliveryResult,
} from './taskDeliveryBridge.js'

/** 采集任务相对基线的变更文件列表（通过统一 WorkspaceDriver 覆盖 Git 与非 Git 工作区，最多 100 项，失败安全降级）。 */
export async function collectTaskChangedFiles(
  meta: ChatMeta,
  git: GitManager | null | undefined,
  brokerRoot?: string,
): Promise<string[] | undefined> {
  if (meta.worktree?.cleanedAt !== undefined || meta.workspace?.cleanedAt !== undefined) {
    return undefined
  }
  const mode = meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
  if (mode === 'none') return undefined
  if (brokerRoot === undefined && mode !== 'worktree') return undefined
  try {
    const diff = await computeUnifiedTaskDiff({
      brokerRoot: brokerRoot ?? '',
      meta,
      git,
    })
    const paths: string[] = []
    const seen = new Set<string>()
    for (const file of diff.files) {
      if (file.path.length > 0 && !seen.has(file.path)) {
        seen.add(file.path)
        paths.push(file.path)
        if (paths.length >= 100) break
      }
    }
    return paths.length > 0 ? paths : undefined
  } catch {
    return undefined
  }
}

/** 读取 L2 Orchestrator Task 的轻量 Mission 进度摘要与来源 Plan Task 绑定 ID。 */
export async function readTaskMissionProgress(
  brokerRoot: string,
  meta: ChatMeta,
): Promise<{ progress: MissionProgress; ownerPlanChatId?: string } | undefined> {
  if (meta.taskKind !== 'orchestrator') return undefined
  const ledger = await readMissionLedger(brokerRoot, meta.chatId).catch(() => null)
  if (ledger === null) return undefined
  const active = (ledger.stages ?? []).filter(s => s.status === 'running' || s.status === 'pr_open').length
  return { progress: buildMissionProgress(ledger, active), ...(ledger.ownerPlanChatId !== undefined ? { ownerPlanChatId: ledger.ownerPlanChatId } : {}) }
}

function isPipelineTaskMeta(meta: ChatMeta): boolean {
  if (meta.cronScout === true) return true
  if (meta.missionId !== undefined && meta.missionId.trim().length > 0) return true
  const originKind = (meta.triggerOrigin as { kind?: unknown } | undefined)?.kind
  return originKind === 'flow' || originKind === 'cron'
}

/** 评估 `origin='event'` 对非 Worktree Task 的归档门禁。 */
export async function evaluateEventArchiveNonWorktreeGate(
  brokerRoot: string, meta: ChatMeta, force = false,
): Promise<{ allowed: boolean; reason?: string }> {
  if (meta.taskKind === 'orchestrator') {
    const ledger = await readMissionLedger(brokerRoot, meta.chatId).catch(() => null)
    return ledger?.phase === 'completed' ? { allowed: true } : { allowed: false, reason: '未完成的 Mission 主控任务不允许后台事件自动回收，请由用户显式确认归档' }
  }
  if (force) return { allowed: false, reason: '非 Worktree 主目录/副本任务不允许后台事件强制回收，请由用户显式确认归档' }
  if (await isCompletedMissionOwnerPlan(brokerRoot, meta)) return { allowed: true }
  if (meta.recyclePolicy === 'manual') return { allowed: false, reason: '任务回收策略为 manual，不允许后台事件自动回收，请由用户显式确认归档' }
  const isExplicitAutoPolicy = meta.recyclePolicy === 'on_stage_done' || meta.recyclePolicy === 'on_idle_grace'
  if (meta.workspace?.mode === 'copy' && meta.workspace.readonly !== true) {
    const diff = await computeCopyWorkspaceDiff(brokerRoot, meta.chatId, meta.workspace.rootPath, { maxFiles: 1 }).catch(() => null)
    if (diff !== null && diff.files.length > 0) {
      return { allowed: false, reason: '副本工作区存在未回写改动，不允许后台事件自动回收，请先回写或由用户显式确认归档' }
    }
    if (meta.workspace.appliedCopyAt !== undefined) return { allowed: true }
  }
  if (meta.taskIntent === 'explore' || meta.taskIntent === 'plan') {
    if (isExplicitAutoPolicy || isPipelineTaskMeta(meta)) return { allowed: true }
    return { allowed: false, reason: 'explore / plan 为面向用户审阅的交互型任务，不允许后台事件自动回收，请由用户确认后手动归档或转为执行' }
  }
  if (meta.taskIntent === 'ops' || meta.workspace?.readonly === true) return { allowed: true }
  if (isExplicitAutoPolicy && (meta.workspace?.vcsKind === 'non-git' || isOwnedBotUiTask(brokerRoot, meta, meta.orchestrator?.botId))) {
    return { allowed: true }
  }
  return { allowed: false, reason: '非 Worktree 主目录/副本任务不允许后台事件自动回收，请由用户显式确认归档' }
}
