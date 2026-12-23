import { z } from 'zod'

import { nonEmptyStringSchema, portSchema, timestampSchema } from './common.js'
import {
  deviceKindSchema,
  signedJoinRequestSchema,
  workspaceIdSchema,
  workspaceRoleSchema,
  workspaceSnapshotSchema,
} from './workspace.js'

/** TLS SPKI SHA-256 公钥钉扎格式（`sha256//<43 base64 chars>[=]`）。 */
export const spkiPinSchema = z.string().regex(/^sha256\/\/[A-Za-z0-9+/]{43}=?$/)

const boundedSecretSchema = z.string().min(1).max(512)
const boundedTokenSchema = z.string().min(1).max(4096)

/** 配对邀请令牌中携带的入域可达端点（含 :8445 PeerServer 端口与可选 :8443 Web 端口）。 */
export const pairingEndpointSchema = z
  .object({
    host: z.string().min(1).max(255),
    port: portSchema,
    webPort: portSchema.optional(),
  })
  .strict()

export type PairingEndpoint = z.infer<typeof pairingEndpointSchema>

/** `starhive-pair-v2` 中可选的紧凑私有 Tailnet 引导载荷（绝不含完整 CA PEM，仅携带 32B 指纹与一次性 preAuthKey）。 */
export const pairingTailnetBootstrapSchema = z
  .object({
    /** 控制面域名（如 `control.hive.internal`）。 */
    h: z.string().min(1).max(255),
    /** 控制面或中继入口 IP。 */
    ip: z.string().min(1).max(64),
    /** 控制面 HTTPS 端口（如 8444）。 */
    p: portSchema,
    /** 控制面证书 SPKI SHA-256 钉扎（`sha256//<44b64>`）。 */
    pin: spkiPinSchema,
    /** 私有 CA 证书 DER SHA-256（32B base64url，用于拉取 `/bootstrap/ca.crt` 后校验）。 */
    ca: z.string().regex(/^[A-Za-z0-9_-]{43,44}$/),
    /** 一次性、不可复用、绑定 `tag:starhive-client` 的 Headscale preAuthKey。 */
    k: boundedSecretSchema,
  })
  .strict()

export type PairingTailnetBootstrap = z.infer<typeof pairingTailnetBootstrapSchema>

/** `starhive-pair-v1:<base64url>` 解码后的结构化配对载荷（含 SPKI 公钥钉扎防 MITM）。 */
export const workspacePairingTokenV1PayloadSchema = z
  .object({
    v: z.literal(1),
    workspaceId: workspaceIdSchema,
    endpoints: z.array(pairingEndpointSchema).min(1).max(8),
    serverPin: spkiPinSchema,
    webServerPin: spkiPinSchema.optional(),
    inviteCode: boundedSecretSchema,
    expiresAt: timestampSchema,
  })
  .strict()

export type WorkspacePairingTokenV1Payload = z.infer<typeof workspacePairingTokenV1PayloadSchema>

/**
 * `starhive-pair-v2:<base64url>` 解码后的紧凑配对载荷：
 * - 新增 `lanEndpoints` 局域网候选地址与可选 `tn` 私有 Tailnet 引导载荷；
 * - 若 `webServerPin === serverPin`，编码端省略 `webServerPin`（客户端默认回退 `serverPin`）。
 */
export const workspacePairingTokenV2PayloadSchema = z
  .object({
    v: z.literal(2),
    workspaceId: workspaceIdSchema,
    endpoints: z.array(pairingEndpointSchema).max(8),
    lanEndpoints: z.array(pairingEndpointSchema).max(8).optional(),
    serverPin: spkiPinSchema,
    webServerPin: spkiPinSchema.optional(),
    inviteCode: boundedSecretSchema,
    expiresAt: timestampSchema,
    tn: pairingTailnetBootstrapSchema.optional(),
  })
  .strict()
  .refine(
    data =>
      data.endpoints.length > 0 || (data.lanEndpoints !== undefined && data.lanEndpoints.length > 0),
    { message: 'at least one endpoint or lanEndpoint is required' },
  )

export type WorkspacePairingTokenV2Payload = z.infer<typeof workspacePairingTokenV2PayloadSchema>

