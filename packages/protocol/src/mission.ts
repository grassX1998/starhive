import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  timestampSchema,
} from './common.js'
import {
  MAX_MISSION_ACCEPTANCE_CRITERIA,
  missionAcceptanceCriterionSchema,
  missionVerifyCriterionResultSchema,
} from './missionRtm.js'
import { taskDeliveryOverrideSchema } from './scmStatus.js'

export * from './missionDag.js'
export * from './missionRtm.js'

/**
 * 长程编排任务（Orchestrator / Mission Task）核心协议模型。
 * - `execution`：传统单任务（默认缺省值，100% 兼容旧数据）。
 * - `orchestrator`：免 Worktree 的 L2 长程编排任务，维护阶段/里程碑账本并托管 L3 Execution Task。
 */
export const TASK_KINDS = ['execution', 'orchestrator'] as const
export const taskKindSchema = z.enum(TASK_KINDS)
export type TaskKind = z.infer<typeof taskKindSchema>

export const MISSION_PHASES = [
  'planning',
  'running',
  'waiting_trigger',
  'waiting_decision',
  'paused',
  'completed',
  'cancelled',
] as const
export const missionPhaseSchema = z.enum(MISSION_PHASES)
export type MissionPhase = z.infer<typeof missionPhaseSchema>

export const MISSION_MILESTONE_STATUSES = ['pending', 'in_progress', 'done', 'failed', 'skipped'] as const
export const missionMilestoneStatusSchema = z.enum(MISSION_MILESTONE_STATUSES)
export type MissionMilestoneStatus = z.infer<typeof missionMilestoneStatusSchema>

export const MISSION_STAGE_STATUSES = [
  'pending',
  'running',
  'pr_open',
  'merged',
  'completed',
  'paused',
  'failed',
  'skipped',
] as const
export const missionStageStatusSchema = z.enum(MISSION_STAGE_STATUSES)
export type MissionStageStatus = z.infer<typeof missionStageStatusSchema>

export const MISSION_STAGE_KINDS = ['execute', 'verify', 'time_gate'] as const
export const missionStageKindSchema = z.enum(MISSION_STAGE_KINDS)
export type MissionStageKind = z.infer<typeof missionStageKindSchema>

export const MISSION_STAGE_WORKSPACE_TARGETS = ['project', 'device_workspace', 'bot_ui'] as const
export const missionStageWorkspaceTargetSchema = z.enum(MISSION_STAGE_WORKSPACE_TARGETS)
export type MissionStageWorkspaceTarget = z.infer<typeof missionStageWorkspaceTargetSchema>

/** time_gate 阶段缺省 prompt 占位说明。 */
export const DEFAULT_TIME_GATE_PROMPT = '等待时间门禁条件满足后自动放行下游阶段'

export const missionTimeGateWindowSchema = z
  .object({
    /** 允许开始小时（0..23，闭区间起点）。 */
    startHour: z.number().int().min(0).max(23),
    /** 允许结束小时（0..23，开区间终点；支持跨午夜如 22..6；相等表示全天 24 小时）。 */
    endHour: z.number().int().min(0).max(23),
    /** 可选 IANA 时区名称（默认 UTC）。 */
    timezone: nonEmptyStringSchema.max(100).optional(),
    /** 可选允许的星期几列表（0=周日 .. 6=周六）。 */
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.timezone !== undefined) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: val.timezone })
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['timezone'],
          message: `无效的 IANA 时区：${val.timezone}`,
        })
      }
    }
  })

export type MissionTimeGateWindow = z.infer<typeof missionTimeGateWindowSchema>

export const missionTimeGateSchema = z
  .object({
    /** 不早于指定 ISO 时间戳放行。 */
    notBefore: timestampSchema.optional(),
    /** 允许放行的时间窗配置。 */
    allowedWindow: missionTimeGateWindowSchema.optional(),
    /** 等待说明（用于 UI 与日志展示）。 */
    reason: nonEmptyStringSchema.max(300).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.notBefore === undefined && val.allowedWindow === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'timeGate 必须至少提供 notBefore 或 allowedWindow 之一',
      })
    }
  })

export type MissionTimeGate = z.infer<typeof missionTimeGateSchema>

/** Broker 自动兜底追加的终态验收阶段默认 ID。 */
export const MISSION_VERIFY_STAGE_ID = '__verify__'

export const MISSION_STAGE_ADVANCE_ON = ['pr_merged', 'completed'] as const

