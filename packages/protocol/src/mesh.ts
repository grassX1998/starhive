import { z } from 'zod'

import {
  deviceCapsSchema,
  httpUrlSchema,
  nonEmptyStringSchema,
  portSchema,
  projectSchema,
  proxyUrlSchema,
  timestampSchema,
  webBindModeSchema,
} from './common.js'
import { usageLedgerRecordSchema } from './usage.js'

/** 分布式 Mesh 节点默认端口。 */
export const DEFAULT_PEER_PORT = 8445
export const DEFAULT_WEB_PORT = 8443

/** 节点本地 Web 服务配置。 */
export const nodeWebConfigSchema = z
  .object({
    enabled: z.boolean(),
    bind: webBindModeSchema,
    port: portSchema,
  })
  .strict()

export type NodeWebConfig = z.infer<typeof nodeWebConfigSchema>

/** Authority 下发的管理员口令单向校验器（绝不广播明文令牌）。 */
export const adminAuthVerifierSchema = z
  .object({
    scheme: z.literal('scrypt-v1'),
    salt: nonEmptyStringSchema,
    hash: nonEmptyStringSchema,
    rev: z.number().int().nonnegative(),
  })
  .strict()

export type AdminAuthVerifier = z.infer<typeof adminAuthVerifierSchema>

/** 节点特性标识（前向兼容）：允许未来版本新增 feature，消费侧按 `isBrokerFeature` 过滤。 */
const brokerFeatureNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/)

/** 签名 Peer 目录中的单台设备条目。 */
export const peerDirectoryEntrySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    home: nonEmptyStringSchema.optional(),
    tailnetIp: nonEmptyStringSchema.optional(),
    tailnetName: nonEmptyStringSchema.optional(),
    /** 0 表示旧版设备尚未开启 Peer Server。 */
    peerPort: z.number().int().min(0).max(65535),
    webEnabled: z.boolean(),
    webBind: webBindModeSchema.optional(),
    webPort: portSchema.optional(),
    features: z.array(brokerFeatureNameSchema).max(128),
    caps: deviceCapsSchema,
    lastSeenAt: timestampSchema.nullable(),
  })
  .strict()

export type PeerDirectoryEntry = z.infer<typeof peerDirectoryEntrySchema>

/** 已吊销设备条目（全网 Peer 据此立即踢除并拒绝 mTLS 握手）。 */
export const revokedDeviceEntrySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    revokedAt: timestampSchema,
    reason: z.string().max(256).optional(),
  })
  .strict()

export type RevokedDeviceEntry = z.infer<typeof revokedDeviceEntrySchema>

/** Peer 目录明文载荷（经规范 JSON 序列化后由 Authority Ed25519 私钥签名）。 */
export const peerDirectoryDocumentSchema = z
  .object({
    version: z.literal(1),
    epoch: z.number().int().nonnegative(),
    generatedAt: timestampSchema,
    expiresAt: timestampSchema,
    authorityUrl: nonEmptyStringSchema.optional(),
    adminAuth: adminAuthVerifierSchema,
    devices: z.array(peerDirectoryEntrySchema),
    revoked: z.array(revokedDeviceEntrySchema),
  })
  .strict()

export type PeerDirectoryDocument = z.infer<typeof peerDirectoryDocumentSchema>

/** 签名后的 Peer 目录信封（GET /api/directory 与 directory.sync 共用）。 */
export const signedPeerDirectorySchema = z
  .object({
    payload: nonEmptyStringSchema,
    signature: nonEmptyStringSchema,
  })
  .strict()

export type SignedPeerDirectory = z.infer<typeof signedPeerDirectorySchema>

/** 存量设备无感领证请求（POST /api/certs/bootstrap，凭现有 Bearer 鉴权）。 */
export const certBootstrapRequestSchema = z
  .object({
    csrPem: nonEmptyStringSchema,
    tailnetIp: nonEmptyStringSchema.optional(),
    tailnetName: nonEmptyStringSchema.optional(),
    peerPort: z.number().int().min(0).max(65535).optional(),
    webEnabled: z.boolean().optional(),
    webBind: webBindModeSchema.optional(),
    webPort: portSchema.optional(),
  })
  .strict()

export type CertBootstrapRequest = z.infer<typeof certBootstrapRequestSchema>

