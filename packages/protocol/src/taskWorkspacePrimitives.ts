import { z } from 'zod'

import { filePathSchema, nonEmptyStringSchema, opaqueIdSchema, timestampSchema } from './common.js'

/** 项目目录的版本控制画像（tasks.v2）。 */
export const PROJECT_VCS_KINDS = ['git-remote', 'git-local', 'git-empty', 'non-git'] as const

export const projectVcsKindSchema = z.enum(PROJECT_VCS_KINDS)

export type ProjectVcsKind = z.infer<typeof projectVcsKindSchema>

/** Task 实际落盘的工作区载体模式（tasks.v2 + orchestrator 免工作区 `none`）。 */
export const TASK_WORKSPACE_MODES = ['worktree', 'inplace', 'copy', 'none'] as const

export const taskWorkspaceModeSchema = z.enum(TASK_WORKSPACE_MODES)

export type TaskWorkspaceMode = z.infer<typeof taskWorkspaceModeSchema>

/** `task.create` 入参允许的工作区模式（含 `auto` 按项目画像自动选择与 `none` 免工作区）。 */
export const TASK_CREATE_WORKSPACE_MODES = ['auto', 'worktree', 'inplace', 'copy', 'none'] as const

export const taskCreateWorkspaceModeSchema = z.enum(TASK_CREATE_WORKSPACE_MODES)

export type TaskCreateWorkspaceMode = z.infer<typeof taskCreateWorkspaceModeSchema>

/** 空 Git 仓库（0 commit / unborn HEAD）创建 Task 时的显式策略。 */
export const TASK_EMPTY_REPO_STRATEGIES = ['init-commit', 'inplace', 'fail'] as const

export const taskEmptyRepoStrategySchema = z.enum(TASK_EMPTY_REPO_STRATEGIES)

export type TaskEmptyRepoStrategy = z.infer<typeof taskEmptyRepoStrategySchema>

/** 纯本地 Git 一键合并回基准分支的合并策略。 */
export const TASK_LOCAL_MERGE_STRATEGIES = ['ff-only', 'merge', 'squash'] as const

export const taskLocalMergeStrategySchema = z.enum(TASK_LOCAL_MERGE_STRATEGIES)

export type TaskLocalMergeStrategy = z.infer<typeof taskLocalMergeStrategySchema>

/** 任务意图阶段（与交付策略正交解耦）：execute（默认执行）| plan（方案设计）| explore（只读调研）| ops（设备运维）。 */
export const TASK_INTENTS = ['execute', 'plan', 'explore', 'ops'] as const

export const taskIntentSchema = z.enum(TASK_INTENTS)

export type TaskIntent = z.infer<typeof taskIntentSchema>

/** 任务自回收策略（与 taskIntent 正交配置，可按 taskIntent 推导默认值）。 */
export const TASK_RECYCLE_POLICIES = [
  'on_merged',
  'on_idle_grace',
  'on_stage_done',
  'manual',
] as const

export const taskRecyclePolicySchema = z.enum(TASK_RECYCLE_POLICIES)

export type TaskRecyclePolicy = z.infer<typeof taskRecyclePolicySchema>

/** 任务交付模式（与工作区载体、任务意图正交推导）：pr | local-merge | apply-copy | inplace-direct | none。 */
export const TASK_DELIVERY_MODES = [
  'pr',
  'local-merge',
  'apply-copy',
  'inplace-direct',
  'none',
] as const

export const taskDeliveryModeSchema = z.enum(TASK_DELIVERY_MODES)

export type TaskDeliveryMode = z.infer<typeof taskDeliveryModeSchema>

/**
 * 按任务意图推导默认回收策略：
 * - `execute`（或缺省）：`on_merged`（PR 合并或本地合入后回收）
 * - `explore` / `plan`：`manual`（面向人类审阅的交互型任务默认不自动回收，由用户确认后手动归档或热升维为 `execute`；Flow / Mission / Cron 等自动化流水线按需显式指定 `on_stage_done` / `on_idle_grace`）
 * - `ops`：`on_idle_grace`（完成后经静置宽限期自动安全回收）
 */
