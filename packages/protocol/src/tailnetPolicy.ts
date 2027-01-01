import { z } from 'zod'

import { portSchema, timestampSchema } from './common.js'
import { spkiPinSchema } from './workspaceRest.js'

/** 系统保留身份标签（只读锁定，不可移除或覆盖）。 */
export const TAILNET_SYSTEM_TAGS = [
  'tag:starhive-hub',
  'tag:starhive-device',
  'tag:starhive-admin',
  'tag:starhive-relay',
  'tag:starhive-client',
] as const

export type TailnetSystemTag = (typeof TAILNET_SYSTEM_TAGS)[number]

export const tailnetNodeKindSchema = z.enum(['hub', 'device', 'admin', 'relay', 'client', 'other'])
export type TailnetNodeKind = z.infer<typeof tailnetNodeKindSchema>

export const tailnetControlModeSchema = z.enum(['database', 'file', 'unavailable'])
export type TailnetControlMode = z.infer<typeof tailnetControlModeSchema>

export const tailnetPolicyDriftKindSchema = z.enum([
  'none',
  'unmanaged_live_policy',
  'external_modification',
  'unparseable_live_policy',
])
export type TailnetPolicyDriftKind = z.infer<typeof tailnetPolicyDriftKindSchema>

export const tailnetProtocolSchema = z.enum(['tcp', 'udp', 'any'])
export type TailnetProtocol = z.infer<typeof tailnetProtocolSchema>

/** 端口表达式：支持单端口（8000）、端口段（3000-3010）、逗号分隔列表（80,443,8000-8010）。 */
export const TAILNET_PORT_SPEC_REGEX = /^\d{1,5}(-\d{1,5})?(,\s*\d{1,5}(-\d{1,5})?)*$/

/** 自定义业务角色标签：以 `tag:` 开头，禁止使用系统保留名。 */
export const TAILNET_TAG_REGEX = /^tag:[a-z][a-z0-9_-]{1,47}$/

export const tailnetCustomTagSchema = z.object({
  name: z
    .string()
    .regex(TAILNET_TAG_REGEX, 'tag name must match tag:<lowercase-alnum-dash>')
    .refine(
      value => !(TAILNET_SYSTEM_TAGS as readonly string[]).includes(value),
      'cannot redefine system tag',
    ),
  label: z.string().trim().min(1).max(64),
  description: z.string().trim().max(200).optional(),
})
export type TailnetCustomTag = z.infer<typeof tailnetCustomTagSchema>

/** 单台入域设备向域内暴露的业务接口声明。 */
export const tailnetExposureSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(80),
  ports: z.string().trim().regex(TAILNET_PORT_SPEC_REGEX, 'invalid port specification'),
  proto: tailnetProtocolSchema.default('tcp'),
  /** 允许访问的域内来源：支持 `tag:*`、`node:<nodeId>`、`device:<deviceId>`。 */
  sources: z.array(z.string().trim().min(1).max(120)).max(64),
  enabled: z.boolean().default(true),
  note: z.string().trim().max(200).optional(),
})
export type TailnetExposure = z.infer<typeof tailnetExposureSchema>

/** 单台设备宣告的子网路由审批与来源配置。 */
export const tailnetRoutePolicySchema = z.object({
  approved: z.boolean().default(false),
  allowedSources: z.array(z.string().trim().min(1).max(120)).max(64).default([]),
  note: z.string().trim().max(200).optional(),
})
export type TailnetRoutePolicy = z.infer<typeof tailnetRoutePolicySchema>

/** 单台节点的策略配置（以 Headscale nodeId 为键，兼容无 broker 的只入网终端与中继）。 */
export const tailnetNodePolicySchema = z.object({
  customTags: z.array(z.string().regex(TAILNET_TAG_REGEX)).max(32).default([]),
  exposures: z.array(tailnetExposureSchema).max(128).default([]),
  routes: z.record(z.string().trim().min(1).max(64), tailnetRoutePolicySchema).default({}),
  exitNodeApproved: z.boolean().default(false),
  exitNodeSources: z.array(z.string().trim().min(1).max(120)).max(64).default([]),
})
export type TailnetNodePolicy = z.infer<typeof tailnetNodePolicySchema>

