import { z } from 'zod'

import { modelProtocolSchema } from './agentConfigSchemas/model.js'
import { chatQuestionSchema } from './chatSchemas/events.js'
import {
  chatApprovalChoicesSchema,
  chatAttachmentSchema,
  chatInteractionRequestKindSchema,
  type ChatAttachment,
} from './chatSchemas/primitives.js'
import {
  filePathSchema,
  nonEmptyStringSchema,
  timestampSchema,
} from './common.js'
import { MAX_CHAT_IMAGES_PER_MESSAGE } from './constants.js'
import {
  cronJobSchema,
  cronJobUpsertInputSchema,
  cronRunRecordSchema,
} from './cron.js'
import { engineNameSchema } from './engines.js'

/**
 * Starhive Host Agent 协议定义（hostAgent.v1）。
 *
 * 覆盖 Project / Device 双粒度常驻 Host Agent：
 * - 内置极简 Agent Loop 事件流与历史
 * - 三层状态投影 + DCP 压缩指标
 * - Proposal-First 提案审阅闭环
 * - 复用 magpie / agentConfig Provider 的模型选择与路由
 */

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
    branch: z.string().max(200).optional(),
    workspaceMode: z.enum(['worktree', 'inplace', 'copy']).optional(),
    vcsKind: z.enum(['git-remote', 'git-local', 'git-empty', 'non-git']).optional(),
    mergedLocally: z.boolean().optional(),
    prNumber: z.number().int().positive().optional(),
    prState: z.string().max(32).optional(),
    ciState: z.string().max(32).optional(),
    deliveryPhase: z.string().max(64).optional(),
    blockedKind: z.enum(['question', 'approval']).optional(),
    blockedSummary: z.string().max(500).optional(),
    updatedAt: timestampSchema,
  })
  .strict()

export type HostAgentTaskDigest = z.infer<typeof hostAgentTaskDigestSchema>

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
    pendingProposals: z.number().int().nonnegative(),
    enabledCrons: z.number().int().nonnegative(),
  })
  .strict()

export type HostAgentProjectOverview = z.infer<typeof hostAgentProjectOverviewSchema>

export const hostAgentStateBoardSchema = z
  .object({
    generatedAt: timestampSchema,
    scope: hostAgentScopeSchema,
    activeTasks: z.array(hostAgentTaskDigestSchema).max(200),
    pendingDecisions: z.array(hostAgentPendingDecisionSchema).max(100),
    pendingProposalsCount: z.number().int().nonnegative(),
    enabledCronsCount: z.number().int().nonnegative(),
    projectOverviews: z.array(hostAgentProjectOverviewSchema).max(200).optional(),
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
    pendingDecisionsCount: z.number().int().nonnegative(),
    pendingProposalsCount: z.number().int().nonnegative(),
    enabledCronsCount: z.number().int().nonnegative(),
    compression: hostAgentCompressionStatsSchema,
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
    })
    .strict(),
  z
    .object({
      seq: z.number().int().positive(),
      at: timestampSchema,
      kind: z.literal('system_event'),
      source: nonEmptyStringSchema.max(64),
      summary: z.string().max(8000),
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
    })
    .strict(),
  z
    .object({
      seq: z.number().int().positive(),
      at: timestampSchema,
      kind: z.literal('error'),
      message: z.string().max(4000),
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
])

export type HostAgentStreamEvent = z.infer<typeof hostAgentStreamEventSchema>

// ---------------------------------------------------------------------------
// RPC Request / Response / Event Bodies
// ---------------------------------------------------------------------------

export const hostAgentListBodySchema = z.object({}).strict()
export const hostAgentListResponseSchema = z
  .object({
    agents: z.array(hostAgentSummarySchema).max(256),
    models: z.array(hostAgentModelOptionSchema).max(512),
  })
  .strict()
export type HostAgentListResponse = z.infer<typeof hostAgentListResponseSchema>

export const hostAgentGetBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
  })
  .strict()