export function deriveDefaultRecyclePolicy(taskIntent?: TaskIntent): TaskRecyclePolicy {
  switch (taskIntent ?? 'execute') {
    case 'explore':
    case 'plan':
      return 'manual'
    case 'ops':
      return 'on_idle_grace'
    case 'execute':
      return 'on_merged'
  }
}

/**
 * 显式推导任务交付模式（`pr` | `local-merge` | `apply-copy` | `inplace-direct` | `none`）：
 * - 凡 `taskIntent !== 'execute'`（即 `ops` / `explore` / `plan`），无论目录 `vcsKind` 为何，均强制返回 `none`；
 * - `execute` + `copy` → `apply-copy`；`execute` + `inplace` → `inplace-direct`；`workspaceMode === 'none'` → `none`；
 * - `execute` + `worktree`（或省略 `workspaceMode`）：`git-remote` → `pr`，`git-local` → `local-merge`，其余 → `none`。
 */
export function deriveTaskDeliveryMode(input: {
  taskIntent?: TaskIntent
  workspaceMode?: TaskWorkspaceMode
  vcsKind?: ProjectVcsKind
}): TaskDeliveryMode {
  const intent = input.taskIntent ?? 'execute'
  if (intent !== 'execute') return 'none'
  if (input.workspaceMode === 'copy') return 'apply-copy'
  if (input.workspaceMode === 'inplace') return 'inplace-direct'
  if (input.workspaceMode === 'none') return 'none'
  if (input.vcsKind === 'git-remote') return 'pr'
  if (input.vcsKind === 'git-local') return 'local-merge'
  return 'none'
}

/** 工作区载体能力位（统一驱动 Broker 路由、工具门禁与 UI 展示）。 */
export interface WorkspaceCapabilities {
  /** 是否与主目录物理隔离（`worktree` / `copy`）。 */
  isolated: boolean
  /** 是否受 Git 版本控制（`worktree` 或 Git 仓库下的 `inplace`）。 */
  vcsTracked: boolean
  /** 是否支持变更 Diff 审计。 */
  supportsDiff: boolean
  /** 是否支持非 Git 原地快照回滚。 */
  supportsRollback: boolean
  /** 是否需要原地独占写锁保护。 */
  requiresWriteLease: boolean
  /** 是否支持 Git PR / 本地分支合并交付。 */
  supportsGitDelivery: boolean
  /** 是否支持副本改动回写主目录（仅可写 `copy`）。 */
  supportsApplyCopy: boolean
  /** 是否支持动态工作区晋升。 */
  supportsPromote: boolean
}

/** 按工作区载体模式与可选元数据推导统一能力位。 */
export function deriveWorkspaceCapabilities(
  mode: TaskWorkspaceMode,
  options: {
    vcsKind?: ProjectVcsKind
    readonly?: boolean
    detachedWorktree?: boolean
  } = {},
): WorkspaceCapabilities {
  const isGit = options.vcsKind === 'git-remote' || options.vcsKind === 'git-local'
  const isReadonly = options.readonly === true
  switch (mode) {
    case 'worktree':
      return {
        isolated: true,
        vcsTracked: true,
        supportsDiff: true,
        supportsRollback: false,
        requiresWriteLease: false,
        supportsGitDelivery: !isReadonly && options.detachedWorktree !== true,
        supportsApplyCopy: false,
        supportsPromote: options.detachedWorktree === true,
      }
    case 'copy':
      return {
        isolated: true,
        vcsTracked: false,
        supportsDiff: true,
        supportsRollback: false,
        requiresWriteLease: false,
        supportsGitDelivery: false,
        supportsApplyCopy: !isReadonly,
        supportsPromote: false,
      }
    case 'inplace':
      return {
        isolated: false,
        vcsTracked: isGit,
        supportsDiff: true,
        supportsRollback: !isGit && !isReadonly,
        requiresWriteLease: true,
        supportsGitDelivery: false,
        supportsApplyCopy: false,
        supportsPromote: true,
      }
    case 'none':
      return {
        isolated: false,
        vcsTracked: false,
        supportsDiff: false,
        supportsRollback: false,
        requiresWriteLease: false,
        supportsGitDelivery: false,
        supportsApplyCopy: false,
        supportsPromote: false,
      }
  }
}