/** 统一配对载荷联合类型（兼容 `starhive-pair-v1` 与 `starhive-pair-v2`）。 */
export const workspacePairingTokenPayloadSchema = z.union([
  workspacePairingTokenV1PayloadSchema,
  workspacePairingTokenV2PayloadSchema,
])

export type WorkspacePairingTokenPayload = z.infer<typeof workspacePairingTokenPayloadSchema>

/** Workspace 成员展示项（GET /api/workspace/status）。 */
export const workspaceMemberViewSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    label: nonEmptyStringSchema,
    role: workspaceRoleSchema,
    deviceKind: deviceKindSchema.optional(),
    revoked: z.boolean(),
    approvedAt: timestampSchema,
    approvedBy: nonEmptyStringSchema,
  })
  .strict()

export type WorkspaceMemberView = z.infer<typeof workspaceMemberViewSchema>

/** Workspace 待审批入域请求展示项（NS3）。 */
export const workspacePendingJoinViewSchema = z
  .object({
    requestId: nonEmptyStringSchema,
    deviceId: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    deviceKind: deviceKindSchema.optional(),
    sasCode: z.string().regex(/^\d{6}$/),
    signPubKey: nonEmptyStringSchema,
    boxPubKey: nonEmptyStringSchema,
    createdAt: timestampSchema,
    expiresAt: timestampSchema,
  })
  .strict()

export type WorkspacePendingJoinView = z.infer<typeof workspacePendingJoinViewSchema>

/** GET /api/workspace/status：当前节点 Zero-Hub 工作区成员、角色与待审批队列。 */
export const workspaceStatusResponseSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    deviceId: nonEmptyStringSchema,
    role: z.enum(['root', 'member', 'revoked', 'unknown']),
    canWrite: z.boolean(),
    isRoot: z.boolean(),
    configEpoch: z.number().int().positive(),
    memberCount: z.number().int().nonnegative(),
    revokedCount: z.number().int().nonnegative(),
    pendingJoinCount: z.number().int().nonnegative(),
    members: z.array(workspaceMemberViewSchema),
    pendingRequests: z.array(workspacePendingJoinViewSchema),
  })
  .strict()

export type WorkspaceStatusResponse = z.infer<typeof workspaceStatusResponseSchema>

/** POST /api/workspace/invites：生成一次性入域邀请码（不授予审批权）。 */
export const workspaceInviteRequestSchema = z
  .object({
    ttlMs: z.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
  })
  .strict()

export const workspaceInviteResponseSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    inviteCode: boundedSecretSchema,
    inviteHash: boundedSecretSchema,
    expiresAt: timestampSchema,
    /** 一体化配对令牌（`starhive-pair-v2:<base64url>`，兼容 `v1`），可直接复制或渲染二维码供桌面/Android 配对。 */
    pairingToken: boundedTokenSchema.optional(),
    serverPin: spkiPinSchema.optional(),
    endpoints: z.array(pairingEndpointSchema).max(8).optional(),
    lanEndpoints: z.array(pairingEndpointSchema).max(8).optional(),
  })
  .strict()

export type WorkspaceInviteResponse = z.infer<typeof workspaceInviteResponseSchema>

/** POST /peer/pair/request（未入域新设备提交自签名 JoinRequest，SPKI 钉扎 TLS 保护）。 */
export const workspacePairSubmitRequestSchema = z
  .object({
    inviteCode: boundedSecretSchema,
    request: signedJoinRequestSchema,
  })
  .strict()

export type WorkspacePairSubmitRequest = z.infer<typeof workspacePairSubmitRequestSchema>

export const workspacePairSubmitResponseSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    sasCode: z.string().regex(/^\d{6}$/),
    status: z.literal('pending'),
    expiresAt: timestampSchema,
    pollToken: boundedSecretSchema,
  })
  .strict()

export type WorkspacePairSubmitResponse = z.infer<typeof workspacePairSubmitResponseSchema>

