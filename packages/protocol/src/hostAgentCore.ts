import { z } from 'zod'

import { modelProtocolSchema } from './agentConfigSchemas/model.js'
import { botIdeaItemSchema, BOT_IDEAS_MAX_ITEMS } from './botIdeas.js'
import { chatQuestionSchema } from './chatSchemas/events.js'
import {
  chatApprovalChoicesSchema,
  chatAttachmentSchema,
  chatInteractionRequestKindSchema,
  chatStallLevelSchema,
} from './chatSchemas/primitives.js'
import { filePathSchema, nonEmptyStringSchema, opaqueIdSchema, timestampSchema } from './common.js'
import { MAX_CHAT_IMAGES_PER_MESSAGE } from './constants.js'
import { engineNameSchema } from './engines.js'
import { scenarioFlowSchema } from './flow.js'
import { hostAgentReplyContextSchema, hostAgentTaskConfirmationSchema, hostAgentTaskRefSchema } from './hostAgentConfirmations.js'
import { hostAgentQueueItemsSchema } from './hostAgentQueue.js'
import { hostAgentDeviceOverviewSchema, taskOrchestratorRefSchema } from './hostAgentShared.js'
import { isMissionProgressRunning, missionProgressSchema, taskKindSchema } from './mission.js'
import { taskTriggerRecordSchema } from './taskTrigger.js'
import {
  inplaceBranchHealthSchema,
  taskDeliveryModeSchema,
  taskIntentSchema,
  taskLocalMergeStrategySchema,
  taskRecyclePolicySchema,
  taskWorkspaceModeSchema,
} from './taskWorkspacePrimitives.js'

export const hostAgentScopeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('project'),
      projectPath: filePathSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('device'),
    })
    .strict(),
])

export type HostAgentScope = z.infer<typeof hostAgentScopeSchema>

export const hostAgentIdSchema = nonEmptyStringSchema.max(128)
export type HostAgentId = z.infer<typeof hostAgentIdSchema>

export const hostAgentModelSelectionSchema = z
  .object({
    providerId: nonEmptyStringSchema.max(64).optional(),
    model: nonEmptyStringSchema.max(200).optional(),
  })
  .strict()

export type HostAgentModelSelection = z.infer<typeof hostAgentModelSelectionSchema>

export const hostAgentModelOptionSchema = z
  .object({
    providerId: nonEmptyStringSchema.max(64),
    providerName: nonEmptyStringSchema.max(128),
    model: nonEmptyStringSchema.max(200),
    label: z.string().max(200).optional(),
    protocol: modelProtocolSchema,
    contextWindow: z.number().int().positive().optional(),
  })
  .strict()

export type HostAgentModelOption = z.infer<typeof hostAgentModelOptionSchema>

export const HOST_AGENT_TURN_STATES = ['idle', 'running', 'error'] as const
export const hostAgentTurnStateSchema = z.enum(HOST_AGENT_TURN_STATES)
export type HostAgentTurnState = z.infer<typeof hostAgentTurnStateSchema>

export const hostAgentTaskDigestSchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    title: z.string().max(200),
    engine: engineNameSchema,
    projectPath: filePathSchema,
    turnState: z.string().max(32),
    /** 当前轮次进入 running 的时间（ISO8601）。 */
    runningSince: timestampSchema.optional(),
    /** 最近一次实质性流式事件时间（ISO8601）。 */
    lastActivityAt: timestampSchema.optional(),
    /** 卡死探测等级（none | warn | critical）。 */
    stallLevel: chatStallLevelSchema.optional(),
    /** 首次进入 warn/critical 卡死态的时间（ISO8601）。 */
    stalledSince: timestampSchema.optional(),
    /** 当前挂起工具名/摘要（截断 ≤ 200 字符）。 */
    activeToolSummary: z.string().max(200).optional(),
    /** 已静音的当前轮次 ID。 */
    stallMutedTurnId: z.string().max(128).optional(),
    /** 当前运行中的子 Agent 数量（hostAgent.v2，未协商旧端按需剥离）。 */
    runningSubagents: z.number().int().nonnegative().optional(),
    /** 当前运行中的后台任务数量（hostAgent.v2，未协商旧端按需剥离）。 */
    runningBgTasks: z.number().int().nonnegative().optional(),
    branch: z.string().max(200).optional(),
    workspaceMode: taskWorkspaceModeSchema.optional(),
    /** inplace Git 任务主目录分支健康诊断快照（用于状态板告警与 baseRef 决策）。 */
    inplaceBranchHealth: inplaceBranchHealthSchema.optional(),
    taskKind: taskKindSchema.optional(),
    taskIntent: taskIntentSchema.optional(),
    recyclePolicy: taskRecyclePolicySchema.optional(),
    deliveryMode: taskDeliveryModeSchema.optional(),
    /** 处于 0-Token 自动归档倒计时时的预计回收时间（ISO8601）。 */
    autoRecycleAt: timestampSchema.optional(),
    /** 操作/只读类任务因安全边界被熔断跳过回收超过 24 小时，需手动处理/归档。 */
    recycleStalled: z.boolean().optional(),
    /** 最近一次熔断跳过回收的原因说明（辅助前端 tooltip 展示）。 */
    recycleBlockedReason: z.string().max(200).optional(),
    /** 若当前 Plan Task 托管了长程 Mission，记录绑定的 Mission chatId。 */
    managedMissionId: opaqueIdSchema.optional(),
    /** 若当前 Mission 由 Plan Task 提议孵化，记录来源 Plan Task chatId。 */
    ownerPlanChatId: opaqueIdSchema.optional(),
    missionProgress: missionProgressSchema.optional(),
    vcsKind: z.enum(['git-remote', 'git-local', 'git-empty', 'non-git']).optional(),
    mergedLocally: z.boolean().optional(),
    /** copy 隔离模式最近一次成功回写主目录的时间戳。 */
    appliedCopyAt: timestampSchema.optional(),
    /** copy 隔离模式当前是否存在尚未回写至主目录的变更文件。 */
    hasUnappliedCopyChanges: z.boolean().optional(),
    prNumber: z.number().int().positive().optional(),
    prState: z.string().max(32).optional(),
    /** 关联 PR 是否处于草稿态（hostAgent.v2，未协商旧端按需剥离）。 */
    prDraft: z.boolean().optional(),
    ciState: z.string().max(32).optional(),
    deliveryPhase: z.string().max(64).optional(),
    /** 是否启用了自动合并（hostAgent.v2，未协商旧端按需剥离）。 */
    autoMerge: z.boolean().optional(),
    /** 纯本地 Git Worktree 任务是否启用受控自动本地合并（hostAgent.v2，未协商旧端按需剥离）。 */
    autoMergeLocal: z.boolean().optional(),
    /** 纯本地 Git 受控自动合并策略（hostAgent.v2，未协商旧端按需剥离）。 */
    autoMergeLocalStrategy: taskLocalMergeStrategySchema.optional(),
    blockedKind: z.enum(['question', 'approval', 'promotion']).optional(),
    blockedSummary: z.string().max(500).optional(),
    /** hostAgent.remote.v1：任务所在设备 ID（本机任务可省略，远端任务必填）。 */
    deviceId: nonEmptyStringSchema.max(128).optional(),
    /** hostAgent.remote.v1：任务所在设备展示名。 */
    deviceHostname: nonEmptyStringSchema.max(200).optional(),
    /** hostAgent.remote.v1：是否为远端追踪任务。 */
    isRemote: z.boolean().optional(),
    /** hostAgent.remote.v1：发起该跨设备任务的主控归属（防伪造）。 */
    orchestrator: taskOrchestratorRefSchema.optional(),
    updatedAt: timestampSchema,
  })
  .strict()

export type HostAgentTaskDigest = z.infer<typeof hostAgentTaskDigestSchema>

/** 判定托管任务摘要当前是否处于非阻塞的活跃运行态（主 Turn / 子代理 / 后台任务 / 运行中的 Mission）。 */
export function isHostAgentTaskRunning(
  task: Pick<HostAgentTaskDigest, 'turnState' | 'blockedKind' | 'runningSubagents' | 'runningBgTasks' | 'taskKind' | 'missionProgress'>,
): boolean {
  if (task.blockedKind !== undefined) return false
  if (task.taskKind === 'orchestrator' || task.missionProgress !== undefined) {
    return isMissionProgressRunning(task.missionProgress)
  }
  return task.turnState === 'running' || (task.runningSubagents ?? 0) > 0 || (task.runningBgTasks ?? 0) > 0
}

/** 统计状态板活跃任务中当前处于非阻塞运行态的任务数。 */
export function countRunningHostAgentTasks(
  tasks: readonly Pick<HostAgentTaskDigest, 'turnState' | 'blockedKind' | 'runningSubagents' | 'runningBgTasks' | 'taskKind' | 'missionProgress'>[],
): number {
  let count = 0
  for (const task of tasks) {
    if (isHostAgentTaskRunning(task)) count += 1
  }
  return count
}