export const missionStageAdvanceOnSchema = z.enum(MISSION_STAGE_ADVANCE_ON)

export type MissionStageAdvanceOn = z.infer<typeof missionStageAdvanceOnSchema>

export const MISSION_VERIFICATION_MODES = ['auto', 'skip'] as const
export const missionVerificationModeSchema = z.enum(MISSION_VERIFICATION_MODES)
export type MissionVerificationMode = z.infer<typeof missionVerificationModeSchema>

export const MISSION_VERIFICATION_DEPTHS = ['auto', 'standard', 'e2e'] as const
export const missionVerificationDepthSchema = z.enum(MISSION_VERIFICATION_DEPTHS)
export type MissionVerificationDepth = z.infer<typeof missionVerificationDepthSchema>

export const MISSION_VERIFICATION_ON_FAIL = ['pause', 'auto_fix'] as const
export const missionVerificationOnFailSchema = z.enum(MISSION_VERIFICATION_ON_FAIL)
export type MissionVerificationOnFail = z.infer<typeof missionVerificationOnFailSchema>

export const missionVerificationPolicySchema = z
  .object({
    mode: missionVerificationModeSchema.default('auto'),
    skipReason: nonEmptyStringSchema.max(500).optional(),
    depth: missionVerificationDepthSchema.optional(),
    onFail: missionVerificationOnFailSchema.optional(),
    maxFixRounds: z.number().int().min(0).max(5).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode === 'skip' && (val.skipReason === undefined || val.skipReason.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['skipReason'],
        message: '当 verificationPolicy.mode 为 skip 时，必须提供非空的 skipReason',
      })
    }
  })

export type MissionVerificationPolicy = z.infer<typeof missionVerificationPolicySchema>

export const MISSION_VERIFY_TIERS = ['L1', 'L2', 'L3'] as const

export const missionVerifyTierSchema = z.enum(MISSION_VERIFY_TIERS)

export type MissionVerifyTier = z.infer<typeof missionVerifyTierSchema>

export const missionVerifyCheckSchema = z
  .object({
    name: nonEmptyStringSchema.max(200),
    command: z.string().max(1000).optional(),
    status: z.enum(['pass', 'fail', 'skipped']),
    evidence: z.string().max(2000).optional(),
  })
  .strict()

export type MissionVerifyCheck = z.infer<typeof missionVerifyCheckSchema>

export const missionVerifyFindingSchema = z
  .object({
    severity: z.enum(['P0', 'P1', 'P2']),
    title: nonEmptyStringSchema.max(300),
    detail: z.string().min(1).max(2000),
    file: z.string().max(512).optional(),
  })
  .strict()

export type MissionVerifyFinding = z.infer<typeof missionVerifyFindingSchema>

export const missionVerifyResultSchema = z
  .object({
    verdict: z.enum(['pass', 'fail']),
    tier: missionVerifyTierSchema,
    summary: z.string().min(1).max(2000),
    checks: z.array(missionVerifyCheckSchema).max(50),
    findings: z.array(missionVerifyFindingSchema).max(100),
    criteriaResults: z
      .array(missionVerifyCriterionResultSchema)
      .max(MAX_MISSION_ACCEPTANCE_CRITERIA)
      .optional(),
    reportPath: z.string().max(512).optional(),
  })
  .strict()

export type MissionVerifyResult = z.infer<typeof missionVerifyResultSchema>

export const missionStageArtifactsSchema = z
  .object({
    branch: nonEmptyStringSchema.max(200).optional(),
    baseRef: nonEmptyStringSchema.max(200).optional(),
    prNumber: z.number().int().positive().optional(),
    prUrl: z.string().max(1000).optional(),
    prState: z.string().max(32).optional(),
    prDraft: z.boolean().optional(),
    mergeCommitSha: nonEmptyStringSchema.max(64).optional(),
    noOp: z.boolean().optional(),
    changedFiles: z.array(nonEmptyStringSchema.max(512)).max(100).optional(),
    summary: z.string().max(2000).optional(),
    verifyResult: missionVerifyResultSchema.optional(),
  })
  .strict()

export type MissionStageArtifacts = z.infer<typeof missionStageArtifactsSchema>