/** GET /peer/pair/status/:requestId（凭 Bearer pollToken 轮询审批结果，approved 时一次性下发快照）。 */
export const workspacePairStatusResponseSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('pending'),
      sasCode: z.string().regex(/^\d{6}$/),
      expiresAt: timestampSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('rejected'),
      reason: z.string().max(256).optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal('expired'),
    })
    .strict(),
  z
    .object({
      status: z.literal('approved'),
      role: z.enum(['member', 'trusted', 'untrusted']),
      snapshot: workspaceSnapshotSchema,
      trustKeys: z.array(nonEmptyStringSchema),
    })
    .strict(),
])

export type WorkspacePairStatusResponse = z.infer<typeof workspacePairStatusResponseSchema>

/** 桌面/移动宿主配对向导本地状态（GET /api/desktop/status）。 */
export const desktopPairingStateSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('idle') }).strict(),
  z
    .object({
      phase: z.literal('pending'),
      requestId: nonEmptyStringSchema,
      sasCode: z.string().regex(/^\d{6}$/),
      workspaceId: workspaceIdSchema,
      expiresAt: timestampSchema,
    })
    .strict(),
  z
    .object({
      phase: z.literal('approved'),
      workspaceId: workspaceIdSchema,
      deviceId: nonEmptyStringSchema,
      role: workspaceRoleSchema,
    })
    .strict(),
  z
    .object({
      phase: z.literal('failed'),
      message: nonEmptyStringSchema,
    })
    .strict(),
])

export type DesktopPairingState = z.infer<typeof desktopPairingStateSchema>

export const desktopStatusResponseSchema = z
  .object({
    mode: z.enum(['paired', 'unpaired', 'attached']),
    localBrokerAvailable: z.boolean(),
    pairing: desktopPairingStateSchema,
  })
  .strict()

export type DesktopStatusResponse = z.infer<typeof desktopStatusResponseSchema>

export const desktopPairStartRequestSchema = z
  .object({
    pairingToken: boundedTokenSchema,
    label: z.string().min(1).max(128).optional(),
  })
  .strict()

export type DesktopPairStartRequest = z.infer<typeof desktopPairStartRequestSchema>

export const desktopPairImportBundleRequestSchema = z
  .object({
    bundleJson: nonEmptyStringSchema,
  })
  .strict()

export type DesktopPairImportBundleRequest = z.infer<typeof desktopPairImportBundleRequestSchema>

export const desktopAttachLocalRequestSchema = z
  .object({
    brokerRoot: nonEmptyStringSchema.optional(),
  })
  .strict()

export type DesktopAttachLocalRequest = z.infer<typeof desktopAttachLocalRequestSchema>

/** POST /api/workspace/join-requests/:requestId/approve */
export const workspaceApproveJoinRequestSchema = z
  .object({
    role: z.enum(['member', 'trusted', 'untrusted']).default('member'),
    label: nonEmptyStringSchema.optional(),
  })
  .strict()

export type WorkspaceApproveJoinRequest = z.infer<typeof workspaceApproveJoinRequestSchema>

export const workspaceApproveJoinResponseSchema = z
  .object({
    approved: z.literal(true),
    deviceId: nonEmptyStringSchema,
    role: z.literal('member'),
  })
  .strict()

export type WorkspaceApproveJoinResponse = z.infer<typeof workspaceApproveJoinResponseSchema>

/** POST /api/workspace/join-requests/:requestId/reject */
export const workspaceRejectJoinRequestSchema = z
  .object({
    reason: z.string().max(256).optional(),
  })
  .strict()

export const workspaceRejectJoinResponseSchema = z
  .object({
    rejected: z.literal(true),
    requestId: nonEmptyStringSchema,
  })
  .strict()

export type WorkspaceRejectJoinResponse = z.infer<typeof workspaceRejectJoinResponseSchema>

/** POST /api/workspace/members/:deviceId/revoke */
export const workspaceRevokeMemberRequestSchema = z
  .object({
    reason: z.string().max(256).optional(),
  })
  .strict()

export const workspaceRevokeMemberResponseSchema = z
  .object({
    revoked: z.literal(true),
    deviceId: nonEmptyStringSchema,
  })
  .strict()

export type WorkspaceRevokeMemberResponse = z.infer<typeof workspaceRevokeMemberResponseSchema>