export const hostAgentQuestionOptionSchema = z
  .object({
    label: z.string().max(500),
    value: z.string().max(500),
  })
  .strict()

export const hostAgentPendingDecisionSchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    taskTitle: z.string().max(200),
    projectPath: filePathSchema,
    branch: z.string().max(200).optional(),
    kind: z.enum(['question', 'approval', 'promotion']),
    requestId: nonEmptyStringSchema.max(128),
    summary: z.string().max(2000),
    options: z.array(z.string().max(500)).max(16).optional(),
    questionKey: nonEmptyStringSchema.max(128).optional(),
    questionOptions: z.array(hostAgentQuestionOptionSchema).max(16).optional(),
    allowOther: z.boolean().optional(),
    multiQuestion: z.boolean().optional(),
    questions: z.array(chatQuestionSchema).min(1).max(4).optional(),
    approvalKind: chatInteractionRequestKindSchema.optional(),
    tool: nonEmptyStringSchema.max(128).optional(),
    command: z.string().max(4000).optional(),
    target: filePathSchema.optional(),
    choices: chatApprovalChoicesSchema.optional(),
    promotionTargetMode: z.enum(['worktree', 'copy', 'inplace-write']).optional(),
    promotionBaseRef: nonEmptyStringSchema.max(200).optional(),
    promotionBranch: nonEmptyStringSchema.max(200).optional(),
    promotionSuggestedMessage: z.string().max(2000).optional(),
    /** hostAgent.remote.v1：决策所属设备 ID。 */
    deviceId: nonEmptyStringSchema.max(128).optional(),
    /** hostAgent.remote.v1：决策所属设备展示名。 */
    deviceHostname: nonEmptyStringSchema.max(200).optional(),
    /** hostAgent.remote.v1：是否来自远端节点。 */
    isRemote: z.boolean().optional(),
    /** 若决策来自挂靠在 L2 Orchestrator 下的 L3 子任务，透传父编排任务坐标。 */
    parentTaskId: nonEmptyStringSchema.max(128).optional(),
    parentTaskTitle: z.string().max(200).optional(),
    createdAt: timestampSchema,
  })
  .strict()

export type HostAgentPendingDecision = z.infer<typeof hostAgentPendingDecisionSchema>

export const hostAgentProjectOverviewSchema = z
  .object({
    projectPath: filePathSchema,
    hostId: hostAgentIdSchema,
    activeTasks: z.number().int().nonnegative(),
    blockedDecisions: z.number().int().nonnegative(),
    unconfirmedTasks: z.number().int().nonnegative().optional(),
    enabledCrons: z.number().int().nonnegative(),
    /** 项目实时 VCS 形态（hostAgent.projectVcs.v1，未协商旧端按需剥离）。 */
    vcsKind: z.enum(['git-remote', 'git-local', 'git-empty', 'non-git']).optional(),
    /** 项目主远端托管平台（hostAgent.projectVcs.v1，未协商旧端按需剥离）。 */
    remoteProvider: z.enum(['github', 'gitlab']).optional(),
    /** 项目主远端仓库标识（owner/repo，hostAgent.projectVcs.v1，未协商旧端按需剥离）。 */
    remoteRepo: z.string().max(200).optional(),
    /** 项目远端是否已绑定可用 SCM 账号（hostAgent.projectVcs.v1，未协商旧端按需剥离）。 */
    scmBound: z.boolean().optional(),
  })
  .strict()

export type HostAgentProjectOverview = z.infer<typeof hostAgentProjectOverviewSchema>

export const hostAgentAutoArchivedTaskSchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    title: z.string().max(200),
    projectPath: filePathSchema,
    archivedAt: timestampSchema,
    summary: z.string().max(400),
    taskIntent: taskIntentSchema.optional(),
    deviceId: nonEmptyStringSchema.max(128).optional(),
    deviceHostname: nonEmptyStringSchema.max(200).optional(),
  })
  .strict()

export type HostAgentAutoArchivedTask = z.infer<typeof hostAgentAutoArchivedTaskSchema>

