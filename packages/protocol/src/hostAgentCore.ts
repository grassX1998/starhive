import { z } from 'zod'

import { modelProtocolSchema } from './agentConfigSchemas/model.js'
import { chatQuestionSchema } from './chatSchemas/events.js'
import { chatApprovalChoicesSchema, chatAttachmentSchema, chatInteractionRequestKindSchema } from './chatSchemas/primitives.js'
import { filePathSchema, nonEmptyStringSchema, timestampSchema } from './common.js'
import { MAX_CHAT_IMAGES_PER_MESSAGE } from './constants.js'
import { cronJobSchema } from './cron.js'
import { engineNameSchema } from './engines.js'
import { flowStagingDraftSchema, flowTrustTierSchema, scenarioFlowSchema } from './flow.js'
import { taskTriggerOriginSchema } from './scmStatus.js'
import { hostAgentReplyContextSchema, hostAgentTaskConfirmationSchema, hostAgentTaskRefSchema } from './hostAgentConfirmations.js'
import { hostAgentQueueItemsSchema } from './hostAgentQueue.js'
import { hostAgentDeviceOverviewSchema, taskOrchestratorRefSchema } from './hostAgentShared.js'
import { missionProgressSchema, taskKindSchema } from './mission.js'
import { taskTriggerRecordSchema } from './taskTrigger.js'
import { taskLocalMergeStrategySchema, taskWorkspaceModeSchema } from './taskWorkspacePrimitives.js'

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
    /** 当前运行中的子 Agent 数量（hostAgent.v2，未协商旧端按需剥离）。 */
    runningSubagents: z.number().int().nonnegative().optional(),
    /** 当前运行中的后台任务数量（hostAgent.v2，未协商旧端按需剥离）。 */
    runningBgTasks: z.number().int().nonnegative().optional(),
    branch: z.string().max(200).optional(),
    workspaceMode: taskWorkspaceModeSchema.optional(),
    taskKind: taskKindSchema.optional(),
    missionProgress: missionProgressSchema.optional(),
    vcsKind: z.enum(['git-remote', 'git-local', 'git-empty', 'non-git']).optional(),
    mergedLocally: z.boolean().optional(),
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
    blockedKind: z.enum(['question', 'approval']).optional(),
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

/** 判定托管任务摘要当前是否处于非阻塞的活跃运行态（主 Turn 运行中或存在活跃子代理/后台任务）。 */
export function isHostAgentTaskRunning(
  task: Pick<HostAgentTaskDigest, 'turnState' | 'blockedKind' | 'runningSubagents' | 'runningBgTasks'>,
): boolean {
  if (task.blockedKind !== undefined) return false
  return (
    task.turnState === 'running' ||
    (task.runningSubagents ?? 0) > 0 ||
    (task.runningBgTasks ?? 0) > 0
  )
}

/** 统计状态板活跃任务中当前处于非阻塞运行态的任务数。 */
export function countRunningHostAgentTasks(
  tasks: readonly Pick<
    HostAgentTaskDigest,
    'turnState' | 'blockedKind' | 'runningSubagents' | 'runningBgTasks'
  >[],
): number {
  let count = 0
  for (const task of tasks) {
    if (isHostAgentTaskRunning(task)) count += 1
  }
  return count
}

