import { z } from 'zod'

import { botDefinitionSchema, botUpsertInputSchema } from './bot.js'
import { filePathSchema, nonEmptyStringSchema } from './common.js'
import { scenarioFlowSchema, scenarioFlowUpsertInputSchema } from './flow.js'

/**
 * Phase 4：Vibe Onboarding（创世 `Starhive Bot` 冷启动全链路）协议定义。
 *
 * 安全红线：
 * - SSH 密码 / 临时私钥 / passphrase 严禁进入任何 LLM 工具参数、transcript.jsonl 或持久化存储；
 * - 浏览器端通过内存态凭据卡提交至 `POST /api/onboarding/ssh-credential`，仅返回一次性短 TTL 的
 *   `credentialTicketId`，由 Root Broker 进程内 `EphemeralSshCredentialStore` + `SSH_ASKPASS` 消费即毁。
 */

export const sshTargetInputSchema = z
  .object({
    host: nonEmptyStringSchema.max(255),
    port: z.number().int().min(1).max(65535).default(22),
    username: nonEmptyStringSchema.max(64).default('root'),
    /** 可选的内存态一次性凭据票据 ID（绝不含明文密码/私钥）。 */
    credentialTicketId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()
export type SshTargetInput = z.infer<typeof sshTargetInputSchema>

export const sshCredentialSubmitInputSchema = z
  .object({
    authMode: z.enum(['password', 'privateKey']),
    password: z.string().min(1).max(512).optional(),
    privateKey: z.string().min(1).max(32_768).optional(),
    passphrase: z.string().max(512).optional(),
    ttlMs: z.number().int().min(10_000).max(600_000).optional(),
  })
  .strict()
  .refine(
    v =>
      (v.authMode === 'password' && v.password !== undefined && v.password.length > 0) ||
      (v.authMode === 'privateKey' && v.privateKey !== undefined && v.privateKey.length > 0),
    'password or privateKey is required for the selected authMode',
  )
export type SshCredentialSubmitInput = z.infer<typeof sshCredentialSubmitInputSchema>

export const sshCredentialTicketResponseSchema = z
  .object({
    ticketId: nonEmptyStringSchema.max(128),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict()
export type SshCredentialTicketResponse = z.infer<typeof sshCredentialTicketResponseSchema>

export const remoteNodeProbeResultSchema = z
  .object({
    host: nonEmptyStringSchema.max(255),
    port: z.number().int().min(1).max(65535),
    username: nonEmptyStringSchema.max(64),
    reachable: z.boolean(),
    needsCredential: z.boolean().optional(),
    hostname: z.string().max(255).optional(),
    os: z.string().max(64).optional(),
    arch: z.string().max(64).optional(),
    hasTailscale: z.boolean().optional(),
    tailscaleIp: z.string().max(64).optional(),
    diskFreeGb: z.number().nonnegative().optional(),
    dockerDetected: z.boolean().optional(),
    systemdDetected: z.boolean().optional(),
    discoveredDirs: z.array(z.string().max(512)).max(64).default([]),
    suggestedDeviceId: z.string().max(128).optional(),
    error: z.string().max(1000).optional(),
  })
  .strict()
export type RemoteNodeProbeResult = z.infer<typeof remoteNodeProbeResultSchema>

export const onboardRemoteNodeRequestSchema = z
  .object({
    target: sshTargetInputSchema,
    deviceId: nonEmptyStringSchema
      .max(128)
      .regex(/^[a-zA-Z0-9._-]+$/, 'deviceId must contain only [a-zA-Z0-9._-]'),
    label: nonEmptyStringSchema.max(80),
    role: z.enum(['untrusted', 'trusted']).default('untrusted'),
    joinScriptUrl: z.string().url().max(512).optional(),
    /** 仅测试/预演模式使用，跳过远端下载二进制，直接校验 bundle 传输与清理流程。 */
    dryRun: z.boolean().optional(),
  })
  .strict()
export type OnboardRemoteNodeRequest = z.infer<typeof onboardRemoteNodeRequestSchema>

export const onboardRemoteNodeResultSchema = z
  .object({
    ok: z.boolean(),
    deviceId: nonEmptyStringSchema.max(128),
    label: nonEmptyStringSchema.max(80),
    role: z.enum(['untrusted', 'trusted']),
    workspaceId: nonEmptyStringSchema.max(128),
    bundleCleaned: z.boolean(),
    serviceStarted: z.boolean(),
    needsCredential: z.boolean().optional(),
    summary: z.string().max(2000),
    error: z.string().max(1000).optional(),
  })
  .strict()
export type OnboardRemoteNodeResult = z.infer<typeof onboardRemoteNodeResultSchema>

export const discoveredNodeProjectSchema = z
  .object({
    path: filePathSchema,
    name: nonEmptyStringSchema.max(120),
    kind: z.enum(['git', 'docker_compose', 'systemd', 'dir']),
    remoteUrl: z.string().max(512).optional(),
    services: z.array(z.string().max(120)).max(32).optional(),
  })
  .strict()
export type DiscoveredNodeProject = z.infer<typeof discoveredNodeProjectSchema>

export const discoverNodeProjectsRequestSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128),
    /** 若目标设备尚未上线，可经只读 SSH 辅助扫描。 */
    sshTarget: sshTargetInputSchema.optional(),
    searchRoots: z.array(filePathSchema).max(16).optional(),
  })
  .strict()
export type DiscoverNodeProjectsRequest = z.infer<typeof discoverNodeProjectsRequestSchema>

export const discoverNodeProjectsResultSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128),
    projects: z.array(discoveredNodeProjectSchema).max(100),
    recommendedBots: z
      .array(
        z
          .object({
            bot: botUpsertInputSchema,
            initialFlows: z.array(scenarioFlowUpsertInputSchema).max(8).default([]),
            rationale: z.string().max(500),
          })
          .strict(),
      )
      .max(16),
  })
  .strict()
export type DiscoverNodeProjectsResult = z.infer<typeof discoverNodeProjectsResultSchema>

export const incubateScenarioBotsRequestSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            bot: botUpsertInputSchema,
            initialFlows: z.array(scenarioFlowUpsertInputSchema).max(8).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(16),
  })
  .strict()
export type IncubateScenarioBotsRequest = z.infer<typeof incubateScenarioBotsRequestSchema>

export const incubateScenarioBotsResultSchema = z
  .object({
    createdBots: z.array(botDefinitionSchema),
    createdFlows: z.array(scenarioFlowSchema),
  })
  .strict()
export type IncubateScenarioBotsResult = z.infer<typeof incubateScenarioBotsResultSchema>