export const hostAgentStateBoardSchema = z
  .object({
    generatedAt: timestampSchema,
    scope: hostAgentScopeSchema,
    activeTasks: z.array(hostAgentTaskDigestSchema).max(200),
    pendingDecisions: z.array(hostAgentPendingDecisionSchema).max(100),
    pendingTaskConfirmations: z.array(hostAgentTaskConfirmationSchema).max(200).optional(),
    enabledCronsCount: z.number().int().nonnegative(),
    activeTriggersCount: z.number().int().nonnegative().optional(),
    projectOverviews: z.array(hostAgentProjectOverviewSchema).max(200).optional(),
    /** hostAgent.remote.v1：集群在线/离线节点态势摘要（按需透出给设备总控）。 */
    clusterDevices: z.array(hostAgentDeviceOverviewSchema).max(128).optional(),
    /** 最近 24h 内 0-Token 自动安全回收的任务摘要（最多 5 条，仅供右侧回溯，严禁计入活跃计数）。 */
    recentAutoArchived: z.array(hostAgentAutoArchivedTaskSchema).max(5).optional(),
  })
  .strict()

export type HostAgentStateBoard = z.infer<typeof hostAgentStateBoardSchema>

export const hostAgentCompressionStatsSchema = z
  .object({
    estimatedTokens: z.number().int().nonnegative(),
    softBudgetTokens: z.number().int().positive(),
    hardBudgetTokens: z.number().int().positive(),
    compressedSpans: z.number().int().nonnegative(),
    prunedToolResults: z.number().int().nonnegative(),
    archiveDigestCount: z.number().int().nonnegative(),
    memoryBytes: z.number().int().nonnegative(),
    lastCompressedAt: timestampSchema.optional(),
  })
  .strict()

export type HostAgentCompressionStats = z.infer<typeof hostAgentCompressionStatsSchema>

export const hostAgentCacheDiagnosticsSummarySchema = z
  .object({
    hitRatePct: z.number().int().min(0).max(100),
    consecutiveZeroCacheTurns: z.number().int().nonnegative(),
    zeroCacheDegraded: z.boolean(),
    zeroCacheAlertCount: z.number().int().nonnegative(),
    /** 实测 Token 估算校准系数（usage.lastInputTokens / rawEstimatedTokens 的 EMA 平滑值）。 */
    tokenCalibrationRatio: z.number().min(0.5).max(2.5).optional(),
    /** 短间隔（<=5min 热窗）Step-1 Prompt Cache 命中率（百分比）。 */
    shortIntervalStep1HitRatePct: z.number().int().min(0).max(100).optional(),
    /** 后台 Shadow Pre-Summary 原子切换累计命中次数。 */
    shadowSummaryHits: z.number().int().nonnegative().optional(),
    /** 其中通过前缀边界对齐命中的 Shadow Pre-Summary 次数。 */
    shadowSummaryAlignedHits: z.number().int().nonnegative().optional(),
    /** 跨轮单调累计写入前确定性剪枝工具输出次数（不因压缩清理而归零）。 */
    totalPrunedToolResults: z.number().int().nonnegative().optional(),
  })
  .strict()

export type HostAgentCacheDiagnosticsSummary = z.infer<
  typeof hostAgentCacheDiagnosticsSummarySchema
>

export const HOST_AGENT_MESSAGE_ORIGINS = ['user', 'event'] as const
export const hostAgentMessageOriginSchema = z.enum(HOST_AGENT_MESSAGE_ORIGINS)
export type HostAgentMessageOrigin = z.infer<typeof hostAgentMessageOriginSchema>

export const hostAgentReplyPreviewSchema = z
  .object({
    seq: z.number().int().positive(),
    origin: hostAgentMessageOriginSchema,
    text: z.string().max(240),
  })
  .strict()

export type HostAgentReplyPreview = z.infer<typeof hostAgentReplyPreviewSchema>

export const hostAgentLastAssistantReplySchema = z
  .object({
    seq: z.number().int().positive(),
    origin: hostAgentMessageOriginSchema,
    preview: z.string().max(240),
  })
  .strict()

export type HostAgentLastAssistantReply = z.infer<typeof hostAgentLastAssistantReplySchema>

