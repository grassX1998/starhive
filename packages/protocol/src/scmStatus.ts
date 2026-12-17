import { z } from 'zod'
import { nonEmptyStringSchema, opaqueIdSchema, timestampSchema } from './common.js'

export const SCM_PROVIDERS = ['github', 'gitlab'] as const
export const scmProviderSchema = z.enum(SCM_PROVIDERS)
export type ScmProvider = z.infer<typeof scmProviderSchema>

export const SCM_PROXY_MODES = ['auto', 'direct', 'proxy'] as const
export const scmProxyModeSchema = z.enum(SCM_PROXY_MODES)
export type ScmProxyMode = z.infer<typeof scmProxyModeSchema>

export const GIT_REMOTE_TRANSPORTS = ['ssh', 'https', 'other'] as const
export const gitRemoteTransportSchema = z.enum(GIT_REMOTE_TRANSPORTS)
export type GitRemoteTransport = z.infer<typeof gitRemoteTransportSchema>

export const TASK_PR_STATES = ['open', 'merged', 'closed'] as const
export const taskPrStateSchema = z.enum(TASK_PR_STATES)
export type TaskPrState = z.infer<typeof taskPrStateSchema>

export const TASK_CI_STATES = [
  'none',
  'pending',
  'running',
  'passed',
  'failed',
  'cancelled',
] as const
export const taskCiStateSchema = z.enum(TASK_CI_STATES)
export type TaskCiState = z.infer<typeof taskCiStateSchema>

export const TASK_MERGE_METHODS = ['squash', 'merge', 'rebase'] as const
export const taskMergeMethodSchema = z.enum(TASK_MERGE_METHODS)
export type TaskMergeMethod = z.infer<typeof taskMergeMethodSchema>

export const TASK_CONFLICT_STRATEGIES = ['merge', 'rebase'] as const
export const taskConflictStrategySchema = z.enum(TASK_CONFLICT_STRATEGIES)
export type TaskConflictStrategy = z.infer<typeof taskConflictStrategySchema>

export const TASK_PR_MERGE_STATES = [
  'clean',
  'dirty',
  'blocked',
  'behind',
  'unstable',
  'unknown',
] as const
export const taskPrMergeStateSchema = z.enum(TASK_PR_MERGE_STATES)
export type TaskPrMergeState = z.infer<typeof taskPrMergeStateSchema>

export const TASK_DELIVERY_PHASES = [
  'off',
  'watching',
  'fixing_ci',
  'resolving_conflict',
  'merging',
  'merged',
  'paused',
] as const
export const taskDeliveryPhaseSchema = z.enum(TASK_DELIVERY_PHASES)
export type TaskDeliveryPhase = z.infer<typeof taskDeliveryPhaseSchema>

export const TASK_AUTO_MERGE_MODES = ['native', 'broker_fallback'] as const
export const taskAutoMergeModeSchema = z.enum(TASK_AUTO_MERGE_MODES)
export type TaskAutoMergeMode = z.infer<typeof taskAutoMergeModeSchema>

export const PROJECT_DELIVERY_MODES = ['autopilot', 'prompt', 'manual'] as const
export const projectDeliveryModeSchema = z.enum(PROJECT_DELIVERY_MODES)
export type ProjectDeliveryMode = z.infer<typeof projectDeliveryModeSchema>

export const TASK_TRIGGER_ORIGINS = ['local', 'external'] as const
export const taskTriggerOriginSchema = z.enum(TASK_TRIGGER_ORIGINS)
export type TaskTriggerOrigin = z.infer<typeof taskTriggerOriginSchema>

export const taskDeliveryOverrideSchema = z
  .object({
    mode: projectDeliveryModeSchema.optional(),
    autoMerge: z.boolean().optional(),
    autoFixCi: z.boolean().optional(),
    autoFixConflict: z.boolean().optional(),
    draft: z.boolean().optional(),
    maxAutoMergeFiles: z.number().int().min(0).max(500).optional(),
    maxAutoMergeDiffLines: z.number().int().min(0).max(50_000).optional(),
  })
  .strict()