export const MAX_HOST_MEMORY_CHARS = 2048

export const hostAgentGetResponseSchema = z
  .object({
    summary: hostAgentSummarySchema,
    board: hostAgentStateBoardSchema,
    memory: z.string().max(MAX_HOST_MEMORY_CHARS),
    models: z.array(hostAgentModelOptionSchema).max(512),
  })
  .strict()
export type HostAgentGetResponse = z.infer<typeof hostAgentGetResponseSchema>

export const hostAgentConfigureBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    modelSelection: hostAgentModelSelectionSchema.optional(),
    memory: z.string().max(MAX_HOST_MEMORY_CHARS).optional(),
  })
  .strict()
export const hostAgentConfigureResponseSchema = z
  .object({
    summary: hostAgentSummarySchema,
  })
  .strict()
export type HostAgentConfigureResponse = z.infer<typeof hostAgentConfigureResponseSchema>

export const hostAgentSubscribeBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    fromSeq: z.number().int().nonnegative().optional(),
  })
  .strict()
export const hostAgentSubscribeResponseSchema = z
  .object({
    hostId: hostAgentIdSchema,
    summary: hostAgentSummarySchema,
    board: hostAgentStateBoardSchema,
    entries: z.array(hostAgentTranscriptEntrySchema).max(500),
    hasMore: z.boolean().optional(),
  })
  .strict()
export type HostAgentSubscribeResponse = z.infer<typeof hostAgentSubscribeResponseSchema>

export const hostAgentUnsubscribeBodySchema = z
  .object({
    hostId: hostAgentIdSchema,
  })
  .strict()

export const hostAgentHistoryBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    beforeSeq: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict()
export const hostAgentHistoryResponseSchema = z
  .object({
    hostId: hostAgentIdSchema,
    entries: z.array(hostAgentTranscriptEntrySchema).max(200),
    hasMore: z.boolean(),
  })
  .strict()
export type HostAgentHistoryResponse = z.infer<typeof hostAgentHistoryResponseSchema>

export const hostAgentSendBodyObjectSchema = z
  .object({
    scope: hostAgentScopeSchema,
    text: z.string().max(32_000),
    attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_IMAGES_PER_MESSAGE).optional(),
  })
  .strict()

export function validateHostAgentSendBody(
  body: { text: string; attachments?: readonly ChatAttachment[] | undefined },
  ctx: z.RefinementCtx,
): void {
  const images = body.attachments?.filter(a => a.kind === 'image').length ?? 0
  if (body.text.trim().length === 0 && images === 0) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: 'text must not be empty without images' })
  }
  if (images > MAX_CHAT_IMAGES_PER_MESSAGE) {
    ctx.addIssue({
      code: 'custom',
      path: ['attachments'],
      message: `at most ${MAX_CHAT_IMAGES_PER_MESSAGE} images per message`,
    })
  }
}

export const hostAgentSendBodySchema = hostAgentSendBodyObjectSchema.superRefine(
  validateHostAgentSendBody,
)
export const hostAgentSendResponseSchema = z
  .object({
    hostId: hostAgentIdSchema,
    acceptedSeq: z.number().int().positive(),
  })
  .strict()
export type HostAgentSendResponse = z.infer<typeof hostAgentSendResponseSchema>

export const hostAgentAbortBodySchema = z.object({ scope: hostAgentScopeSchema }).strict()

export const hostAgentCompressBodySchema = z.object({ scope: hostAgentScopeSchema }).strict()
export const hostAgentCompressResponseSchema = z
  .object({ hostId: hostAgentIdSchema, compression: hostAgentCompressionStatsSchema })
  .strict()
export type HostAgentCompressResponse = z.infer<typeof hostAgentCompressResponseSchema>

export const hostAgentProposalsListBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    status: proposalStatusSchema.optional(),
  })
  .strict()
export const hostAgentProposalsListResponseSchema = z
  .object({
    proposals: z.array(hostProposalSchema).max(200),
  })
  .strict()