/** 对未协商 `hostAgent.v2` 的旧端剥离新增任务摘要字段，兼容严格 `.strict()` 校验。 */
export function projectHostAgentTaskDigestWithoutV2(
  digest: HostAgentTaskDigest,
): HostAgentTaskDigest {
  if (
    digest.runningSubagents === undefined &&
    digest.runningBgTasks === undefined &&
    digest.prDraft === undefined &&
    digest.autoMerge === undefined &&
    digest.autoMergeLocal === undefined &&
    digest.autoMergeLocalStrategy === undefined
  ) {
    return digest
  }
  const {
    runningSubagents: _runningSubagents,
    runningBgTasks: _runningBgTasks,
    prDraft: _prDraft,
    autoMerge: _autoMerge,
    autoMergeLocal: _autoMergeLocal,
    autoMergeLocalStrategy: _autoMergeLocalStrategy,
    ...rest
  } = digest
  return rest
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
    kind: z.enum(['question', 'approval']),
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

export const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected', 'dispatched'] as const
export const proposalStatusSchema = z.enum(PROPOSAL_STATUSES)
export type ProposalStatus = z.infer<typeof proposalStatusSchema>

export const PROPOSAL_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const
export const proposalSeveritySchema = z.enum(PROPOSAL_SEVERITIES)
export type ProposalSeverity = z.infer<typeof proposalSeveritySchema>

export const PROPOSAL_APPLY_ACTIONS = ['dispatch_task', 'append_memory'] as const
export const proposalApplyActionSchema = z.enum(PROPOSAL_APPLY_ACTIONS)
export type ProposalApplyAction = z.infer<typeof proposalApplyActionSchema>

export const hostProposalSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    hostId: hostAgentIdSchema,
    scope: hostAgentScopeSchema,
    status: proposalStatusSchema,
    title: nonEmptyStringSchema.max(200),
    category: nonEmptyStringSchema.max(64),
    severity: proposalSeveritySchema,
    fingerprint: nonEmptyStringSchema.max(256),
    summary: nonEmptyStringSchema.max(2000),
    context: nonEmptyStringSchema.max(16_000),
    proposedPlan: nonEmptyStringSchema.max(16_000),
    affectedFiles: z.array(z.string().max(512)).max(100),
    verificationPlan: z.string().max(4000).optional(),
    suggestedEngine: engineNameSchema.optional(),
    sourceCronJobId: nonEmptyStringSchema.max(64).optional(),
    sourceScoutChatId: nonEmptyStringSchema.max(64).optional(),
    dispatchedTaskChatId: nonEmptyStringSchema.max(64).optional(),
    userNote: z.string().max(4000).optional(),
    rejectedReason: z.string().max(2000).optional(),
    /** 同指纹触发累计次数（缺省视为 1）。 */
    occurrenceCount: z.number().int().positive().max(10_000).optional(),
    /** 脱敏证据引用（如 chat:<id>、host:seq-<n>、cron:<runId>）。 */
    evidenceRefs: z.array(nonEmptyStringSchema.max(256)).max(50).optional(),
    /** 采纳动作：默认派发任务（dispatch_task），或安全追加写入 memory.md（append_memory）。 */
    applyAction: proposalApplyActionSchema.optional(),
    /** 提案采纳时间戳（ISO8601），用于下周期自动对比同类异常信号频次变化。 */
    adoptedAt: timestampSchema.optional(),
    trustTier: flowTrustTierSchema.optional(),
    taintSources: z.array(nonEmptyStringSchema.max(128)).max(50).optional(),
    triggerOrigin: taskTriggerOriginSchema.optional(),
    stagingDrafts: z.array(flowStagingDraftSchema).max(20).optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict()

export type HostProposal = z.infer<typeof hostProposalSchema>

export const hostAgentProjectOverviewSchema = z
  .object({
    projectPath: filePathSchema,
    hostId: hostAgentIdSchema,
    activeTasks: z.number().int().nonnegative(),
    blockedDecisions: z.number().int().nonnegative(),
    unconfirmedTasks: z.number().int().nonnegative().optional(),
    pendingProposals: z.number().int().nonnegative(),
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

export const hostAgentStateBoardSchema = z
  .object({
    generatedAt: timestampSchema,
    scope: hostAgentScopeSchema,
    activeTasks: z.array(hostAgentTaskDigestSchema).max(200),
    pendingDecisions: z.array(hostAgentPendingDecisionSchema).max(100),
    pendingTaskConfirmations: z.array(hostAgentTaskConfirmationSchema).max(200).optional(),
    pendingProposalsCount: z.number().int().nonnegative(),
    enabledCronsCount: z.number().int().nonnegative(),
    activeTriggersCount: z.number().int().nonnegative().optional(),
    projectOverviews: z.array(hostAgentProjectOverviewSchema).max(200).optional(),
    /** hostAgent.remote.v1：集群在线/离线节点态势摘要（按需透出给设备总控）。 */
    clusterDevices: z.array(hostAgentDeviceOverviewSchema).max(128).optional(),
  })
  .strict()

export type HostAgentStateBoard = z.infer<typeof hostAgentStateBoardSchema>

/** 对未协商 `hostAgent.projectVcs.v1` 的旧端剥离状态板 projectOverviews 中的 VCS/远端探测字段。 */
export function projectHostAgentStateBoardWithoutProjectVcsV1(
  board: HostAgentStateBoard,
): HostAgentStateBoard {
  if (!Array.isArray(board.projectOverviews)) return board
  let changed = false
  const projectOverviews = board.projectOverviews.map(proj => {
    if (
      proj.vcsKind === undefined &&
      proj.remoteProvider === undefined &&
      proj.remoteRepo === undefined &&
      proj.scmBound === undefined
    ) {
      return proj
    }
    changed = true
    const {
      vcsKind: _vcsKind,
      remoteProvider: _remoteProvider,
      remoteRepo: _remoteRepo,
      scmBound: _scmBound,
      ...rest
    } = proj
    return rest
  })
  return changed ? { ...board, projectOverviews } : board
}

/** 对未协商 `hostAgent.v2` 的旧端剥离状态板中的 v2 任务摘要与项目远端字段。 */
export function projectHostAgentStateBoardWithoutV2(
  board: HostAgentStateBoard,
): HostAgentStateBoard {
  let changed = false
  const activeTasks = board.activeTasks.map(task => {
    const projected = projectHostAgentTaskDigestWithoutV2(task)
    if (projected !== task) changed = true
    return projected
  })
  const baseBoard = changed ? { ...board, activeTasks } : board
  return projectHostAgentStateBoardWithoutProjectVcsV1(baseBoard)
}

/** 对未协商 `hostAgent.remote.v1` 的旧端剥离状态板中的跨设备字段，兼容严格 `.strict()` 校验。 */
export function projectHostAgentStateBoardWithoutRemoteV1(
  board: HostAgentStateBoard,
): HostAgentStateBoard {
  let changed = board.clusterDevices !== undefined
  const activeTasks = Array.isArray(board.activeTasks)
    ? board.activeTasks.map(task => {
        if (
          task.deviceId === undefined &&
          task.deviceHostname === undefined &&
          task.isRemote === undefined &&
          task.orchestrator === undefined
        ) {
          return task
        }
        changed = true
        const {
          deviceId: _deviceId,
          deviceHostname: _deviceHostname,
          isRemote: _isRemote,
          orchestrator: _orchestrator,
          ...rest
        } = task
        return rest
      })
    : board.activeTasks
  const pendingDecisions = Array.isArray(board.pendingDecisions)
    ? board.pendingDecisions.map(dec => {
        if (dec.deviceId === undefined && dec.deviceHostname === undefined && dec.isRemote === undefined) {
          return dec
        }
        changed = true
        const { deviceId: _deviceId, deviceHostname: _deviceHostname, isRemote: _isRemote, ...rest } = dec
        return rest
      })
    : board.pendingDecisions
  const pendingTaskConfirmations = Array.isArray(board.pendingTaskConfirmations)
    ? board.pendingTaskConfirmations.map(conf => {
        if (conf.taskRef.deviceId === undefined && conf.taskRef.deviceHostname === undefined) {
          return conf
        }
        changed = true
        const { deviceId: _deviceId, deviceHostname: _deviceHostname, ...restRef } = conf.taskRef
        return { ...conf, taskRef: restRef }
      })
    : board.pendingTaskConfirmations
  if (!changed) return board
  const { clusterDevices: _clusterDevices, ...restBoard } = board
  return {
    ...restBoard,
    activeTasks,
    pendingDecisions,
    ...(pendingTaskConfirmations !== undefined ? { pendingTaskConfirmations } : {}),
  }
}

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
  })
  .strict()

export type HostAgentCacheDiagnosticsSummary = z.infer<
  typeof hostAgentCacheDiagnosticsSummarySchema
>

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
    pendingProposalsCount: z.number().int().nonnegative(),
    enabledCronsCount: z.number().int().nonnegative(),
    /** 标记该设备 Broker 已启用单机单 Host Agent 模式（向后兼容旧节点探测）。 */
    singleHostMode: z.boolean().optional(),
    compression: hostAgentCompressionStatsSchema,
    cacheDiagnostics: hostAgentCacheDiagnosticsSummarySchema.optional(),
    lastSeq: z.number().int().nonnegative(),
    previewText: z.string().max(240).optional(),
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
  })
  .strict()

export type HostAgentToolCallInfo = z.infer<typeof hostAgentToolCallInfoSchema>

export const hostAgentUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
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
      toolCalls: z.array(hostAgentToolCallInfoSchema).max(64).optional(),
      usage: hostAgentUsageSchema.optional(),
      origin: z.enum(['user', 'event']),
      relatedTasks: z.array(hostAgentTaskRefSchema).max(16).optional(),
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
    })
    .strict(),
  z
    .object({
      type: z.literal('tool_end'),
      callId: nonEmptyStringSchema.max(128),
      name: nonEmptyStringSchema.max(64),
      outputText: z.string().max(16_000),
      isError: z.boolean().optional(),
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
      type: z.literal('proposals_changed'),
      proposals: z.array(hostProposalSchema).max(200),
    })
    .strict(),
  z
    .object({
      type: z.literal('crons_changed'),
      jobs: z.array(cronJobSchema).max(200),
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
])

export type HostAgentStreamEvent = z.infer<typeof hostAgentStreamEventSchema>