export const missionStageSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    /** 阶段类型：execute（默认实施阶段）、verify（终态只读自动验收阶段）或 time_gate（0-Token 持久化时间门禁）。 */
    kind: missionStageKindSchema.optional(),
    title: nonEmptyStringSchema.max(200),
    /** 简洁的一句话阶段目标说明（用于纵向推进图节点直接展示）。 */
    description: z.string().max(300).optional(),
    prompt: z.string().min(1).max(8000),
    /** 阶段目标工作区：project（默认业务项目）、device_workspace（本机设备工作区）或 bot_ui（归属 Bot UI 工作区）。 */
    workspaceTarget: missionStageWorkspaceTargetSchema.optional(),
    projectPath: filePathSchema,
    /** 依赖的上游阶段 ID 列表（空数组表示入口阶段；支持串行与并行扇出/扇入 DAG）。 */
    dependsOn: z.array(nonEmptyStringSchema.max(64)).max(32).default([]),
    /** 是否显式允许作为多阶段 Mission 的非首并行根阶段（dependsOn 为空）。 */
    allowParallelRoot: z.boolean().optional(),
    status: missionStageStatusSchema.default('pending'),
    /** 阶段完成推进条件：默认 pr_merged（PR 合并后推进），也可设为 completed（任务空闲完成后推进）。 */
    advanceOn: missionStageAdvanceOnSchema.default('pr_merged'),
    /** 时间门禁配置（仅 kind === 'time_gate' 必填）。 */
    timeGate: missionTimeGateSchema.optional(),
    /** 运行态下一次到点/退避重试时间（用于 time_gate 与 INPLACE_LOCKED 退避）。 */
    waitingUntil: timestampSchema.optional(),
    /** 运行态记录 INPLACE_LOCKED 持锁任务 chatId。 */
    waitingHolderChatId: opaqueIdSchema.optional(),
    /** 单阶段交付策略覆盖（优先级高于 Mission 级 deliveryOverride 与项目默认）。 */
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    baseRef: nonEmptyStringSchema.max(200).optional(),
    branch: nonEmptyStringSchema.max(200).optional(),
    engine: nonEmptyStringSchema.max(64).optional(),
    model: nonEmptyStringSchema.max(128).optional(),
    workspaceMode: z.enum(['auto', 'worktree', 'inplace', 'copy']).optional(),
    /** 非 Git copy 模式阶段完成后是否自动受控回写主目录（覆盖 Mission 与项目默认）。 */
    autoApplyCopy: z.boolean().optional(),
    /** 阶段派发后绑定的执行任务 chatId（可选跨设备 deviceId）。 */
    chatId: opaqueIdSchema.optional(),
    deviceId: nonEmptyStringSchema.max(128).optional(),
    /** 上游/本阶段产出摘要（PR、分支、变更文件、结论）。 */
    artifacts: missionStageArtifactsSchema.optional(),
    /** 阶段结论简述（用于展示与下游上下文透传）。 */
    summary: z.string().max(2000).optional(),
    /** 失败或暂停原因。 */
    errorReason: z.string().max(1000).optional(),
    /** 连续失败次数（用于熔断暂停护栏）。 */
    failureCount: z.number().int().min(0).default(0),
    startedAt: timestampSchema.optional(),
    completedAt: timestampSchema.optional(),
    updatedAt: timestampSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.kind === 'time_gate' && val.timeGate === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timeGate'],
        message: 'kind 为 time_gate 时必须提供 timeGate 配置',
      })
    }
  })

export type MissionStage = z.infer<typeof missionStageSchema>