/** 跨角色组/设备的全局访问规则。 */
export const tailnetGlobalRuleSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(100),
  src: z.array(z.string().trim().min(1).max(120)).min(1).max(64),
  dst: z.array(z.string().trim().min(1).max(120)).min(1).max(64),
  ports: z.string().trim().regex(TAILNET_PORT_SPEC_REGEX, 'invalid port specification'),
  proto: tailnetProtocolSchema.default('tcp'),
  enabled: z.boolean().default(true),
  note: z.string().trim().max(200).optional(),
})
export type TailnetGlobalRule = z.infer<typeof tailnetGlobalRuleSchema>

/** 高级附加原始 ACL 规则（逃生舱：仅追加 accept 规则，不可覆盖系统基线与 tagOwners）。 */
export const tailnetRawAclRuleSchema = z
  .object({
    action: z.literal('accept'),
    proto: z.string().trim().min(1).max(32).optional(),
    src: z.array(z.string().trim().min(1).max(120)).min(1).max(64),
    dst: z.array(z.string().trim().min(1).max(160)).min(1).max(64),
  })
  .strict()
export type TailnetRawAclRule = z.infer<typeof tailnetRawAclRuleSchema>

/** 统一声明式网络策略模型（Gateway SQLite 单一事实源）。 */
export const tailnetPolicyModelSchema = z.object({
  version: z.literal(1).default(1),
  customTags: z.array(tailnetCustomTagSchema).max(64).default([]),
  nodePolicies: z.record(z.string().trim().min(1).max(64), tailnetNodePolicySchema).default({}),
  globalRules: z.array(tailnetGlobalRuleSchema).max(256).default([]),
  rawAppendAcls: z.array(tailnetRawAclRuleSchema).max(128).default([]),
})
export type TailnetPolicyModel = z.infer<typeof tailnetPolicyModelSchema>

export const tailnetNodeRouteInfoSchema = z.object({
  cidr: z.string(),
  approved: z.boolean(),
  danger: z.boolean(),
  dangerReason: z.string().optional(),
})
export type TailnetNodeRouteInfo = z.infer<typeof tailnetNodeRouteInfoSchema>

/** 融合 Headscale 节点与 Starhive DeviceSummary 后的展示视图。 */
export const tailnetNodeViewSchema = z.object({
  nodeId: z.string(),
  deviceId: z.string().optional(),
  hostname: z.string(),
  givenName: z.string(),
  hostAlias: z.string(),
  ipAddresses: z.array(z.string()),
  primaryIp: z.string().optional(),
  dnsName: z.string(),
  online: z.boolean(),
  kind: tailnetNodeKindSchema,
  sysTags: z.array(z.string()),
  customTags: z.array(z.string()),
  availableRoutes: z.array(tailnetNodeRouteInfoSchema),
  exitNodeAdvertised: z.boolean(),
  exitNodeApproved: z.boolean(),
  os: z.string().optional(),
  arch: z.string().optional(),
  lastSeen: z.string().optional(),
})
export type TailnetNodeView = z.infer<typeof tailnetNodeViewSchema>

export const tailnetBaselineRuleSchema = z.object({
  id: z.string(),
  title: z.string(),
  src: z.string(),
  dst: z.string(),
  reason: z.string(),
})
export type TailnetBaselineRule = z.infer<typeof tailnetBaselineRuleSchema>

export const tailnetPolicyRevisionSummarySchema = z.object({
  revision: z.number().int().nonnegative(),
  message: z.string(),
  changes: z.array(z.string()),
  compiledSha256: z.string(),
  createdAt: z.string(),
})
export type TailnetPolicyRevisionSummary = z.infer<typeof tailnetPolicyRevisionSummarySchema>

export const tailnetPolicyStateResponseSchema = z.object({
  enabled: z.boolean(),
  controlMode: tailnetControlModeSchema,
  controlModeReason: z.string().optional(),
  /** 当前承载组网协调能力的节点标识（中性展示，用于取代「Hub」概念）。 */
  providerNodeId: z.string().optional(),
  providerHostname: z.string().optional(),
  providerKind: z.enum(['headscale', 'gateway']).optional(),
  relayConverged: z.boolean(),
  driftDetected: z.boolean(),
  driftKind: tailnetPolicyDriftKindSchema.optional(),
  unmanagedAcls: z.array(tailnetRawAclRuleSchema).optional(),
  driftSummary: z.string().optional(),
  livePolicySha256: z.string().optional(),
  livePolicyRaw: z.string().optional(),
  revision: z.number().int().nonnegative(),
  updatedAt: z.string().optional(),
  model: tailnetPolicyModelSchema,
  compiledPolicy: z.string(),
  nodes: z.array(tailnetNodeViewSchema),
  baselineRules: z.array(tailnetBaselineRuleSchema),
  history: z.array(tailnetPolicyRevisionSummarySchema),
})
export type TailnetPolicyStateResponse = z.infer<typeof tailnetPolicyStateResponseSchema>

