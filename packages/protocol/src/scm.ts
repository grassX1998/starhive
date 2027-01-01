import { z } from 'zod'
import {
  emptyObjectSchema,
  eventTurnAutonomyModeSchema,
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  timestampSchema,
} from './common.js'
import { markStrictResponseSchema } from './opChannel.js'
import { chatIdSchema } from './chatSchemas/primitives.js'
import { projectVcsKindSchema, taskWorkspaceModeSchema } from './taskWorkspacePrimitives.js'
import {
  stripLegacyBlastRadiusFields,
  GIT_REMOTE_TRANSPORTS,
  PROJECT_DELIVERY_MODES,
  SCM_PROVIDERS,
  SCM_PROXY_MODES,
  TASK_AUTO_MERGE_MODES,
  TASK_CI_STATES,
  TASK_CONFLICT_STRATEGIES,
  TASK_DELIVERY_PHASES,
  TASK_MERGE_METHODS,
  TASK_PR_MERGE_STATES,
  TASK_PR_STATES,
  TASK_TRIGGER_ORIGINS,
  gitRemoteTransportSchema,
  projectDeliveryModeSchema,
  scmProviderSchema,
  scmProxyModeSchema,
  taskAutoMergeModeSchema,
  taskCiCheckSchema,
  taskCiStateSchema,
  taskCiSummarySchema,
  taskConflictStrategySchema,
  taskDeliveryOverrideSchema,
  taskDeliveryPhaseSchema,
  taskDeliveryPolicySchema,
  taskDeliveryStateSchema,
  taskMergeMethodSchema,
  taskPrInfoSchema,
  taskPrMergeStateSchema,
  taskPrStateSchema,
  taskRemoteStatusSchema,
  taskTriggerOriginSchema,
  type GitRemoteTransport,
  type ProjectDeliveryMode,
  type ScmProvider,
  type ScmProxyMode,
  type TaskAutoMergeMode,
  type TaskCiCheck,
  type TaskCiState,
  type TaskCiSummary,
  type TaskConflictStrategy,
  type TaskDeliveryOverride,
  type TaskDeliveryPhase,
  type TaskDeliveryPolicy,
  type TaskDeliveryState,
  type TaskMergeMethod,
  type TaskPrInfo,
  type TaskPrMergeState,
  type TaskPrState,
  type TaskRemoteStatus,
  type TaskTriggerOrigin,
} from './scmStatus.js'

export {
  GIT_REMOTE_TRANSPORTS,
  PROJECT_DELIVERY_MODES,
  SCM_PROVIDERS,
  SCM_PROXY_MODES,
  TASK_AUTO_MERGE_MODES,
  TASK_CI_STATES,
  TASK_CONFLICT_STRATEGIES,
  TASK_DELIVERY_PHASES,
  TASK_MERGE_METHODS,
  TASK_PR_MERGE_STATES,
  TASK_PR_STATES,
  TASK_TRIGGER_ORIGINS,
  gitRemoteTransportSchema,
  projectDeliveryModeSchema,
  scmProviderSchema,
  scmProxyModeSchema,
  taskAutoMergeModeSchema,
  taskCiCheckSchema,
  taskCiStateSchema,
  taskCiSummarySchema,
  taskConflictStrategySchema,
  taskDeliveryOverrideSchema,
  taskDeliveryPhaseSchema,
  taskDeliveryPolicySchema,
  taskDeliveryStateSchema,
  taskMergeMethodSchema,
  taskPrInfoSchema,
  taskPrMergeStateSchema,
  taskPrStateSchema,
  taskRemoteStatusSchema,
  taskTriggerOriginSchema,
  type GitRemoteTransport,
  type ProjectDeliveryMode,
  type ScmProvider,
  type ScmProxyMode,
  type TaskAutoMergeMode,
  type TaskCiCheck,
  type TaskCiState,
  type TaskCiSummary,
  type TaskConflictStrategy,
  type TaskDeliveryOverride,
  type TaskDeliveryPhase,
  type TaskDeliveryPolicy,
  type TaskDeliveryState,
  type TaskMergeMethod,
  type TaskPrInfo,
  type TaskPrMergeState,
  type TaskPrState,
  type TaskRemoteStatus,
  type TaskTriggerOrigin,
}

// ---------------------------------------------------------------------------
// git.remoteInfo / git.fetch / git.push（scm.v1）
// ---------------------------------------------------------------------------