export type TaskDeliveryOverride = z.infer<typeof taskDeliveryOverrideSchema>

export const taskPrInfoSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string().max(512),
    url: z.string().url().max(2048),
    state: taskPrStateSchema,
    draft: z.boolean(),
    mergeable: z.boolean().optional(),
    hasConflicts: z.boolean().optional(),
    mergeState: taskPrMergeStateSchema.optional(),
    autoMergeEnabled: z.boolean().optional(),
    autoMergeMethod: taskMergeMethodSchema.optional(),
    mergedAt: timestampSchema.optional(),
    updatedAt: timestampSchema.optional(),
  })
  .strict()

export type TaskPrInfo = z.infer<typeof taskPrInfoSchema>

export const taskDeliveryPolicySchema = z
  .object({
    autoMerge: z.boolean(),
    autoMergeMode: taskAutoMergeModeSchema.optional(),
    mergeMethod: taskMergeMethodSchema,
    autoFixCi: z.boolean(),
    autoResolveConflict: z.boolean(),
    conflictStrategy: taskConflictStrategySchema,
    maxCiFixRounds: z.number().int().min(0).max(10),
    maxConflictRounds: z.number().int().min(0).max(10),
  })
  .strict()

export type TaskDeliveryPolicy = z.infer<typeof taskDeliveryPolicySchema>

export const taskDeliveryStateSchema = z
  .object({
    phase: taskDeliveryPhaseSchema,
    policy: taskDeliveryPolicySchema,
    ciFixRounds: z.number().int().nonnegative(),
    conflictRounds: z.number().int().nonnegative(),
    lastHandledCiSha: nonEmptyStringSchema.max(64).optional(),
    lastHandledConflictKey: nonEmptyStringSchema.max(140).optional(),
    lastFailureFingerprint: nonEmptyStringSchema.max(128).optional(),
    pausedReason: z.string().max(512).optional(),
    downgradeReason: z.string().max(512).optional(),
    highRiskMatchedPaths: z.array(nonEmptyStringSchema.max(512)).max(64).optional(),
    startedAt: timestampSchema.optional(),
    updatedAt: timestampSchema,
  })
  .strict()

export type TaskDeliveryState = z.infer<typeof taskDeliveryStateSchema>

export const taskCiCheckSchema = z
  .object({
    id: opaqueIdSchema,
    name: nonEmptyStringSchema.max(256),
    status: z.enum(['queued', 'in_progress', 'completed']),
    conclusion: z
      .enum(['success', 'failure', 'cancelled', 'skipped', 'neutral', 'timed_out'])
      .optional(),
    url: z.string().url().max(2048).optional(),
    durationSec: z.number().int().nonnegative().optional(),
  })
  .strict()

export type TaskCiCheck = z.infer<typeof taskCiCheckSchema>

export const taskCiSummarySchema = z
  .object({
    state: taskCiStateSchema,
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    url: z.string().url().max(2048).optional(),
    checks: z.array(taskCiCheckSchema).max(100),
  })
  .strict()

export type TaskCiSummary = z.infer<typeof taskCiSummarySchema>

export const taskRemoteStatusSchema = z
  .object({
    provider: scmProviderSchema,
    host: nonEmptyStringSchema.max(255),
    ownerRepo: nonEmptyStringSchema.max(255),
    branch: nonEmptyStringSchema.max(255),
    baseBranch: nonEmptyStringSchema.max(255),
    headSha: nonEmptyStringSchema.max(64).optional(),
    pr: taskPrInfoSchema.optional(),
    ci: taskCiSummarySchema,
    mergedIntoBase: z.boolean(),
    delivery: taskDeliveryStateSchema.optional(),
    syncedAt: timestampSchema,
    error: z.string().max(512).optional(),
    rateLimitedUntil: timestampSchema.optional(),
  })
  .strict()

export type TaskRemoteStatus = z.infer<typeof taskRemoteStatusSchema>