export type HostAgentProposalsListResponse = z.infer<typeof hostAgentProposalsListResponseSchema>

export const hostAgentProposalApproveBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    proposalId: nonEmptyStringSchema.max(64),
    userNote: z.string().max(4000).optional(),
    engine: engineNameSchema.optional(),
    model: nonEmptyStringSchema.max(200).optional(),
  })
  .strict()
export const hostAgentProposalApproveResponseSchema = z
  .object({
    proposal: hostProposalSchema,
    taskChatId: nonEmptyStringSchema.max(64),
  })
  .strict()
export type HostAgentProposalApproveResponse = z.infer<typeof hostAgentProposalApproveResponseSchema>

export const hostAgentProposalRejectBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    proposalId: nonEmptyStringSchema.max(64),
    reason: z.string().max(2000).optional(),
    dismissPermanently: z.boolean().default(true),
  })
  .strict()
export const hostAgentProposalRejectResponseSchema = z
  .object({
    proposal: hostProposalSchema,
  })
  .strict()
export type HostAgentProposalRejectResponse = z.infer<typeof hostAgentProposalRejectResponseSchema>

export const hostAgentCronListBodySchema = z
  .object({
    scope: hostAgentScopeSchema.optional(),
  })
  .strict()
export const hostAgentCronListResponseSchema = z
  .object({
    jobs: z.array(cronJobSchema).max(200),
    recentRuns: z.array(cronRunRecordSchema).max(200),
  })
  .strict()
export type HostAgentCronListResponse = z.infer<typeof hostAgentCronListResponseSchema>

export const hostAgentCronUpsertBodySchema = z
  .object({
    job: cronJobUpsertInputSchema,
  })
  .strict()
export const hostAgentCronUpsertResponseSchema = z
  .object({
    job: cronJobSchema,
  })
  .strict()
export type HostAgentCronUpsertResponse = z.infer<typeof hostAgentCronUpsertResponseSchema>

export const hostAgentCronToggleBodySchema = z
  .object({
    jobId: nonEmptyStringSchema.max(64),
    enabled: z.boolean(),
  })
  .strict()
export const hostAgentCronToggleResponseSchema = z
  .object({
    job: cronJobSchema,
  })
  .strict()
export type HostAgentCronToggleResponse = z.infer<typeof hostAgentCronToggleResponseSchema>

export const hostAgentCronDeleteBodySchema = z
  .object({
    jobId: nonEmptyStringSchema.max(64),
  })
  .strict()

export const hostAgentCronRunNowBodySchema = z
  .object({
    jobId: nonEmptyStringSchema.max(64),
  })
  .strict()
export const hostAgentCronRunNowResponseSchema = z
  .object({
    run: cronRunRecordSchema,
  })
  .strict()
export type HostAgentCronRunNowResponse = z.infer<typeof hostAgentCronRunNowResponseSchema>

export const hostAgentEventBodySchema = z
  .object({
    hostId: hostAgentIdSchema,
    scope: hostAgentScopeSchema,
    event: hostAgentStreamEventSchema,
  })
  .strict()
export type HostAgentEventBody = z.infer<typeof hostAgentEventBodySchema>

export const HOST_AGENT_V1_OPS = [
  'hostAgent.list',
  'hostAgent.get',
  'hostAgent.configure',
  'hostAgent.subscribe',
  'hostAgent.unsubscribe',
  'hostAgent.history',
  'hostAgent.send',
  'hostAgent.abort',
  'hostAgent.compress',
  'hostAgent.proposals.list',
  'hostAgent.proposals.approve',
  'hostAgent.proposals.reject',
  'hostAgent.cron.list',
  'hostAgent.cron.upsert',
  'hostAgent.cron.toggle',
  'hostAgent.cron.delete',
  'hostAgent.cron.runNow',
] as const

export function isHostAgentV1OnlyOp(op: string): boolean {
  return (HOST_AGENT_V1_OPS as readonly string[]).includes(op) || op === 'hostAgent.event'
}