export const missionStageInputSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    kind: missionStageKindSchema.optional(),
    title: nonEmptyStringSchema.max(200),
    description: z.string().max(300).optional(),
    prompt: z.string().max(8000).optional(),
    workspaceTarget: missionStageWorkspaceTargetSchema.optional(),
    projectPath: filePathSchema.optional(),
    dependsOn: z.array(nonEmptyStringSchema.max(64)).max(32).optional(),
    allowParallelRoot: z.boolean().optional(),
    advanceOn: missionStageAdvanceOnSchema.optional(),
    timeGate: missionTimeGateSchema.optional(),
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    baseRef: nonEmptyStringSchema.max(200).optional(),
    branch: nonEmptyStringSchema.max(200).optional(),
    engine: nonEmptyStringSchema.max(64).optional(),
    model: nonEmptyStringSchema.max(128).optional(),
    workspaceMode: z.enum(['auto', 'worktree', 'inplace', 'copy']).optional(),
    autoApplyCopy: z.boolean().optional(),
    deviceId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const target = val.workspaceTarget ?? 'project'
    if (target === 'project') {
      if (val.projectPath === undefined || val.projectPath.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['projectPath'],
          message: 'workspaceTarget 为 project（或缺省）时必须提供 projectPath',
        })
      }
    } else {
      if (val.projectPath !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['projectPath'],
          message: `workspaceTarget 为 ${target} 时严禁手传 projectPath（由 Broker 内部安全解析）`,
        })
      }
      if (val.advanceOn === 'pr_merged') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['advanceOn'],
          message: `workspaceTarget 为 ${target} 时禁止使用 advanceOn="pr_merged"`,
        })
      }
      if (val.workspaceMode === 'copy' || val.workspaceMode === 'worktree') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['workspaceMode'],
          message: `workspaceTarget 为 ${target} 时禁止使用 workspaceMode="${val.workspaceMode}"`,
        })
      }
    }
    if (val.kind === 'time_gate') {
      if (val.timeGate === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['timeGate'],
          message: 'kind 为 time_gate 时必须提供 timeGate 配置',
        })
      }
      return
    }
    if (val.prompt === undefined || val.prompt.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['prompt'],
        message: '非 time_gate 阶段必须提供非空 prompt',
      })
    }
  })
  .transform(val => {
    const next = { ...val, prompt: resolveMissionStagePrompt(val) }
    if (
      val.kind === 'time_gate' ||
      val.workspaceTarget === 'device_workspace' ||
      val.workspaceTarget === 'bot_ui'
    ) {
      next.advanceOn = 'completed'
    }
    const workspaceMode = resolveMissionStageWorkspaceMode(val)
    if (workspaceMode !== undefined) next.workspaceMode = workspaceMode
    return next
  })

export type MissionStageInput = z.input<typeof missionStageInputSchema>

export function resolveMissionStagePrompt(input: {
  kind?: MissionStageKind | undefined
  prompt?: string | undefined
  description?: string | undefined
  timeGate?: MissionTimeGate | undefined
}): string {
  const trimmed = input.prompt?.trim()
  if (trimmed !== undefined && trimmed.length > 0) return input.prompt!
  if (input.kind === 'time_gate') {
    const desc = input.description?.trim()
    return input.timeGate?.reason ?? (desc !== undefined && desc.length > 0 ? desc : DEFAULT_TIME_GATE_PROMPT)
  }
  return input.prompt ?? ''
}

export function resolveMissionStageAdvanceOn(input: {
  kind?: MissionStageKind | undefined
  workspaceTarget?: MissionStageWorkspaceTarget | undefined
  advanceOn?: MissionStageAdvanceOn | undefined
}): MissionStageAdvanceOn {
  if (
    input.kind === 'time_gate' ||
    input.kind === 'verify' ||
    input.workspaceTarget === 'device_workspace' ||
    input.workspaceTarget === 'bot_ui'
  ) {
    return 'completed'
  }
  return input.advanceOn ?? 'pr_merged'
}

export function resolveMissionStageWorkspaceMode(input: {
  kind?: MissionStageKind | undefined
  workspaceTarget?: MissionStageWorkspaceTarget | undefined
  workspaceMode?: MissionStage['workspaceMode'] | undefined
}): MissionStage['workspaceMode'] {
  if (
    input.kind !== 'verify' &&
    input.kind !== 'time_gate' &&
    (input.workspaceTarget === 'device_workspace' || input.workspaceTarget === 'bot_ui')
  ) {
    return 'inplace'
  }
  return input.workspaceMode
}

export const missionLinkedTaskSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128).optional(),
    chatId: opaqueIdSchema,
    title: z.string().max(200).optional(),
  })
  .strict()

export type MissionLinkedTask = z.infer<typeof missionLinkedTaskSchema>

export const missionMilestoneSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    title: nonEmptyStringSchema.max(200),
    status: missionMilestoneStatusSchema,
    summary: z.string().max(1000).optional(),
    linkedTasks: z.array(missionLinkedTaskSchema).max(32).default([]),
    updatedAt: timestampSchema,
  })
  .strict()

export type MissionMilestone = z.infer<typeof missionMilestoneSchema>

export const DEFAULT_MISSION_MAX_AUTO_TURNS = 10
export const DEFAULT_MISSION_MAX_CHILD_TASKS = 12
export const DEFAULT_MISSION_MAX_STAGE_FAILURES = 2
export const MAX_MISSION_MILESTONES = 32
export const MAX_MISSION_STAGES = 32
export const MAX_ACTIVE_MISSIONS_PER_PLAN = 1

