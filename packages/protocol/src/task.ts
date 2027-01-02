import { z } from 'zod'
import { subscriptionAccountIdSchema } from './agentConfigSchemas/accounts.js'

import { filePathSchema, nonEmptyStringSchema, opaqueIdSchema, sourceTrustSchema } from './common.js'
import { MAX_CHAT_TEXT_CHARS } from './constants.js'
import { GIT_TASKS_V1_OPS } from './git.js'
import {
  chatArchiveReasonSchema,
  chatAttachmentSchema,
  chatClientProtoSchema,
  chatEngineSchema,
  chatIdSchema,
  chatModeSchema,
  validateChatEngineMode,
} from './chatSchemas/primitives.js'
import { validateChatSendBody } from './chatSchemas/rpcCore.js'
import { chatMentionSchema } from './chatSchemas/rpcV3.js'
import {
  flowStagingDraftSchema,
  stagingDraftEditSchema,
} from './flow.js'
import { taskOrchestratorRefSchema } from './hostAgentShared.js'
import { missionBudgetInputSchema, missionPhaseSchema, taskKindSchema } from './mission.js'
import { taskDeliveryOverrideSchema, taskTriggerOriginSchema } from './scmStatus.js'
import {
  TASK_DELIVERY_MODES,
  TASK_FINDING_SEVERITIES,
  TASK_INTENTS,
  TASK_RECYCLE_POLICIES,
  chatTaskWorkspaceSchema,
  deriveDefaultRecyclePolicy,
  deriveTaskDeliveryMode,
  taskBlueprintRefSchema,
  taskCreateWorkspaceModeSchema,
  taskDeliveryModeSchema,
  taskEmptyRepoStrategySchema,
  taskFindingMetaSchema,
  taskFindingSeveritySchema,
  taskIntentSchema,
  taskLocalMergeStrategySchema,
  taskRecyclePolicySchema,
  type TaskBlueprintRef,
  type TaskDeliveryMode,
  type TaskFindingMeta,
  type TaskFindingSeverity,
  type TaskIntent,
  type TaskRecyclePolicy,
} from './taskWorkspacePrimitives.js'

export {
  TASK_DELIVERY_MODES,
  TASK_FINDING_SEVERITIES,
  TASK_INTENTS,
  TASK_RECYCLE_POLICIES,
  deriveDefaultRecyclePolicy,
  deriveTaskDeliveryMode,
  taskBlueprintRefSchema,
  taskDeliveryModeSchema,
  taskFindingMetaSchema,
  taskFindingSeveritySchema,
  taskIntentSchema,
  taskRecyclePolicySchema,
  type TaskBlueprintRef,
  type TaskDeliveryMode,
  type TaskFindingMeta,
  type TaskFindingSeverity,
  type TaskIntent,
  type TaskRecyclePolicy,
}

export const TASK_SETUP_STAGE_IDS = ['fetch', 'checkout', 'files', 'setup-script', 'agent'] as const

export const taskSetupStageIdSchema = z.enum(TASK_SETUP_STAGE_IDS)

export type TaskSetupStageId = z.infer<typeof taskSetupStageIdSchema>

export const TASK_SETUP_STAGE_STATUSES = [
  'pending',
  'running',
  'done',
  'skipped',
  'warning',
  'failed',
] as const

export const taskSetupStageStatusSchema = z.enum(TASK_SETUP_STAGE_STATUSES)

export type TaskSetupStageStatus = z.infer<typeof taskSetupStageStatusSchema>

export const TASK_SETUP_PHASES = ['running', 'done', 'failed', 'cancelled'] as const

export const taskSetupPhaseSchema = z.enum(TASK_SETUP_PHASES)

export type TaskSetupPhase = z.infer<typeof taskSetupPhaseSchema>

export const taskSetupStageSchema = z
  .object({
    id: taskSetupStageIdSchema,
    status: taskSetupStageStatusSchema,
    detail: z.string().max(1000).optional(),
    tail: z.array(z.string().max(1000)).max(20).optional(),
  })
  .strict()

export type TaskSetupStage = z.infer<typeof taskSetupStageSchema>