export const gitRemoteEntrySchema = z
  .object({
    name: nonEmptyStringSchema.max(128),
    url: nonEmptyStringSchema.max(1024),
    transport: gitRemoteTransportSchema,
    host: nonEmptyStringSchema.max(255).optional(),
    ownerRepo: nonEmptyStringSchema.max(255).optional(),
    provider: scmProviderSchema.optional(),
  })
  .strict()

export type GitRemoteEntry = z.infer<typeof gitRemoteEntrySchema>

export const gitRemoteInfoBodySchema = z
  .object({
    root: filePathSchema,
  })
  .strict()

export type GitRemoteInfoBody = z.infer<typeof gitRemoteInfoBodySchema>

export const gitRemoteInfoResponseSchema = z
  .object({
    remotes: z.array(gitRemoteEntrySchema).max(64),
    defaultBranch: nonEmptyStringSchema.max(255).optional(),
  })
  .strict()

export type GitRemoteInfoResponse = z.infer<typeof gitRemoteInfoResponseSchema>

export const gitFetchBodySchema = z
  .object({
    root: filePathSchema,
    remote: nonEmptyStringSchema.max(128).optional(),
    ref: nonEmptyStringSchema.max(256).optional(),
  })
  .strict()

export type GitFetchBody = z.infer<typeof gitFetchBodySchema>

export const gitPushBodySchema = z
  .object({
    root: filePathSchema,
    remote: nonEmptyStringSchema.max(128).optional(),
    branch: nonEmptyStringSchema.max(256).optional(),
    setUpstream: z.boolean().optional(),
    forceWithLease: z.boolean().optional(),
  })
  .strict()

export type GitPushBody = z.infer<typeof gitPushBodySchema>

export const gitPushResponseSchema = z
  .object({
    remote: nonEmptyStringSchema.max(128),
    branch: nonEmptyStringSchema.max(256),
    headSha: nonEmptyStringSchema.max(64),
  })
  .strict()

export type GitPushResponse = z.infer<typeof gitPushResponseSchema>

// ---------------------------------------------------------------------------
// scm.* Broker 侧凭据、项目绑定与 PR/MR（scm.v1）
// ---------------------------------------------------------------------------

/** 返回给前端的账号摘要（strict：严禁携带明文 token）。 */
export const scmAccountSummarySchema = markStrictResponseSchema(
  z
    .object({
      accountId: opaqueIdSchema,
      provider: scmProviderSchema,
      name: nonEmptyStringSchema.max(128),
      host: nonEmptyStringSchema.max(255),
      apiBaseUrl: z.string().url().max(512),
      username: nonEmptyStringSchema.max(128).optional(),
      tokenSet: z.boolean(),
      tokenHint: z.string().max(32).optional(),
      proxyMode: scmProxyModeSchema,
      updatedAt: timestampSchema,
    })
    .strict(),
)

export type ScmAccountSummary = z.infer<typeof scmAccountSummarySchema>

export const scmAccountListBodySchema = emptyObjectSchema

export const scmAccountListResponseSchema = z
  .object({
    accounts: z.array(scmAccountSummarySchema).max(64),
  })
  .strict()

export type ScmAccountListResponse = z.infer<typeof scmAccountListResponseSchema>

export const scmAccountPutBodySchema = z
  .object({
    accountId: opaqueIdSchema.optional(),
    provider: scmProviderSchema,
    name: nonEmptyStringSchema.max(128),
    host: nonEmptyStringSchema.max(255),
    apiBaseUrl: z.string().url().max(512).optional(),
    /** 新建必传；编辑留空/省略表示保留 Broker 上原有密钥。 */
    token: z.string().max(512).optional(),
    proxyMode: scmProxyModeSchema.optional(),
  })
  .strict()

export type ScmAccountPutBody = z.infer<typeof scmAccountPutBodySchema>

export const scmAccountPutResponseSchema = z
  .object({
    account: scmAccountSummarySchema,
  })
  .strict()

export type ScmAccountPutResponse = z.infer<typeof scmAccountPutResponseSchema>

export const scmAccountDeleteBodySchema = z
  .object({
    accountId: opaqueIdSchema,
  })
  .strict()

export const scmAccountTestBodySchema = z
  .object({
    accountId: opaqueIdSchema,
  })
  .strict()

export const scmAccountTestResponseSchema = z
  .object({
    ok: z.boolean(),
    username: nonEmptyStringSchema.max(128).optional(),
    scopes: z.array(nonEmptyStringSchema.max(64)).max(64).optional(),
    latencyMs: z.number().int().nonnegative().optional(),
    error: z.string().max(512).optional(),
  })
  .strict()