export const missionBudgetSchema = z
  .object({
    /** 允许在 event/trigger 唤醒轮次自动推进的最大轮次。 */
    maxAutoTurns: z.number().int().min(0).max(100).default(DEFAULT_MISSION_MAX_AUTO_TURNS),
    autoTurnsUsed: z.number().int().min(0).default(0),
    /** 允许派发的下属 L3 Execution Task 总数上限。 */
    maxChildTasks: z.number().int().min(1).max(64).default(DEFAULT_MISSION_MAX_CHILD_TASKS),
    childTasksCreated: z.number().int().min(0).default(0),
    /** 是否允许在 event/trigger 唤醒轮次自动调用派发/推进类变更工具。 */
    autoAdvanceEnabled: z.boolean().default(true),
    /** 长程任务自动过期时间（到期后自动 pause 并通知归属 Bot）。 */
    expiresAt: timestampSchema.optional(),
  })
  .strict()

export type MissionBudget = z.infer<typeof missionBudgetSchema>

export const missionBudgetInputSchema = z
  .object({
    maxAutoTurns: z.number().int().min(0).max(100).optional(),
    maxChildTasks: z.number().int().min(1).max(64).optional(),
    autoAdvanceEnabled: z.boolean().optional(),
    expiresAt: timestampSchema.optional(),
  })
  .strict()

export type MissionBudgetInput = z.infer<typeof missionBudgetInputSchema>

export const missionFinalSummarySchema = z
  .object({
    outcome: z.enum(['succeeded', 'partial', 'cancelled']),
    summary: z.string().min(1).max(4000),
    deliverables: z.array(nonEmptyStringSchema.max(512)).max(32).default([]),
    memoryLessons: z.array(nonEmptyStringSchema.max(500)).max(16).optional(),
    completedAt: timestampSchema,
  })
  .strict()

export type MissionFinalSummary = z.infer<typeof missionFinalSummarySchema>

/** 持久化在 `<chatDir>/mission.json` 的长程编排任务完整账本（完全向后兼容旧结构）。 */
export const missionLedgerSchema = z
  .object({
    schemaVersion: z.literal(1),
    goal: z.string().min(1).max(4000),
    phase: missionPhaseSchema,
    currentMilestoneId: nonEmptyStringSchema.max(64).optional(),
    milestones: z.array(missionMilestoneSchema).max(MAX_MISSION_MILESTONES).default([]),
    /** 确定性多阶段 Stage DAG 定义（存在时由 Broker MissionRunner 0-Token 驱动）。 */
    stages: z.array(missionStageSchema).max(MAX_MISSION_STAGES).optional(),
    /** 可选需求追踪矩阵（RTM）：非空时建单/改图强制静态认领并在 __verify__ 启用 0-Token Fail-Closed 门禁。 */
    acceptanceCriteria: z
      .array(missionAcceptanceCriterionSchema)
      .max(MAX_MISSION_ACCEPTANCE_CRITERIA)
      .optional(),
    /** Mission 级默认 PR 交付策略覆盖（单阶段可再次覆盖；未设置时继承项目默认）。 */
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    /** Mission 级默认非 Git copy 自动受控回写开关（单阶段可覆盖；未设置时继承项目默认）。 */
    autoApplyCopy: z.boolean().optional(),
    /** Mission 级自动测试验收策略（默认 auto，支持 skip/depth/onFail/maxFixRounds）。 */
    verificationPolicy: missionVerificationPolicySchema.optional(),
    /** 单阶段连续失败熔断阈值（默认 2，达到后自动暂停 Mission）。 */
    maxStageFailures: z.number().int().min(1).max(10).optional(),
    /** 熔断暂停或人工暂停的详细原因。 */
    pausedReason: z.string().max(1000).optional(),
    /** 可选归属 Bot ID，用于暂停/完成时定向通知。 */
    ownerBotId: nonEmptyStringSchema.max(128).optional(),
    /** 若由 Plan Task 提议并托管，记录来源 Plan Task chatId。 */
    ownerPlanChatId: opaqueIdSchema.optional(),
    /** 授权允许派发子任务的项目路径白名单（须为归属 Bot 领地子集）。 */
    scopeProjects: z.array(filePathSchema).max(64).optional(),
    budget: missionBudgetSchema,
    waitingReason: z.string().max(300).optional(),
    finalSummary: missionFinalSummarySchema.optional(),
    updatedAt: timestampSchema,
  })
  .strict()