export const hostAgentSummarySchema = z
  .object({
    hostId: hostAgentIdSchema,
    scope: hostAgentScopeSchema,
    title: nonEmptyStringSchema.max(200),
    turnState: hostAgentTurnStateSchema,
    modelSelection: hostAgentModelSelectionSchema,
    resolvedProviderId: nonEmptyStringSchema.max(64).optional(),
    resolvedModel: nonEmptyStringSchema.max(200).optional(),
    activeTasksCount: z.number().int().nonnegative(),
    activeOrchestratorsCount: z.number().int().nonnegative().optional(),
    runningTasksCount: z.number().int().nonnegative().optional(),
    pendingDecisionsCount: z.number().int().nonnegative(),
    unconfirmedTasksCount: z.number().int().nonnegative().optional(),
    enabledCronsCount: z.number().int().nonnegative(),
    /** 标记该设备 Broker 已启用单机单 Host Agent 模式（向后兼容旧节点探测）。 */
    singleHostMode: z.boolean().optional(),
    compression: hostAgentCompressionStatsSchema,
    cacheDiagnostics: hostAgentCacheDiagnosticsSummarySchema.optional(),
    lastSeq: z.number().int().nonnegative(),
    /** 会话上下文软截断起始水位（clear 后置为当时的 lastSeq，前台与 Prompt 仅加载 seq > contextStartSeq）。 */
    contextStartSeq: z.number().int().nonnegative().optional(),
    previewText: z.string().max(240).optional(),
    /** 最近一条助手回复轻量摘要（供后台客户端断线重连 / L0 唤醒对账补发遗漏回复通知）。 */
    lastAssistantReply: hostAgentLastAssistantReplySchema.optional(),
    updatedAt: timestampSchema,
  })
  .strict()

export type HostAgentSummary = z.infer<typeof hostAgentSummarySchema>

export const hostAgentToolCallInfoSchema = z
  .object({
    callId: nonEmptyStringSchema.max(128),
    name: nonEmptyStringSchema.max(64),
    inputJson: z.string().max(16_000),
    outputText: z.string().max(16_000).optional(),
    isError: z.boolean().optional(),
    /** 标记该工具调用为后台唤醒轮（event Turn）L0 自动处理动作。 */
    autoHandled: z.boolean().optional(),
  })
  .strict()

export type HostAgentToolCallInfo = z.infer<typeof hostAgentToolCallInfoSchema>

export const HOST_AGENT_STOP_KINDS = [
  'normal',
  'max_steps',
  'budget_exceeded',
  'loop_broken',
  'max_tokens',
  'empty_fallback',
] as const
export const hostAgentStopKindSchema = z.enum(HOST_AGENT_STOP_KINDS)
export type HostAgentStopKind = z.infer<typeof hostAgentStopKindSchema>

export const hostAgentUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
    /** 本轮累计执行的 LLM 请求步数（多步时用于区分累计消耗与单步上下文）。 */
    steps: z.number().int().positive().optional(),
    /** 本轮末步 LLM 请求的上下文输入 Token 数（含缓存读取）。 */
    lastInputTokens: z.number().int().nonnegative().optional(),
    /** 本轮墙钟总耗时（毫秒）。 */
    durationMs: z.number().int().nonnegative().optional(),
  })
  .strict()

export type HostAgentUsage = z.infer<typeof hostAgentUsageSchema>

export const hostAgentTranscriptEntrySchema = z.discriminatedUnion('kind', [
  z
    .object({
      seq: z.number().int().positive(),
      at: timestampSchema,
      kind: z.literal('user'),
      text: z.string().max(32_000),
      attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_IMAGES_PER_MESSAGE).optional(),
      replyTo: hostAgentReplyContextSchema.optional(),
    })
    .strict(),
  z
    .object({
      seq: z.number().int().positive(),
      at: timestampSchema,
      kind: z.literal('system_event'),
      source: nonEmptyStringSchema.max(64),
      summary: z.string().max(8000),
      projectPath: filePathSchema.optional(),
      chatId: nonEmptyStringSchema.max(64).optional(),
      deviceId: nonEmptyStringSchema.max(128).optional(),
      deviceHostname: nonEmptyStringSchema.max(200).optional(),
    })
    .strict(),
  z
    .object({
      seq: z.number().int().positive(),
      at: timestampSchema,
      kind: z.literal('assistant'),
      text: z.string().max(64_000),
      reasoning: z.string().max(32_000).optional(),
      toolCalls: z.array(hostAgentToolCallInfoSchema).max(128).optional(),
      usage: hostAgentUsageSchema.optional(),
      origin: z.enum(['user', 'event']),
      relatedTasks: z.array(hostAgentTaskRefSchema).max(16).optional(),
      /** 本轮收尾状态（缺省或 normal 表示正常结束；非 normal 供前端温和提示并支持一键继续）。 */
      stopKind: hostAgentStopKindSchema.optional(),
      /** 可选：非 normal 终止原因细分说明（如耗时/有效 Token 预算超限、换参停滞或连续空结果等）。 */
      stopDetail: z.string().max(240).optional(),
    })
    .strict(),
  z
    .object({
      seq: z.number().int().positive(),
      at: timestampSchema,
      kind: z.literal('error'),
      message: z.string().max(4000),
      /** 本轮失败前是否已执行过写操作工具；为 true 时前端隐藏直接重试按钮，避免重复副作用。 */
      sideEffects: z.boolean().optional(),
    })
    .strict(),
])