export type ScmAccountTestResponse = z.infer<typeof scmAccountTestResponseSchema>

const projectDeliveryDefaultsObjectSchema = z
  .object({
    mode: projectDeliveryModeSchema.optional(),
    autoMerge: z.boolean().optional(),
    autoFixCi: z.boolean().optional(),
    autoFixConflict: z.boolean().optional(),
    highRiskPaths: z.array(nonEmptyStringSchema.max(256)).max(64).optional(),
    defaultMergeMethod: taskMergeMethodSchema.optional(),
    allowBrokerFallbackMerge: z.boolean().optional(),
    conflictStrategy: taskConflictStrategySchema.optional(),
    maxCiFixRounds: z.number().int().min(0).max(10).optional(),
    maxConflictRounds: z.number().int().min(0).max(10).optional(),
  })
  .strict()

export type ProjectDeliveryDefaults = z.infer<typeof projectDeliveryDefaultsObjectSchema>

export const projectDeliveryDefaultsSchema = z.preprocess(
  stripLegacyBlastRadiusFields,
  projectDeliveryDefaultsObjectSchema,
) as unknown as z.ZodType<ProjectDeliveryDefaults, z.ZodTypeDef, ProjectDeliveryDefaults>

export const nodeDeliveryDefaultsSchema = projectDeliveryDefaultsSchema

export type NodeDeliveryDefaults = z.infer<typeof nodeDeliveryDefaultsSchema>

export const scmNodeDeliveryGetBodySchema = emptyObjectSchema

export const scmNodeDeliveryGetResponseSchema = z
  .object({
    deliveryDefaults: nodeDeliveryDefaultsSchema.optional(),
  })
  .strict()

export type ScmNodeDeliveryGetResponse = z.infer<typeof scmNodeDeliveryGetResponseSchema>

export const scmNodeDeliveryPutBodySchema = z
  .object({
    deliveryDefaults: nodeDeliveryDefaultsSchema.optional(),
  })
  .strict()

export type ScmNodeDeliveryPutBody = z.infer<typeof scmNodeDeliveryPutBodySchema>

export const scmNodeDeliveryPutResponseSchema = z
  .object({
    deliveryDefaults: nodeDeliveryDefaultsSchema.optional(),
  })
  .strict()

export type ScmNodeDeliveryPutResponse = z.infer<typeof scmNodeDeliveryPutResponseSchema>

export const projectScmConfigSchema = z
  .object({
    remoteName: nonEmptyStringSchema.max(128),
    accountId: opaqueIdSchema.optional(),
    preferHttpsWithToken: z.boolean().optional(),
    defaultBranch: nonEmptyStringSchema.max(255).optional(),
    worktreeInclude: z.array(nonEmptyStringSchema.max(256)).max(64).optional(),
    setupCommand: z.string().max(1024).optional(),
    defaultTaskMode: taskWorkspaceModeSchema.optional(),
    /** 非 Git 副本隔离模式（copy）是否在副本根目录为被忽略的顶层依赖目录创建符号链接（默认 false）。 */
    symlinkIgnoredDeps: z.boolean().optional(),
    /** 非 Git 副本隔离模式（copy）是否允许受控自动回写主目录（默认 false，即人工确认）。 */
    autoApplyCopy: z.boolean().optional(),
    ciMonitorEnabled: z.boolean(),
    deliveryDefaults: projectDeliveryDefaultsSchema.optional(),
    /** 项目级后台唤醒轮（event Turn）L0 只读自主处理开关：缺省即 l0，高危项目可设为 off。 */
    eventAutonomy: eventTurnAutonomyModeSchema.optional(),
  })
  .strict()

export type ProjectScmConfig = z.infer<typeof projectScmConfigSchema>

export const scmProjectGetBodySchema = z
  .object({
    projectPath: filePathSchema,
  })
  .strict()

export const scmProjectGetResponseSchema = z
  .object({
    detected: gitRemoteInfoResponseSchema,
    config: projectScmConfigSchema,
    nodeDeliveryDefaults: nodeDeliveryDefaultsSchema.optional(),
    vcsKind: projectVcsKindSchema.optional(),
    isGitRepo: z.boolean().optional(),
  })
  .strict()

export type ScmProjectGetResponse = z.infer<typeof scmProjectGetResponseSchema>

export const scmProjectPutBodySchema = z
  .object({
    projectPath: filePathSchema,
    config: projectScmConfigSchema,
  })
  .strict()

export const scmProjectPutResponseSchema = z
  .object({
    config: projectScmConfigSchema,
  })
  .strict()