/** 设备证书续签请求（POST /api/certs/renew）。 */
export const certRenewRequestSchema = z
  .object({
    csrPem: nonEmptyStringSchema,
    tailnetIp: nonEmptyStringSchema.optional(),
    tailnetName: nonEmptyStringSchema.optional(),
    peerPort: z.number().int().min(0).max(65535).optional(),
    webEnabled: z.boolean().optional(),
    webBind: webBindModeSchema.optional(),
    webPort: portSchema.optional(),
  })
  .strict()

export type CertRenewRequest = z.infer<typeof certRenewRequestSchema>

/** 证书签发/续签响应。 */
export const certIssueResponseSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    certPem: nonEmptyStringSchema,
    caPem: nonEmptyStringSchema,
    serial: nonEmptyStringSchema,
    expiresAt: timestampSchema,
    authorityPublicKeyPem: nonEmptyStringSchema,
    directory: signedPeerDirectorySchema,
  })
  .strict()

export type CertIssueResponse = z.infer<typeof certIssueResponseSchema>

/** 本机 `starhive web open` 一次性登录票据核销请求（POST /api/login/ticket）。 */
export const loginTicketRequestSchema = z
  .object({
    ticket: nonEmptyStringSchema.max(512),
  })
  .strict()

export type LoginTicketRequest = z.infer<typeof loginTicketRequestSchema>

// ---------------------------------------------------------------------------
// mesh.v1 Peer/Broker RPC Schema
// ---------------------------------------------------------------------------

export const peerProjectItemSchema = z
  .object({
    path: nonEmptyStringSchema,
    addedAt: timestampSchema,
  })
  .strict()

export type PeerProjectItem = z.infer<typeof peerProjectItemSchema>

export const projectsListResponseSchema = z
  .object({
    projects: z.array(peerProjectItemSchema),
  })
  .strict()

export type ProjectsListResponse = z.infer<typeof projectsListResponseSchema>

export const projectPathBodySchema = z
  .object({
    path: nonEmptyStringSchema,
  })
  .strict()

export type ProjectPathBody = z.infer<typeof projectPathBodySchema>

export const projectAddResponseSchema = z
  .object({
    project: peerProjectItemSchema,
  })
  .strict()

export type ProjectAddResponse = z.infer<typeof projectAddResponseSchema>

export const projectsChangedBodySchema = z
  .object({
    projects: z.array(peerProjectItemSchema),
  })
  .strict()

export type ProjectsChangedBody = z.infer<typeof projectsChangedBodySchema>

export const nodeWebConfigSetBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    bind: webBindModeSchema.optional(),
    port: portSchema.optional(),
  })
  .strict()

export type NodeWebConfigSetBody = z.infer<typeof nodeWebConfigSetBodySchema>

export const nodeWebConfigResponseSchema = z
  .object({
    config: nodeWebConfigSchema,
    urls: z.array(nonEmptyStringSchema),
  })
  .strict()

export type NodeWebConfigResponse = z.infer<typeof nodeWebConfigResponseSchema>

export const peerUsageQueryBodySchema = z
  .object({
    sinceMs: z.number().int().nonnegative().optional(),
  })
  .strict()

export type PeerUsageQueryBody = z.infer<typeof peerUsageQueryBodySchema>

export const peerUsageQueryResponseSchema = z
  .object({
    records: z.array(usageLedgerRecordSchema),
  })
  .strict()

export type PeerUsageQueryResponse = z.infer<typeof peerUsageQueryResponseSchema>

export const directorySyncBodySchema = z
  .object({
    directory: signedPeerDirectorySchema,
  })
  .strict()

export type DirectorySyncBody = z.infer<typeof directorySyncBodySchema>

/** Zero-Hub 节点直连 GitHub Release 三件套热更新 RPC 请求体。 */
export const brokerDirectUpdateBodySchema = z
  .object({
    updateId: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    tgzUrl: httpUrlSchema,
    manifestUrl: httpUrlSchema,
    sigUrl: httpUrlSchema,
    proxyUrl: proxyUrlSchema.optional(),
  })
  .strict()

export type BrokerDirectUpdateBody = z.infer<typeof brokerDirectUpdateBodySchema>

/** 辅助：把单设备本地项目列表转为带 deviceId 的 Project 数组。 */
export function peerProjectsToProjects(
  deviceId: string,
  items: readonly PeerProjectItem[],
): z.infer<typeof projectSchema>[] {
  return items.map(item => ({ deviceId, path: item.path, addedAt: item.addedAt }))
}