/**
 * `inplace` Git 任务创建时的主目录分支健康快照（仅轻量本地探测，不做网络 fetch）。
 * 用于识别主目录偏离默认分支、detached HEAD 或落后默认分支，支撑提示词/UI/状态板告警。
 */
export const inplaceBranchHealthSchema = z
  .object({
    currentBranch: nonEmptyStringSchema.max(200).optional(),
    defaultBranch: nonEmptyStringSchema.max(200).optional(),
    isDetached: z.boolean().optional(),
    behindDefaultBranch: z.number().int().nonnegative().optional(),
    dirty: z.boolean().optional(),
    inspectedAt: timestampSchema,
  })
  .strict()

export type InplaceBranchHealth = z.infer<typeof inplaceBranchHealthSchema>

/** 判定 `inplace` Git 主目录是否存在分支偏差（detached HEAD / 非默认分支 / 落后默认分支）。 */
export function hasInplaceBranchDrift(
  health:
    | Pick<InplaceBranchHealth, 'currentBranch' | 'defaultBranch' | 'isDetached' | 'behindDefaultBranch'>
    | undefined,
): boolean {
  if (health === undefined) return false
  if (health.isDetached === true) return true
  if (
    health.currentBranch !== undefined &&
    health.defaultBranch !== undefined &&
    health.currentBranch !== health.defaultBranch
  ) {
    return true
  }
  return (health.behindDefaultBranch ?? 0) > 0
}

/**
 * tasks.v2：Task 统一工作区元数据（与 `worktree` 字段并存以保持 tasks.v1 向后兼容）。
 * - `mode === 'worktree'` 时，同时写入传统 `worktree` 字段；
 * - `mode === 'inplace' | 'copy'` 时，`worktree` 保持省略。
 */
export const chatTaskWorkspaceSchema = z
  .object({
    mode: taskWorkspaceModeSchema,
    rootPath: filePathSchema,
    vcsKind: projectVcsKindSchema,
    /** 只读任务标记（只读 Subtask / Cron Scout 等，可与 inplace 写租约并行）。 */
    readonly: z.boolean().optional(),
    /** inplace 模式显式跳过独占写租约时的并发告警标记。 */
    sharedInplace: z.boolean().optional(),
    /** inplace Git 任务创建时采集的主目录分支健康诊断快照。 */
    inplaceBranchHealth: inplaceBranchHealthSchema.optional(),
    /** 实际审查/创建基点 commit SHA（供增量变更判定与审计）。 */
    baseCommitSha: nonEmptyStringSchema.optional(),
    /** 标识该只读工作区为受控只读 detached worktree。 */
    detachedWorktree: z.boolean().optional(),
    /** 纯本地 Git 通过 `task.mergeLocal` 合入基准分支的时间戳。 */
    mergedLocallyAt: timestampSchema.optional(),
    /** 纯本地 Git Worktree 任务是否开启受控自动本地合并（由后台 event Turn 执行）。 */
    autoMergeLocal: z.boolean().optional(),
    /** 受控自动本地合并的策略（默认 ff-only）。 */
    autoMergeLocalStrategy: taskLocalMergeStrategySchema.optional(),
    /** copy 隔离模式是否开启受控自动回写主目录（默认 false，即人工确认）。 */
    autoApplyCopy: z.boolean().optional(),
    /** copy 隔离模式回写主目录的时间戳。 */
    appliedCopyAt: timestampSchema.optional(),
    /** 归档清理完成时间戳。 */
    cleanedAt: timestampSchema.optional(),
  })
  .strict()

export type ChatTaskWorkspace = z.infer<typeof chatTaskWorkspaceSchema>

/** `INPLACE_LOCKED:<chatId>:<title>` 结构化解析结果。 */
export interface InplaceLockedErrorInfo {
  holderChatId: string
  holderTitle: string
}

const INPLACE_LOCKED_PREFIX = 'INPLACE_LOCKED:'

/**
 * 解析非 Git 原地工作区写锁冲突错误码（`INPLACE_LOCKED:<chatId>:<title>`）。
 * 兼容错误消息带有前缀（如 `操作失败：INPLACE_LOCKED:...`）以及任务标题中包含冒号 `:` 的情况。
 */
