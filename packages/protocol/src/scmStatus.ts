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

export const taskPrInfoSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string().max(512),
    url: z.string().url().max(2048),
    state: taskPrStateSchema,
    draft: z.boolean(),
    mergeable: z.boolean().optional(),
    mergedAt: timestampSchema.optional(),
    updatedAt: timestampSchema.optional(),
  })
  .strict()

export type TaskPrInfo = z.infer<typeof taskPrInfoSchema>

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
    syncedAt: timestampSchema,
    error: z.string().max(512).optional(),
    rateLimitedUntil: timestampSchema.optional(),
  })
  .strict()

export type TaskRemoteStatus = z.infer<typeof taskRemoteStatusSchema>