export type ScmProjectPutResponse = z.infer<typeof scmProjectPutResponseSchema>

export const scmPrCreateBodySchema = z
  .object({
    chatId: chatIdSchema,
    title: nonEmptyStringSchema.max(256),
    body: z.string().max(16384).optional(),
    baseBranch: nonEmptyStringSchema.max(255).optional(),
    draft: z.boolean().optional(),
    autoMerge: z.boolean().optional(),
    mergeMethod: taskMergeMethodSchema.optional(),
    autoFixCi: z.boolean().optional(),
    autoResolveConflict: z.boolean().optional(),
  })
  .strict()

export type ScmPrCreateBody = z.infer<typeof scmPrCreateBodySchema>

export const scmPrCreateResponseSchema = z
  .object({
    pr: taskPrInfoSchema,
    remoteStatus: taskRemoteStatusSchema,
  })
  .strict()

export type ScmPrCreateResponse = z.infer<typeof scmPrCreateResponseSchema>

export const taskDeliveryUpdateBodySchema = z
  .object({
    chatId: chatIdSchema,
    action: z.enum(['configure', 'pause', 'resume', 'disable']),
    autoMerge: z.boolean().optional(),
    mergeMethod: taskMergeMethodSchema.optional(),
    autoFixCi: z.boolean().optional(),
    autoResolveConflict: z.boolean().optional(),
    conflictStrategy: taskConflictStrategySchema.optional(),
    maxCiFixRounds: z.number().int().min(0).max(10).optional(),
    maxConflictRounds: z.number().int().min(0).max(10).optional(),
    reason: z.string().max(512).optional(),
  })
  .strict()

export type TaskDeliveryUpdateBody = z.infer<typeof taskDeliveryUpdateBodySchema>

export const taskDeliveryUpdateResponseSchema = z
  .object({
    delivery: taskDeliveryStateSchema,
    remoteStatus: taskRemoteStatusSchema.optional(),
  })
  .strict()

export type TaskDeliveryUpdateResponse = z.infer<typeof taskDeliveryUpdateResponseSchema>

// ---------------------------------------------------------------------------
// task.refreshRemote / task.failedCheckLog / task.remoteStatus（scm.v1）
// ---------------------------------------------------------------------------

export const taskRefreshRemoteBodySchema = z
  .object({
    chatId: chatIdSchema,
  })
  .strict()

export type TaskRefreshRemoteBody = z.infer<typeof taskRefreshRemoteBodySchema>

export const taskRefreshRemoteResponseSchema = z
  .object({
    remoteStatus: taskRemoteStatusSchema,
  })
  .strict()

export type TaskRefreshRemoteResponse = z.infer<typeof taskRefreshRemoteResponseSchema>

export const taskFailedCheckLogBodySchema = z
  .object({
    chatId: chatIdSchema,
    checkId: opaqueIdSchema,
  })
  .strict()

export type TaskFailedCheckLogBody = z.infer<typeof taskFailedCheckLogBodySchema>

export const taskFailedCheckLogResponseSchema = z
  .object({
    name: nonEmptyStringSchema.max(256),
    excerpt: z.string().max(16384),
    truncated: z.boolean(),
    url: z.string().url().max(2048).optional(),
  })
  .strict()

export type TaskFailedCheckLogResponse = z.infer<typeof taskFailedCheckLogResponseSchema>

export const taskRemoteStatusEventSchema = z
  .object({
    chatId: chatIdSchema,
    status: taskRemoteStatusSchema,
  })
  .strict()

export type TaskRemoteStatusEvent = z.infer<typeof taskRemoteStatusEventSchema>

/** 仅在协商 scm.v1 后才可收发的 op/evt 集合。 */
export const SCM_V1_ONLY_OPS = [
  'git.remoteInfo',
  'git.fetch',
  'git.push',
  'scm.accountList',
  'scm.accountPut',
  'scm.accountDelete',
  'scm.accountTest',
  'scm.projectGet',
  'scm.projectPut',
  'scm.nodeDeliveryGet',
  'scm.nodeDeliveryPut',
  'scm.prCreate',
  'task.refreshRemote',
  'task.failedCheckLog',
  'task.deliveryUpdate',
  'task.remoteStatus',
] as const

const SCM_V1_ONLY_OP_SET: ReadonlySet<string> = new Set(SCM_V1_ONLY_OPS)

export function isScmV1OnlyOp(op: string): boolean {
  return SCM_V1_ONLY_OP_SET.has(op)
}