export type MissionLedger = z.infer<typeof missionLedgerSchema>

/** 投影到 `ChatSummary` / `HostAgentTaskDigest` 的轻量进度摘要。 */
export const missionProgressSchema = z
  .object({
    phase: missionPhaseSchema,
    doneMilestones: z.number().int().nonnegative(),
    totalMilestones: z.number().int().nonnegative(),
    activeChildCount: z.number().int().nonnegative(),
    waitingReason: z.string().max(300).optional(),
    autoAdvanceEnabled: z.boolean(),
    doneStages: z.number().int().nonnegative().optional(),
    totalStages: z.number().int().nonnegative().optional(),
    runningStages: z.number().int().nonnegative().optional(),
    failedStages: z.number().int().nonnegative().optional(),
    pausedStages: z.number().int().nonnegative().optional(),
    currentStageIds: z.array(nonEmptyStringSchema.max(64)).max(MAX_MISSION_STAGES).optional(),
  })
  .strict()

export type MissionProgress = z.infer<typeof missionProgressSchema>

/** 判断单个阶段是否已达到可推进下游的终态。 */
export function isMissionStageSatisfied(stage: Pick<MissionStage, 'status'>): boolean {
  return stage.status === 'merged' || stage.status === 'completed' || stage.status === 'skipped'
}

/** 判定 Mission 轻量进度是否处于非阻塞的自动推进运行态。 */
export function isMissionProgressRunning(mp: MissionProgress | undefined): boolean {
  if (mp === undefined) return false
  if (
    mp.phase === 'paused' ||
    mp.phase === 'waiting_decision' ||
    mp.phase === 'completed' ||
    mp.phase === 'cancelled'
  ) {
    return false
  }
  return mp.phase === 'running' || mp.phase === 'waiting_trigger' || (mp.runningStages ?? 0) > 0
}

/** 找出所有处于 pending 且上游依赖全部满足的就绪阶段（支持串行、并行扇出与扇入汇聚）。 */
export function findReadyMissionStages(stages: readonly MissionStage[]): MissionStage[] {
  const byId = new Map<string, MissionStage>()
  for (const stage of stages) byId.set(stage.id, stage)
  return stages.filter(stage => {
    if (stage.status !== 'pending') return false
    return stage.dependsOn.every(depId => {
      const dep = byId.get(depId)
      return dep !== undefined && isMissionStageSatisfied(dep)
    })
  })
}

/** 从完整 `MissionLedger` 与活跃子任务数计算轻量进度摘要。 */
export function buildMissionProgress(
  ledger: MissionLedger,
  activeChildCount = 0,
): MissionProgress {
  let doneMilestones = 0
  for (const m of ledger.milestones) {
    if (m.status === 'done' || m.status === 'skipped') {
      doneMilestones += 1
    }
  }
  const stages = ledger.stages
  let stageAgg:
    | Pick<
        MissionProgress,
        | 'doneStages'
        | 'totalStages'
        | 'runningStages'
        | 'failedStages'
        | 'pausedStages'
        | 'currentStageIds'
      >
    | undefined
  if (stages !== undefined && stages.length > 0) {
    let doneStages = 0
    let runningStages = 0
    let failedStages = 0
    let pausedStages = 0
    const currentStageIds: string[] = []
    for (const s of stages) {
      if (isMissionStageSatisfied(s)) {
        doneStages += 1
      } else if (s.status === 'running' || s.status === 'pr_open') {
        runningStages += 1
        currentStageIds.push(s.id)
      } else if (s.status === 'failed') {
        failedStages += 1
      } else if (s.status === 'paused') {
        pausedStages += 1
      }
    }
    stageAgg = {
      doneStages,
      totalStages: stages.length,
      runningStages,
      failedStages,
      pausedStages,
      ...(currentStageIds.length > 0 ? { currentStageIds } : {}),
    }
  }
  return {
    phase: ledger.phase,
    doneMilestones,
    totalMilestones: ledger.milestones.length,
    activeChildCount: Math.max(0, Math.floor(activeChildCount)),
    ...(ledger.waitingReason !== undefined ? { waitingReason: ledger.waitingReason } : {}),
    autoAdvanceEnabled: ledger.budget.autoAdvanceEnabled,
    ...(stageAgg ?? {}),
  }
}