export type HostAgentTranscriptEntry = z.infer<typeof hostAgentTranscriptEntrySchema>

export const hostAgentStreamEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('turn_start'),
      origin: z.enum(['user', 'event']),
    })
    .strict(),
  z
    .object({
      type: z.literal('text_delta'),
      delta: z.string().max(16_000),
    })
    .strict(),
  z
    .object({
      type: z.literal('reasoning_delta'),
      delta: z.string().max(16_000),
    })
    .strict(),
  z
    .object({
      type: z.literal('tool_start'),
      callId: nonEmptyStringSchema.max(128),
      name: nonEmptyStringSchema.max(64),
      inputJson: z.string().max(16_000),
      autoHandled: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('tool_end'),
      callId: nonEmptyStringSchema.max(128),
      name: nonEmptyStringSchema.max(64),
      outputText: z.string().max(16_000),
      isError: z.boolean().optional(),
      autoHandled: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('entry_appended'),
      entry: hostAgentTranscriptEntrySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('state_board'),
      board: hostAgentStateBoardSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('summary_updated'),
      summary: hostAgentSummarySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('flows_changed'),
      flows: z.array(scenarioFlowSchema).max(200),
    })
    .strict(),
  z
    .object({
      type: z.literal('triggers_changed'),
      triggers: z.array(taskTriggerRecordSchema).max(200),
    })
    .strict(),
  z
    .object({
      type: z.literal('turn_end'),
      usage: hostAgentUsageSchema.optional(),
      aborted: z.boolean().optional(),
      replyPreview: hostAgentReplyPreviewSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      message: z.string().max(4000),
    })
    .strict(),
  /** hostAgent.queue.v1：排队 / 待注入插话的全量快照（全量替换）。 */
  z
    .object({
      type: z.literal('queue'),
      items: hostAgentQueueItemsSchema,
    })
    .strict(),
  /**
   * hostAgent.retry.v1：轮次级自动重试提示（可重试的瞬时 LLM 错误，整轮共享有限重试预算）。
   * `discardChars` 为失败尝试已流式推送、需从当前流式文本尾部丢弃的字符数。旧端未知事件会被静默忽略。
   */
  z
    .object({
      type: z.literal('turn_retrying'),
      attempt: z.number().int().min(1).max(10),
      maxRetries: z.number().int().min(1).max(10),
      delayMs: z.number().int().nonnegative().max(600_000),
      message: z.string().max(4000),
      discardChars: z.number().int().nonnegative(),
    })
    .strict(),
  /** Bot 自定义多页 UI 变更通知（由 Broker BotUiWatcher 防抖扇出）。 */
  z
    .object({
      type: z.literal('ui_pages_changed'),
      rev: nonEmptyStringSchema.max(128),
      changedPageIds: z.array(nonEmptyStringSchema.max(64)).max(12).optional(),
    })
    .strict(),
  /** Bot L2a data/ 变更通知（由 Broker BotUiWatcher 防抖扇出）。 */
  z
    .object({
      type: z.literal('ui_data_changed'),
      keys: z.array(nonEmptyStringSchema.max(128)).max(64),
      at: timestampSchema,
    })
    .strict(),
  /** 原生 Bot Idea List 实时变更广播（由 Broker BotIdeaStore 扇出至全部订阅端）。 */
  z
    .object({
      type: z.literal('ideas_changed'),
      ideas: z.array(botIdeaItemSchema).max(BOT_IDEAS_MAX_ITEMS),
      updatedAt: z.number().int().nonnegative(),
    })
    .strict(),
  /** 会话上下文已清空广播（多端在线实时同步清屏并更新 contextStartSeq 水位）。 */
  z
    .object({
      type: z.literal('context_cleared'),
      contextStartSeq: z.number().int().nonnegative(),
      summary: hostAgentSummarySchema,
    })
    .strict(),
])

export type HostAgentStreamEvent = z.infer<typeof hostAgentStreamEventSchema>