export const tailnetPolicyValidateRequestSchema = z.object({
  model: tailnetPolicyModelSchema,
})
export type TailnetPolicyValidateRequest = z.infer<typeof tailnetPolicyValidateRequestSchema>

export const tailnetPolicyCheckGateSchema = z.object({
  id: z.string(),
  title: z.string(),
  ok: z.boolean(),
  detail: z.string(),
})
export type TailnetPolicyCheckGate = z.infer<typeof tailnetPolicyCheckGateSchema>

export const tailnetPolicyValidateResponseSchema = z.object({
  valid: z.boolean(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
  gates: z.array(tailnetPolicyCheckGateSchema),
  changes: z.array(z.string()),
  compiledPolicy: z.string(),
  previousCompiledPolicy: z.string(),
})
export type TailnetPolicyValidateResponse = z.infer<typeof tailnetPolicyValidateResponseSchema>

export const tailnetPolicyPublishRequestSchema = z.object({
  model: tailnetPolicyModelSchema,
  message: z.string().trim().min(1).max(200).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  forceOverrideDrift: z.boolean().optional(),
  expectedLivePolicySha256: z.string().trim().min(1).max(128).optional(),
})
export type TailnetPolicyPublishRequest = z.infer<typeof tailnetPolicyPublishRequestSchema>

export const tailnetPolicyPublishResponseSchema = z.object({
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  changes: z.array(z.string()),
  warnings: z.array(z.string()),
  state: tailnetPolicyStateResponseSchema,
})
export type TailnetPolicyPublishResponse = z.infer<typeof tailnetPolicyPublishResponseSchema>

export const tailnetPolicyRollbackRequestSchema = z.object({
  targetRevision: z.number().int().positive(),
  message: z.string().trim().min(1).max(200).optional(),
})
export type TailnetPolicyRollbackRequest = z.infer<typeof tailnetPolicyRollbackRequestSchema>

export const tailnetPolicySimulateRequestSchema = z.object({
  model: tailnetPolicyModelSchema.optional(),
  srcNodeId: z.string().trim().min(1),
  dstNodeId: z.string().trim().min(1),
  port: portSchema,
  proto: z.enum(['tcp', 'udp']).default('tcp'),
})
export type TailnetPolicySimulateRequest = z.infer<typeof tailnetPolicySimulateRequestSchema>

export const tailnetPolicySimulateResponseSchema = z.object({
  allowed: z.boolean(),
  reason: z.string(),
  matchedRule: z.string(),
})
export type TailnetPolicySimulateResponse = z.infer<typeof tailnetPolicySimulateResponseSchema>

/** 跨节点受控 RPC `tailnet.issueClientPreAuthKey` 请求体（标签强制服务端锁定为 `tag:starhive-client`，拒绝调用方指定）。 */
export const tailnetIssueClientPreAuthKeyRequestSchema = z
  .object({
    /** 可选过期时长（毫秒），服务端强制钳制 ≤ 15 分钟。 */
    ttlMs: z.number().int().positive().max(15 * 60_000).optional(),
  })
  .strict()
export type TailnetIssueClientPreAuthKeyRequest = z.infer<
  typeof tailnetIssueClientPreAuthKeyRequestSchema
>

/** 跨节点受控 RPC `tailnet.issueClientPreAuthKey` 响应体（含控制面元数据与一次性 preAuthKey）。 */
export const tailnetIssueClientPreAuthKeyResponseSchema = z
  .object({
    controlHost: z.string().min(1).max(255),
    controlIp: z.string().min(1).max(64),
    controlPort: portSchema,
    controlPin: spkiPinSchema,
    /** 私有 CA X.509 DER SHA-256（32B base64url，无填充）。 */
    caSha256: z.string().regex(/^[A-Za-z0-9_-]{43,44}$/),
    preAuthKey: z.string().min(1).max(512),
    expiresAt: timestampSchema,
  })
  .strict()
export type TailnetIssueClientPreAuthKeyResponse = z.infer<
  typeof tailnetIssueClientPreAuthKeyResponseSchema
>

export function createEmptyTailnetPolicyModel(): TailnetPolicyModel {
  return {
    version: 1,
    customTags: [],
    nodePolicies: {},
    globalRules: [],
    rawAppendAcls: [],
  }
}