export function parseInplaceLockedError(message: string): InplaceLockedErrorInfo | null {
  const idx = message.indexOf(INPLACE_LOCKED_PREFIX)
  if (idx < 0) return null
  const rest = message.slice(idx + INPLACE_LOCKED_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep < 0) {
    const holderChatId = rest.trim()
    if (holderChatId.length === 0) return null
    return { holderChatId, holderTitle: holderChatId }
  }
  const holderChatId = rest.slice(0, sep).trim()
  if (holderChatId.length === 0) return null
  const rawTitle = rest.slice(sep + 1).trim()
  return {
    holderChatId,
    holderTitle: rawTitle.length > 0 ? rawTitle : holderChatId,
  }
}

/** 将 `INPLACE_LOCKED` 冲突信息格式化为清晰友好的中文提示。 */
export function formatInplaceLockedMessage(
  info: InplaceLockedErrorInfo,
  options: { concise?: boolean } = {},
): string {
  const label = info.holderTitle || info.holderChatId
  if (options.concise === true) {
    return `非 Git 原地工作区被任务「${label}」占用，请先归档该任务或初始化 Git 启用 Worktree`
  }
  return `非 Git 原地工作区写锁被任务「${label}」占用。请先归档该任务以释放写锁，或初始化 Git 仓库开启隔离 Worktree。`
}

/** 若消息包含 `INPLACE_LOCKED:<chatId>:<title>`，则转换为友好中文提示，否则原样返回。 */
export function humanizeInplaceLockedError(
  message: string,
  options: { concise?: boolean } = {},
): string {
  const parsed = parseInplaceLockedError(message)
  return parsed === null ? message : formatInplaceLockedMessage(parsed, options)
}

/** 巡检/遥测 Finding 的严重级别。 */
export const TASK_FINDING_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const

export const taskFindingSeveritySchema = z.enum(TASK_FINDING_SEVERITIES)

export type TaskFindingSeverity = z.infer<typeof taskFindingSeveritySchema>

/** 挂载于 Plan Task / ChatMeta 上的巡检/遥测 Finding 治理元数据。 */
export const taskFindingMetaSchema = z
  .object({
    fingerprint: nonEmptyStringSchema.max(256),
    category: nonEmptyStringSchema.max(64),
    severity: taskFindingSeveritySchema,
    occurrenceCount: z.number().int().positive().max(10_000).default(1),
    evidenceRefs: z.array(nonEmptyStringSchema.max(256)).max(50).optional(),
    affectedFiles: z.array(z.string().max(512)).max(100).optional(),
    sourceFlowId: nonEmptyStringSchema.max(64).optional(),
    sourceScoutChatId: nonEmptyStringSchema.max(64).optional(),
    /** 升维为 execute 或创建 Mission 时写入，供遥测 Phase 2 复验采纳效果。 */
    adoptedAt: timestampSchema.optional(),
    /** 遥测延迟挂卡诊断阶段：triaging（只读诊断中）| escalated（确认升级补挂卡）| auto_dismissed（0-Token 误报自归档）。 */
    triageStage: z.enum(['triaging', 'escalated', 'auto_dismissed']).optional(),
    /** 遥测诊断裁决原因说明（≤ 500 字）。 */
    triageReason: nonEmptyStringSchema.max(500).optional(),
  })
  .strict()

export type TaskFindingMeta = z.infer<typeof taskFindingMetaSchema>

/**
 * 控制面二次派发补修/后续任务时附带的蓝图防忘引用（复用已有 Plan / Mission 存储，不新增独立索引）。
 * Broker 据此在首轮 Prompt 头部自动注入 ≤ 400 字的只读蓝图提示块。
 */
export const taskBlueprintRefSchema = z
  .object({
    planChatId: opaqueIdSchema.optional(),
    missionChatId: opaqueIdSchema.optional(),
    note: nonEmptyStringSchema.max(300).optional(),
  })
  .strict()
  .refine(
    val =>
      val.planChatId !== undefined ||
      val.missionChatId !== undefined ||
      val.note !== undefined,
    { message: 'blueprintRef 至少需要提供 planChatId、missionChatId 或 note 之一' },
  )

export type TaskBlueprintRef = z.infer<typeof taskBlueprintRefSchema>