export const taskSetupProgressBodySchema = z
  .object({
    opId: opaqueIdSchema,
    chatId: chatIdSchema.optional(),
    phase: taskSetupPhaseSchema,
    stages: z.array(taskSetupStageSchema).max(10),
    branch: nonEmptyStringSchema.optional(),
    worktreePath: filePathSchema.optional(),
    error: z.string().max(4000).optional(),
  })
  .strict()

export type TaskSetupProgressBody = z.infer<typeof taskSetupProgressBodySchema>

export const taskInitialInputSchema = z
  .object({
    clientMessageId: nonEmptyStringSchema.max(128),
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
    attachments: z.array(chatAttachmentSchema).max(32).optional(),
    mentions: z.array(chatMentionSchema).max(64).optional(),
  })
  .strict()
  .superRefine(validateChatSendBody)

export type TaskInitialInput = z.infer<typeof taskInitialInputSchema>

/** 纯 ZodObject 形状，供 uiBodies extend({ deviceId }).omit({ clientProto }) 复用。 */
export const taskCreateBodyObjectSchema = z
  .object({
    opId: opaqueIdSchema,
    projectPath: filePathSchema,
    engine: chatEngineSchema,
    mode: chatModeSchema.optional(),
    /** tasks.v2：在 inplace / copy / auto 模式下可省略；worktree 模式下由入参或后端自动推导。 */
    baseRef: nonEmptyStringSchema.optional(),
    branch: nonEmptyStringSchema.optional(),
    fetchRemote: z.boolean().optional(),
    /** 只读 detached worktree 启用严格 fetch（fetch 失败直接报错，禁止静默降级为陈旧本地 ref）。 */
    strictFetch: z.boolean().optional(),
    setupCommand: z.string().max(2000).optional(),
    copyPatterns: z.array(nonEmptyStringSchema).max(128).optional(),
    /** tasks.v2：工作区隔离载体模式，缺省 auto（按项目 VCS 自动选择）。 */
    workspaceMode: taskCreateWorkspaceModeSchema.optional(),
    /** 长程编排任务类型（execution | orchestrator）；缺省视为 execution。 */
    taskKind: taskKindSchema.optional(),
    /** orchestrator 任务的目标描述（缺省取 title 或 initialInput.text）。 */
    missionGoal: z.string().min(1).max(4000).optional(),
    /** orchestrator 任务允许派发子任务的项目路径白名单。 */
    missionScopeProjects: z.array(filePathSchema).max(64).optional(),
    /** orchestrator 任务的受控自治预算覆盖项。 */
    missionBudget: missionBudgetInputSchema.optional(),
    /** orchestrator 任务的初始标题。 */
    title: z.string().max(200).optional(),
    /** tasks.v2：空 Git 仓（0 commit）时的处理策略。 */
    emptyRepoStrategy: taskEmptyRepoStrategySchema.optional(),
    /** tasks.v2：inplace 模式下显式跳过独占写租约并发运行。 */
    allowSharedInplace: z.boolean().optional(),
    /** tasks.v2：只读任务标记（不申请独占写租约）。 */
    readonly: z.boolean().optional(),
    /** 标记该会话由 Cron Scout 调度创建（运行时不挂载 starhive-tasks MCP）。 */
    cronScout: z.boolean().optional(),
    /** Cron 任务产出模式（plan / report_only 巡检类任务支持静置宽限期后 0-Token 自动安全回收）。 */
    cronActionMode: z.enum(['plan', 'report_only', 'task']).optional(),
    /** 纯本地 Git Worktree 任务是否开启受控自动本地合并（允许后台事件 Turn 合入并归档）。 */
    autoMergeLocal: z.boolean().optional(),
    /** 受控自动本地合并策略（默认 ff-only）。 */
    autoMergeLocalStrategy: taskLocalMergeStrategySchema.optional(),
    /** 非 Git copy 隔离模式是否开启受控自动回写主目录（默认 false，即人工确认）。 */
    autoApplyCopy: z.boolean().optional(),
    /** 单任务级 PR 交付策略覆写（优先于项目级 ProjectDeliveryDefaults）。 */
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    /** 任务触发来源（缺省 local；仅 external 来源在 PR 创建时触发高危路径审批/Draft 降级）。 */
    triggerOrigin: taskTriggerOriginSchema.optional(),
    /** 任务意图阶段（execute | plan | explore | ops，缺省 execute；与交付策略正交解耦）。 */
    taskIntent: taskIntentSchema.optional(),
    /** 任务回收策略（缺省按 taskIntent 推导）。 */
    recyclePolicy: taskRecyclePolicySchema.optional(),
    /** 巡检/遥测 Finding 治理元数据（指纹去重、频次与证据追踪）。 */
    findingMeta: taskFindingMetaSchema.optional(),
    /** 二次派发补修/后续任务的蓝图防忘引用（Broker 解析并在首轮 Prompt 头部注入 ≤400 字只读提示块）。 */
    blueprintRef: taskBlueprintRefSchema.optional(),
    /** 来源信任级别（trusted / untrusted）；untrusted 或携带 taintSources 时强制锁定只读 Plan。 */
    sourceTrust: sourceTrustSchema.optional(),
    /** 外部污点来源列表（非空时强制锁定只读 Plan）。 */
    taintSources: z.array(nonEmptyStringSchema.max(256)).max(50).optional(),
    /** 外部公开写回草稿列表（需经人工 task.executeStagingDrafts 确认后外发）。 */
    stagingDrafts: z.array(flowStagingDraftSchema).max(20).optional(),
    /** 任务归属总控元信息（由 Bot / 跨设备调用方在 task.create 时原子写入，消除启动竞态）。 */
    orchestrator: taskOrchestratorRefSchema.optional(),
    /** 可选：首选或指定订阅账号 ID（仅 agy / codex 订阅模式生效）。 */
    accountId: subscriptionAccountIdSchema.optional(),
    /** 可选：是否锁定指定订阅账号（为 true 时禁止自动故障转移切号）。 */
    accountPinned: z.boolean().optional(),
    initialInput: taskInitialInputSchema.optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const taskCreateBodySchema = taskCreateBodyObjectSchema.superRefine(validateChatEngineMode)

export type TaskCreateBody = z.infer<typeof taskCreateBodySchema>

export const taskCreateWorktreeSchema = z
  .object({
    path: filePathSchema,
    branch: nonEmptyStringSchema,
    baseBranch: nonEmptyStringSchema,
    detached: z.boolean().optional(),
    headSha: nonEmptyStringSchema.optional(),
  })
  .strict()

export const taskCreateResponseSchema = z
  .object({
    chatId: chatIdSchema,
    /** worktree 模式下必填；inplace / copy 模式下省略。 */
    worktree: taskCreateWorktreeSchema.optional(),
    /** tasks.v2：Task 统一工作区信息。 */
    workspace: chatTaskWorkspaceSchema.optional(),
    /** 实际审查/创建的基点 commit SHA（透出给 Flow / Bot 调用方）。 */
    baseCommitSha: nonEmptyStringSchema.optional(),
  })
  .strict()

export type TaskCreateResponse = z.infer<typeof taskCreateResponseSchema>

export const taskCancelSetupBodySchema = z
  .object({
    opId: opaqueIdSchema,
  })
  .strict()

export type TaskCancelSetupBody = z.infer<typeof taskCancelSetupBodySchema>

export const taskCancelSetupResponseSchema = z
  .object({
    cancelled: z.boolean(),
  })
  .strict()

export type TaskCancelSetupResponse = z.infer<typeof taskCancelSetupResponseSchema>

export const taskArchiveBodySchema = z
  .object({
    chatId: chatIdSchema,
    force: z.boolean().optional(),
    /** 是否在归档父 Task 时自动级联回收未归档关联 Subtask（缺省 true）。 */
    archiveSubtasks: z.boolean().optional(),
    /** 当关联 Subtask 存在未合并改动或仍在运行时，是否允许强制停止并回收。 */
    forceSubtasks: z.boolean().optional(),
    /** 归档 orchestrator 任务时是否级联归档未归档的下属 L3 Execution Task（缺省 false）。 */
    archiveChildren: z.boolean().optional(),
    /** 级联归档下属 L3 Execution Task 时是否强制放弃未合并改动。 */
    forceChildren: z.boolean().optional(),
    /** 归档 orchestrator 任务时是否同步安全联动归档来源 Plan Task（缺省对非强删安全启用，传 false 仅归档 Mission）。 */
    archiveOwnerPlan: z.boolean().optional(),
    /** tasks.v2：纯本地 Git 归档时仅删除 worktree 与归档对话，保留本地分支。 */
    keepBranch: z.boolean().optional(),
    /** tasks.v2：非 Git inplace 放弃归档时是否按 Pre-edit Backup 回滚本次改动。 */
    rollbackChanges: z.boolean().optional(),
    /** 归档携带 findingMeta.fingerprint 的任务时，是否将其写入永久忽略指纹表。 */
    dismissFindingPermanently: z.boolean().optional(),
    /** 可选：永久忽略 Finding 的驳回理由。 */
    dismissFindingReason: z.string().max(2000).optional(),
    /** 归档触发来源（user 手动归档 / event 自动回收；inplace 自动回收时触发 24h 快照保留）。 */
    origin: z.enum(['user', 'event']).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type TaskArchiveBody = z.infer<typeof taskArchiveBodySchema>

export const taskMergeGateBlockNotMergedSchema = z
  .object({
    reason: z.literal('not_merged'),
    branch: nonEmptyStringSchema,
    baseBranch: nonEmptyStringSchema,
    dirtyFiles: z.number().int().nonnegative(),
    unpushedCommits: z.number().int().nonnegative(),
    /** tasks.v2：仓库是否配置了远端；false 时 UI 展示本地未合入提示而非未推送提交。 */
    hasRemote: z.boolean().optional(),
    /** tasks.v2：相对本地 baseBranch 的未合入提交数。 */
    aheadOfBase: z.number().int().nonnegative().optional(),
    prState: z.enum(['open', 'merged', 'closed']).optional(),
    prUrl: nonEmptyStringSchema.max(2048).optional(),
    ciState: z.enum(['none', 'pending', 'running', 'passed', 'failed', 'cancelled']).optional(),
  })
  .strict()

export const taskMergeGateBlockActiveRunningSchema = z
  .object({
    reason: z.literal('active_running'),
    turnState: nonEmptyStringSchema.max(32),
    pendingApprovals: z.number().int().nonnegative(),
  })
  .strict()

export const taskMergeGateBlockUnappliedCopySchema = z
  .object({
    reason: z.literal('unapplied_copy'),
    changedFiles: z.number().int().nonnegative(),
  })
  .strict()

export const taskMergeGateBlockActiveChildrenSchema = z
  .object({
    reason: z.literal('active_children'),
    activeChildIds: z.array(chatIdSchema).min(1).max(64),
  })
  .strict()

export const taskMergeGateBlockActiveMissionSchema = z
  .object({
    reason: z.literal('active_mission'),
    missionChatId: chatIdSchema,
    missionPhase: missionPhaseSchema,
    message: z.string().max(400).optional(),
  })
  .strict()

export const taskMergeGateBlockSchema = z.discriminatedUnion('reason', [
  taskMergeGateBlockNotMergedSchema,
  taskMergeGateBlockActiveRunningSchema,
  taskMergeGateBlockUnappliedCopySchema,
  taskMergeGateBlockActiveChildrenSchema,
  taskMergeGateBlockActiveMissionSchema,
])

export type TaskMergeGateBlock = z.infer<typeof taskMergeGateBlockSchema>

export const taskArchiveCleanupSchema = z
  .object({
    worktreeRemoved: z.boolean(),
    branchDeleted: z.boolean(),
    terminalsKilled: z.number().int().nonnegative(),
    sharedByOthers: z.boolean(),
    leaseReleased: z.boolean().optional(),
    copyRemoved: z.boolean().optional(),
    rolledBackFiles: z.number().int().nonnegative().optional(),
    branchKept: z.boolean().optional(),
  })
  .strict()

export type TaskArchiveCleanup = z.infer<typeof taskArchiveCleanupSchema>

export const taskArchiveResponseSchema = z.union([
  z
    .object({
      archived: z.literal(true),
      reason: chatArchiveReasonSchema,
      cleanup: taskArchiveCleanupSchema,
      /** 归档 orchestrator 任务时若同步联动归档了来源 Plan Task，返回其 chatId。 */
      archivedOwnerPlanChatId: chatIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      archived: z.literal(false),
      blocked: taskMergeGateBlockSchema,
    })
    .strict(),
])

export type TaskArchiveResponse = z.infer<typeof taskArchiveResponseSchema>

export const taskSetIntentBodySchema = z
  .object({
    chatId: chatIdSchema,
    taskIntent: taskIntentSchema,
    /** 可选附带指令；热切时随生效策略提示一并下发给运行中的任务（免重启）。 */
    message: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    /** 热切消息投递方式（缺省 queue）。 */
    delivery: z.enum(['queue', 'steer', 'interrupt']).optional(),
    /** 是否来自人工显式操作；对携带外部 Taint 的任务仅 true 时放行，缺省或 false 一律拒绝切出只读/Plan。 */
    humanConfirmed: z.boolean().optional(),
    /** 默认 false；仅在显式允许留在 Git 主目录原地执行时放行。 */
    allowInplaceExecute: z.boolean().optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type TaskSetIntentBody = z.infer<typeof taskSetIntentBodySchema>

export const taskSetIntentResponseSchema = z
  .object({
    chatId: chatIdSchema,
    previousIntent: taskIntentSchema,
    taskIntent: taskIntentSchema,
    effectiveDeliveryMode: z.enum(['autopilot', 'prompt', 'manual', 'none']),
    notified: z.boolean().optional(),
  })
  .strict()

export type TaskSetIntentResponse = z.infer<typeof taskSetIntentResponseSchema>

export const taskSetRecyclePolicyBodySchema = z
  .object({
    chatId: chatIdSchema,
    recyclePolicy: taskRecyclePolicySchema,
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type TaskSetRecyclePolicyBody = z.infer<typeof taskSetRecyclePolicyBodySchema>

export const taskSetRecyclePolicyResponseSchema = z
  .object({
    chatId: chatIdSchema,
    previousRecyclePolicy: taskRecyclePolicySchema.optional(),
    recyclePolicy: taskRecyclePolicySchema,
  })
  .strict()

export type TaskSetRecyclePolicyResponse = z.infer<typeof taskSetRecyclePolicyResponseSchema>

export const TASK_PROMOTE_TARGET_MODES = ['worktree', 'copy', 'inplace-write'] as const

export const taskPromoteTargetModeSchema = z.enum(TASK_PROMOTE_TARGET_MODES)

export type TaskPromoteTargetMode = z.infer<typeof taskPromoteTargetModeSchema>

export const TASK_PROMOTE_UNCOMMITTED_STRATEGIES = ['none', 'patch'] as const

export const taskPromoteUncommittedStrategySchema = z.enum(TASK_PROMOTE_UNCOMMITTED_STRATEGIES)

export type TaskPromoteUncommittedStrategy = z.infer<typeof taskPromoteUncommittedStrategySchema>

export const taskPromoteWorkspaceBodySchema = z
  .object({
    chatId: chatIdSchema,
    requestId: opaqueIdSchema.optional(),
    targetMode: taskPromoteTargetModeSchema,
    baseRef: nonEmptyStringSchema.optional(),
    branch: nonEmptyStringSchema.optional(),
    fetchRemote: z.boolean().optional(),
    copyPatterns: z.array(nonEmptyStringSchema).max(128).optional(),
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    carryUncommitted: taskPromoteUncommittedStrategySchema.optional(),
    /** 供 Bot / 调用方注入的已拍板方案与约束，置顶写入交接包。 */
    handoffNotes: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    message: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    /** 是否来自人工显式操作；对携带外部 Taint 的任务仅 true 时放行，缺省或 false 一律拒绝晋升。 */
    humanConfirmed: z.boolean().optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type TaskPromoteWorkspaceBody = z.infer<typeof taskPromoteWorkspaceBodySchema>

export const taskPromoteWorkspaceBlockedDirtySchema = z
  .object({
    reason: z.literal('dirty_workspace'),
    dirtyFiles: z.number().int().positive(),
    samplePaths: z.array(filePathSchema).max(20).optional(),
    message: z.string().max(1000).optional(),
  })
  .strict()

export type TaskPromoteWorkspaceBlockedDirty = z.infer<
  typeof taskPromoteWorkspaceBlockedDirtySchema
>

export const taskPromoteWorkspaceResponseSchema = z.discriminatedUnion('promoted', [
  z
    .object({
      promoted: z.literal(true),
      chatId: chatIdSchema,
      worktree: taskCreateWorktreeSchema.optional(),
      workspace: chatTaskWorkspaceSchema,
      taskIntent: taskIntentSchema,
      deliveryMode: taskDeliveryModeSchema,
      effectiveDeliveryMode: z.enum(['autopilot', 'prompt', 'manual', 'none']),
      carriedUncommitted: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      promoted: z.literal(false),
      chatId: chatIdSchema,
      blocked: taskPromoteWorkspaceBlockedDirtySchema,
    })
    .strict(),
])

export type TaskPromoteWorkspaceResponse = z.infer<typeof taskPromoteWorkspaceResponseSchema>

export const taskRespondPromotionBodySchema = z
  .object({
    chatId: chatIdSchema,
    requestId: opaqueIdSchema,
    action: z.enum(['dismiss', 'reject']),
    note: z.string().max(2000).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type TaskRespondPromotionBody = z.infer<typeof taskRespondPromotionBodySchema>

export const taskRespondPromotionResponseSchema = z
  .object({
    responded: z.literal(true),
    chatId: chatIdSchema,
    requestId: opaqueIdSchema,
    action: z.enum(['dismiss', 'reject']),
    forwarded: z.boolean().optional(),
  })
  .strict()

export type TaskRespondPromotionResponse = z.infer<typeof taskRespondPromotionResponseSchema>

export const TASK_REOPEN_RECYCLE_POLICIES = ['manual', 'on_idle_grace'] as const

export const taskReopenRecyclePolicySchema = z.enum(TASK_REOPEN_RECYCLE_POLICIES)

export type TaskReopenRecyclePolicy = z.infer<typeof taskReopenRecyclePolicySchema>

export const taskReopenBodySchema = z
  .object({
    chatId: chatIdSchema,
    /** 恢复后的自动回收策略；缺省为 manual，防止刚恢复又被倒计时回收。 */
    recyclePolicy: taskReopenRecyclePolicySchema.optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type TaskReopenBody = z.infer<typeof taskReopenBodySchema>

export const taskReopenResponseSchema = z
  .object({
    reopened: z.literal(true),
    chatId: chatIdSchema,
    recyclePolicy: taskRecyclePolicySchema,
    /** 幂等提示：任务原本就处于活跃（未归档且未关闭）状态。 */
    alreadyActive: z.boolean().optional(),
  })
  .strict()

export type TaskReopenResponse = z.infer<typeof taskReopenResponseSchema>

export const taskExecuteStagingDraftsBodySchema = z
  .object({
    chatId: chatIdSchema,
    approvedDraftIds: z.array(nonEmptyStringSchema.max(64)).max(20),
    editedDrafts: z.array(stagingDraftEditSchema).max(20).optional(),
    /** 可选：丢弃未勾选草稿（标记为 discarded）。 */
    discardDraftIds: z.array(nonEmptyStringSchema.max(64)).max(20).optional(),
    /** 强安全约束：必须由人工显式确认（true）才允许执行外部写回。 */
    humanConfirmed: z.literal(true),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type TaskExecuteStagingDraftsBody = z.infer<typeof taskExecuteStagingDraftsBodySchema>

export const taskExecuteStagingDraftsResponseSchema = z
  .object({
    chatId: chatIdSchema,
    stagingDrafts: z.array(flowStagingDraftSchema).max(20),
    sentCount: z.number().int().nonnegative(),
    discardedCount: z.number().int().nonnegative().optional(),
  })
  .strict()

export type TaskExecuteStagingDraftsResponse = z.infer<typeof taskExecuteStagingDraftsResponseSchema>

/** 仅在协商 tasks.v1 后才可收发的 op/evt 集合。 */
export const TASKS_V1_ONLY_OPS = [
  'task.create',
  'task.cancelSetup',
  'task.archive',
  'task.reopen',
  'task.setIntent',
  'task.setRecyclePolicy',
  'task.promoteWorkspace',
  'task.respondPromotion',
  'task.executeStagingDrafts',
  'task.setupProgress',
  ...GIT_TASKS_V1_OPS,
] as const

const TASKS_V1_ONLY_OP_SET: ReadonlySet<string> = new Set(TASKS_V1_ONLY_OPS)

export function isTasksV1OnlyOp(op: string): boolean {
  return TASKS_V1_ONLY_OP_SET.has(op)
}

/** git.diffBase 是否使用了 tasks.v1 新增的 MERGE_BASE / baseRef。 */
export function isTasksV1DiffBaseBody(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false
  const record = body as Record<string, unknown>
  return record.ref === 'MERGE_BASE' || 'baseRef' in record
}
