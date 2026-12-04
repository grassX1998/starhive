import { z } from 'zod'

import {
  agentConfigAppliedErrorSchema,
  agentConfigImportScopeSchema,
  agentConfigImportSelectionSchema,
  agentConfigSchema,
  importScanSchema,
  modelEntrySchema,
  modelProtocolSchema,
  projectAgentConfigWithoutSystemEngines,
  skillFileSchema,
} from '../agentConfig.js'
import {
  base64DecodedBytes,
  isStandardBase64,
  nonEmptyStringSchema,
  okResponseSchema,
  safeRelativePathSchema,
  timestampSchema,
} from '../common.js'
import {
  MAX_AGENT_SKILL_FILE_BASE64_CHARS,
  MAX_AGENT_SKILL_FILE_BYTES,
  MAX_CHAT_TEXT_CHARS,
} from '../constants.js'

/** 密钥只回传状态，永不回显原文。 */
export const agentConfigSecretStatusSchema = z
  .object({
    set: z.boolean(),
    updatedAt: timestampSchema.optional(),
  })
  .strict()

export type AgentConfigSecretStatus = z.infer<typeof agentConfigSecretStatusSchema>

/** GET /api/agent-config：配置 + 各密钥状态 + 各设备应用进度。 */
export const agentConfigDeviceStatusSchema = z
  .object({
    appliedRev: z.number().int().nonnegative().optional(),
    pendingRev: z.number().int().nonnegative().optional(),
    error: agentConfigAppliedErrorSchema.optional(),
    /** agentConfig.v8：兼容旧字段名，标记该节点是否支持 Skill 按设备订阅/跨节点拉取/环境变量（旧客户端投影掉）。 */
    supportsV6: z.boolean().optional(),
    /** agentConfig.v8：标记该节点是否已升级支持 agentConfig.v8（未协商 v8 的旧客户端投影掉）。 */
    supportsV8: z.boolean().optional(),
  })
  .strict()

export type AgentConfigDeviceStatus = z.infer<typeof agentConfigDeviceStatusSchema>

export const agentConfigGetResponseSchema = z
  .object({
    config: agentConfigSchema,
    secrets: z.record(nonEmptyStringSchema.max(128), agentConfigSecretStatusSchema),
    devices: z.record(nonEmptyStringSchema.max(128), agentConfigDeviceStatusSchema),
  })
  .strict()

export type AgentConfigGetResponse = z.infer<typeof agentConfigGetResponseSchema>

/** 未协商 engines.v2 的 Web GET：配置去掉 systemEngines（A3）。 */
export function projectAgentConfigGetResponseWithoutSystemEngines(
  response: AgentConfigGetResponse,
): AgentConfigGetResponse {
  return { ...response, config: projectAgentConfigWithoutSystemEngines(response.config) }
}

/**
 * PUT /api/agent-config：乐观并发。
 * `rev` 是客户端读到的当前版本；gateway 与存储版本不匹配时返回 409。
 */
export const agentConfigPutRequestSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    config: agentConfigSchema,
  })
  .strict()

export type AgentConfigPutRequest = z.infer<typeof agentConfigPutRequestSchema>

/** PUT 成功响应。 */
export const agentConfigPutResponseSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    updatedAt: timestampSchema,
  })
  .strict()

export type AgentConfigPutResponse = z.infer<typeof agentConfigPutResponseSchema>

/** PUT 版本冲突（HTTP 409）。 */
export const agentConfigConflictResponseSchema = z
  .object({
    error: z.literal('CONFLICT'),
    rev: z.number().int().nonnegative(),
  })
  .strict()

export type AgentConfigConflictResponse = z.infer<typeof agentConfigConflictResponseSchema>

