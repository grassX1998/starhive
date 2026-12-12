import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  timestampSchema,
} from './common.js'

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

export const MISSION_MILESTONE_STATUSES = [
  'pending',
  'in_progress',
  'done',
  'failed',
  'skipped',
] as const

export const missionMilestoneStatusSchema = z.enum(MISSION_MILESTONE_STATUSES)

export type MissionMilestoneStatus = z.infer<typeof missionMilestoneStatusSchema>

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
export const MAX_MISSION_MILESTONES = 32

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

/** 持久化在 `<chatDir>/mission.json` 的长程编排任务完整账本。 */
export const missionLedgerSchema = z
  .object({
    schemaVersion: z.literal(1),
    goal: z.string().min(1).max(4000),
    phase: missionPhaseSchema,
    currentMilestoneId: nonEmptyStringSchema.max(64).optional(),
    milestones: z.array(missionMilestoneSchema).max(MAX_MISSION_MILESTONES).default([]),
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
  })
  .strict()

export type MissionProgress = z.infer<typeof missionProgressSchema>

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
  return {
    phase: ledger.phase,
    doneMilestones,
    totalMilestones: ledger.milestones.length,
    activeChildCount: Math.max(0, Math.floor(activeChildCount)),
    ...(ledger.waitingReason !== undefined ? { waitingReason: ledger.waitingReason } : {}),
    autoAdvanceEnabled: ledger.budget.autoAdvanceEnabled,
  }
}