/** PUT /api/agent-config/secrets/:secretId：只写，响应不回显原文。 */
export const agentConfigSecretPutRequestSchema = z
  .object({
    value: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

export type AgentConfigSecretPutRequest = z.infer<typeof agentConfigSecretPutRequestSchema>

export const agentConfigSecretPutResponseSchema = z
  .object({
    set: z.literal(true),
    updatedAt: timestampSchema,
  })
  .strict()

export type AgentConfigSecretPutResponse = z.infer<typeof agentConfigSecretPutResponseSchema>

/** DELETE /api/agent-config/secrets/:secretId。 */
export const agentConfigSecretDeleteResponseSchema = z.object({ set: z.literal(false) }).strict()

export type AgentConfigSecretDeleteResponse = z.infer<typeof agentConfigSecretDeleteResponseSchema>

/**
 * Skill 附件的安全相对路径；符号链接由 broker 在写入时另做 lstat 拒绝。
 * 与 agentConfig 共用 common 里的 safeRelativePathSchema。
 */
export const agentConfigSkillRelativePathSchema = safeRelativePathSchema

/** POST /api/agent-config/skills/:id/files：单个附件 ≤ 5 MiB。 */
export const agentConfigSkillFileUploadRequestSchema = z
  .object({
    relativePath: agentConfigSkillRelativePathSchema,
    dataBase64: z
      .string()
      .max(MAX_AGENT_SKILL_FILE_BASE64_CHARS)
      .refine(isStandardBase64, 'dataBase64 must be standard base64')
      .refine(value => base64DecodedBytes(value) <= MAX_AGENT_SKILL_FILE_BYTES, {
        message: 'file must not exceed 5 MiB',
      }),
    executable: z.boolean().optional(),
  })
  .strict()

export type AgentConfigSkillFileUploadRequest = z.infer<
  typeof agentConfigSkillFileUploadRequestSchema
>

export const agentConfigSkillFileUploadResponseSchema = z.object({ file: skillFileSchema }).strict()

export type AgentConfigSkillFileUploadResponse = z.infer<
  typeof agentConfigSkillFileUploadResponseSchema
>

/** POST /api/agent-config/model-test：省略 deviceId 时由当前节点发起，否则由该设备发起；可指定 providerId 与 protocol。 */
export const agentConfigModelTestRequestSchema = z
  .object({
    deviceId: nonEmptyStringSchema.optional(),
    providerId: nonEmptyStringSchema.max(64).optional(),
    protocol: modelProtocolSchema.optional(),
  })
  .strict()

export type AgentConfigModelTestRequest = z.infer<typeof agentConfigModelTestRequestSchema>

/** POST /api/agent-config/import/scan：broker 只读扫描，不读密钥原文。 */
export const agentConfigImportScanRequestSchema = z.object({ deviceId: nonEmptyStringSchema }).strict()

export type AgentConfigImportScanRequest = z.infer<typeof agentConfigImportScanRequestSchema>

export const agentConfigImportScanResponseSchema = importScanSchema

export type AgentConfigImportScanResponse = z.infer<typeof agentConfigImportScanResponseSchema>

/** POST /api/agent-config/import/apply（scanId 绑定来源设备、10 分钟内有效、只能 apply 一次）。 */
export const agentConfigImportApplyRequestSchema = z
  .object({
    scanId: nonEmptyStringSchema,
    selection: agentConfigImportSelectionSchema,
    scope: agentConfigImportScopeSchema,
    expectedRev: z.number().int().nonnegative(),
  })
  .strict()

export type AgentConfigImportApplyRequest = z.infer<typeof agentConfigImportApplyRequestSchema>

export const agentConfigImportApplyResponseSchema = okResponseSchema

export type AgentConfigImportApplyResponse = z.infer<typeof agentConfigImportApplyResponseSchema>

/** POST /api/agent-config/providers/sync-models：从 Provider 的 /v1/models 同步模型目录。 */
export const agentConfigSyncProviderModelsRequestSchema = z
  .object({
    providerId: nonEmptyStringSchema.max(64).optional(),
    baseUrl: z.string().url().optional(),
    secretId: nonEmptyStringSchema.max(128).optional(),
    persist: z.boolean().optional(),
  })
  .strict()

export type AgentConfigSyncProviderModelsRequest = z.infer<
  typeof agentConfigSyncProviderModelsRequestSchema
>

export const agentConfigSyncProviderModelsItemSchema = z
  .object({
    providerId: nonEmptyStringSchema.max(64),
    ok: z.boolean(),
    count: z.number().int().nonnegative(),
    models: z.array(modelEntrySchema).max(256).optional(),
    error: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export type AgentConfigSyncProviderModelsItem = z.infer<
  typeof agentConfigSyncProviderModelsItemSchema
>

export const agentConfigSyncProviderModelsResponseSchema = z
  .object({
    rev: z.number().int().nonnegative().optional(),
    updatedAt: timestampSchema.optional(),
    changed: z.boolean(),
    results: z.array(agentConfigSyncProviderModelsItemSchema),
  })
  .strict()

export type AgentConfigSyncProviderModelsResponse = z.infer<
  typeof agentConfigSyncProviderModelsResponseSchema
>
