import { z } from 'zod'

import {
  deviceCapsSchema,
  nonEmptyStringSchema,
  portSchema,
  sha256HexSchema,
  timestampSchema,
  webBindModeSchema,
} from './common.js'
import { adminAuthVerifierSchema } from './mesh.js'

/**
 * Zero-Hub Workspace 协议核心 Schema（workspace.v1，纯函数/纯类型，不碰 IO）。
 */

export const MAX_CLOCK_DRIFT_MS = 60_000
export const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000
export const MAX_PENDING_JOIN_REQUESTS = 16
export const DEFAULT_JOIN_REQUEST_TTL_MS = 24 * 60 * 60 * 1000

/** 域分隔符前缀（防跨类型签名重放攻击）。 */
export const WORKSPACE_DOMAIN_SEP = {
  member: 'starhive.ws.v1.ns1.member\n',
  delegation: 'starhive.ws.v1.ns1.delegation\n',
  revoke: 'starhive.ws.v1.ns1.revoke\n',
  webAuth: 'starhive.ws.v1.ns1.webAuth\n',
  checkpoint: 'starhive.ws.v1.ns1.checkpoint\n',
  gcFloor: 'starhive.ws.v1.ns1.gcFloor\n',
  ns2Entry: 'starhive.ws.v1.ns2.entry\n',
  joinRequest: 'starhive.ws.v1.ns3.joinRequest\n',
  joinReject: 'starhive.ws.v1.ns3.joinReject\n',
  presence: 'starhive.ws.v1.ns4.presence\n',
  webLogin: 'starhive.ws.v1.webLogin\n',
} as const

/**
 * 构造已入域设备免密登录（/api/login/device/verify）的唯一权威待签名载荷。
 * Broker 验签端与 Android/Desktop 客户端必须严格共用此格式，字段禁止包含换行或 NUL。
 */
export function buildDeviceLoginSigningPayload(input: {
  workspaceId: string
  deviceId: string
  nonce: string
}): string {
  for (const [label, value] of [
    ['workspaceId', input.workspaceId],
    ['deviceId', input.deviceId],
    ['nonce', input.nonce],
  ] as const) {
    if (value.length === 0 || /[\0\r\n]/.test(value)) {
      throw new Error(`invalid ${label} for device login signing payload`)
    }
  }
  return `${WORKSPACE_DOMAIN_SEP.webLogin}${input.workspaceId}\n${input.deviceId}\n${input.nonce}`
}

export const hlcSchema = z
  .object({
    pt: z.number().int().nonnegative(),
    lc: z.number().int().min(0).max(65_535),
    nodeId: z.string().max(128),
  })
  .strict()

export type Hlc = z.infer<typeof hlcSchema>

export const ZERO_HLC: Hlc = { pt: 0, lc: 0, nodeId: '' }

/** 严格确定性全序比较：依次比较 pt、lc、nodeId（UTF-8 码点序）。 */
export function compareHlc(a: Hlc, b: Hlc): number {
  if (a.pt !== b.pt) return a.pt < b.pt ? -1 : 1
  if (a.lc !== b.lc) return a.lc < b.lc ? -1 : 1
  if (a.nodeId === b.nodeId) return 0
  return a.nodeId < b.nodeId ? -1 : 1
}

export function isZeroHlc(hlc: Hlc): boolean {
  return hlc.pt === 0 && hlc.lc === 0 && hlc.nodeId === ''
}

export function formatHlc(hlc: Hlc): string {
  return `${hlc.pt}:${hlc.lc}:${hlc.nodeId}`
}

export const workspaceRoleSchema = z.enum(['root', 'member'])
export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>

/**
 * NS1 已签名 `member.data.role` 前向兼容校验 schema：
 * - 存量历史已签名 NS1 成员记录可能存有 `'trusted' | 'untrusted'`，未来版本亦可能引入新角色标识；
 *   放宽为受限标识符可避免旧节点在 `workspace.sync` 帧解析阶段因未知枚举直接 1002 BAD_REQUEST 断链。
 * - NS1 成员记录在合并与落盘前必须通过 Root 公钥密码学验签，因此未知角色标识不可由未授权节点伪造注入。
 * - 新写入统一使用 `workspaceRoleSchema`（`'root' | 'member'`），消费侧通过 `resolveEffectiveRole()` /
 *   `normalizeWorkspaceRole()` 将所有非 `'root'` 角色归一为 `'member'`。
 */
export const memberRecordRoleSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[a-z0-9._-]+$/)
export type MemberRecordRole = z.infer<typeof memberRecordRoleSchema>

export function normalizeWorkspaceRole(role: MemberRecordRole): WorkspaceRole {
  return role === 'root' ? 'root' : 'member'
}

/** 工作区成员设备形态：node=运行 broker 的计算/Hub 节点，client=纯桌面或移动客户端。 */
export const deviceKindSchema = z.enum(['node', 'client'])
export type DeviceKind = z.infer<typeof deviceKindSchema>

export const workspaceIdSchema = z.string().regex(/^ws_[a-z2-7]{26}$/)

/**
 * 节点特性标识（前向兼容）：接受未来版本新增的 feature 名，
 * 避免旧节点在 workspace.sync / NS4 校验时因未知特性触发 1002 BAD_REQUEST 断链；
 * 消费侧按 `isBrokerFeature` 过滤已知特性。
 */
const brokerFeatureNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/)

/** 通用签名信封工厂。 */
export function signedRecordSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z
    .object({
      data: dataSchema,
      signerDeviceId: nonEmptyStringSchema,
      signature: nonEmptyStringSchema,
    })
    .strict()
}

export interface SignedRecord<T> {
  data: T
  signerDeviceId: string
  signature: string
}

// ---------------------------------------------------------------------------
// NS1: Membership & Trust
// ---------------------------------------------------------------------------

/** 设备推送唤醒端点（仅保存无业务明文唤醒通道凭据，严禁在日志或前端接口打印 token）。 */
export const devicePushEndpointSchema = z
  .object({
    kind: z.literal('fcm'),
    token: z.string().min(1).max(4096),
    updatedAt: timestampSchema,
  })
  .strict()

export type DevicePushEndpoint = z.infer<typeof devicePushEndpointSchema>

export const memberRecordSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    deviceId: nonEmptyStringSchema,
    signPubKey: nonEmptyStringSchema,
    boxPubKey: nonEmptyStringSchema,
    role: memberRecordRoleSchema,
    deviceKind: deviceKindSchema.optional(),
    label: nonEmptyStringSchema,
    approvedAt: timestampSchema,
    approvedBy: nonEmptyStringSchema,
    hlc: hlcSchema,
  })
  .strict()

export type MemberRecord = z.infer<typeof memberRecordSchema>
export const signedMemberRecordSchema = signedRecordSchema(memberRecordSchema)
export type SignedMemberRecord = z.infer<typeof signedMemberRecordSchema>

export const trustedDelegationCertSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    deviceId: nonEmptyStringSchema,
    signPubKey: nonEmptyStringSchema,
    certEpoch: z.number().int().positive(),
    issuedAt: timestampSchema,
    hlc: hlcSchema,
  })
  .strict()

export type TrustedDelegationCert = z.infer<typeof trustedDelegationCertSchema>
export const signedTrustedDelegationCertSchema = signedRecordSchema(trustedDelegationCertSchema)
export type SignedTrustedDelegationCert = z.infer<typeof signedTrustedDelegationCertSchema>

export const revokeRecordSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    deviceId: nonEmptyStringSchema,
    revokedAt: timestampSchema,
    revokedBy: nonEmptyStringSchema,
    reason: z.string().max(256).optional(),
    hlc: hlcSchema,
  })
  .strict()

export type RevokeRecord = z.infer<typeof revokeRecordSchema>
export const signedRevokeRecordSchema = signedRecordSchema(revokeRecordSchema)
export type SignedRevokeRecord = z.infer<typeof signedRevokeRecordSchema>

export const workspaceWebAuthRecordSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    verifier: adminAuthVerifierSchema,
    epoch: z.number().int().positive(),
    hlc: hlcSchema,
  })
  .strict()

export type WorkspaceWebAuthRecord = z.infer<typeof workspaceWebAuthRecordSchema>
export const signedWorkspaceWebAuthRecordSchema = signedRecordSchema(workspaceWebAuthRecordSchema)
export type SignedWorkspaceWebAuthRecord = z.infer<typeof signedWorkspaceWebAuthRecordSchema>

export const configCheckpointRecordSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    epoch: z.number().int().positive(),
    issuedAt: timestampSchema,
    reason: z.string().max(256).optional(),
    hlc: hlcSchema,
  })
  .strict()

export type ConfigCheckpointRecord = z.infer<typeof configCheckpointRecordSchema>
export const signedConfigCheckpointRecordSchema = signedRecordSchema(configCheckpointRecordSchema)
export type SignedConfigCheckpointRecord = z.infer<typeof signedConfigCheckpointRecordSchema>

export const gcFloorRecordSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    floorHlc: hlcSchema,
    hlc: hlcSchema,
  })
  .strict()

export type GcFloorRecord = z.infer<typeof gcFloorRecordSchema>
export const signedGcFloorRecordSchema = signedRecordSchema(gcFloorRecordSchema)
export type SignedGcFloorRecord = z.infer<typeof signedGcFloorRecordSchema>

export const ns1StateSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    rootDeviceId: nonEmptyStringSchema,
    rootPubKey: nonEmptyStringSchema,
    checkpoint: signedConfigCheckpointRecordSchema,
    gcFloor: signedGcFloorRecordSchema,
    webAuth: signedWorkspaceWebAuthRecordSchema,
    members: z.record(nonEmptyStringSchema, signedMemberRecordSchema),
    delegations: z.record(nonEmptyStringSchema, signedTrustedDelegationCertSchema),
    revoked: z.record(nonEmptyStringSchema, signedRevokeRecordSchema),
  })
  .strict()

export type Ns1State = z.infer<typeof ns1StateSchema>

export const ns1DeltaSchema = z
  .object({
    checkpoint: signedConfigCheckpointRecordSchema.optional(),
    gcFloor: signedGcFloorRecordSchema.optional(),
    webAuth: signedWorkspaceWebAuthRecordSchema.optional(),
    members: z.array(signedMemberRecordSchema).optional(),
    delegations: z.array(signedTrustedDelegationCertSchema).optional(),
    revoked: z.array(signedRevokeRecordSchema).optional(),
  })
  .strict()

export type Ns1Delta = z.infer<typeof ns1DeltaSchema>

// ---------------------------------------------------------------------------
// NS2: Authoritative Config & Secrets (Delta-State CRDT)
// ---------------------------------------------------------------------------

export const NS2_BUCKETS = [
  'model',
  'instructions',
  'engines',
  'skill',
  'mcp',
  'agent',
  'secret',
  'release',
  'other',
] as const

export const ns2BucketNameSchema = z.enum(NS2_BUCKETS)
export type Ns2BucketName = z.infer<typeof ns2BucketNameSchema>

/** 将 NS2 原子 key 映射到 9 个固定一级分桶，用于分桶 Anti-Entropy 对账。 */
export function ns2BucketOfKey(key: string): Ns2BucketName {
  if (key === 'model' || key.startsWith('model.')) return 'model'
  if (key === 'instructions' || key.startsWith('instructions.')) return 'instructions'
  if (key === 'engines' || key.startsWith('engines.')) return 'engines'
  if (key.startsWith('skill:')) return 'skill'
  if (key.startsWith('mcp:')) return 'mcp'
  if (key.startsWith('agent:')) return 'agent'
  if (key.startsWith('secret:')) return 'secret'
  if (key === 'release' || key.startsWith('release.')) return 'release'
  return 'other'
}

export const sealedKeyEnvelopeSchema = z
  .object({
    ephPub: nonEmptyStringSchema,
    nonce: nonEmptyStringSchema,
    ct: nonEmptyStringSchema,
  })
  .strict()

export type SealedKeyEnvelope = z.infer<typeof sealedKeyEnvelopeSchema>

export const sealedPayloadSchema = z
  .object({
    nonce: nonEmptyStringSchema,
    ciphertext: nonEmptyStringSchema,
    sealedKeys: z.record(nonEmptyStringSchema, sealedKeyEnvelopeSchema),
  })
  .strict()

export type SealedPayload = z.infer<typeof sealedPayloadSchema>

export const blobRefSchema = z
  .object({
    sha256: sha256HexSchema,
    size: z.number().int().nonnegative(),
  })
  .strict()

export type BlobRef = z.infer<typeof blobRefSchema>

export const ns2EntryDataSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    key: nonEmptyStringSchema,
    epoch: z.number().int().positive(),
    hlc: hlcSchema,
    deleted: z.boolean(),
    mode: z.enum(['plain', 'sealed']),
    plainValue: z.unknown().optional(),
    sealed: sealedPayloadSchema.optional(),
    blobRefs: z.array(blobRefSchema).optional(),
  })
  .strict()

export type Ns2EntryData = z.infer<typeof ns2EntryDataSchema>
export const ns2EntrySchema = signedRecordSchema(ns2EntryDataSchema)
export type Ns2Entry = z.infer<typeof ns2EntrySchema>

// ---------------------------------------------------------------------------
// NS3: Pending Join Queue
// ---------------------------------------------------------------------------

export const joinRequestDataSchema = z
  .object({
    requestId: nonEmptyStringSchema,
    workspaceId: workspaceIdSchema,
    deviceId: nonEmptyStringSchema,
    signPubKey: nonEmptyStringSchema,
    boxPubKey: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    deviceKind: deviceKindSchema.optional(),
    sasCode: z.string().regex(/^\d{6}$/),
    inviteHash: sha256HexSchema,
    createdAt: timestampSchema,
    expiresAt: timestampSchema,
  })
  .strict()

export type JoinRequestData = z.infer<typeof joinRequestDataSchema>
export const signedJoinRequestSchema = signedRecordSchema(joinRequestDataSchema)
export type SignedJoinRequest = z.infer<typeof signedJoinRequestSchema>

export const joinRejectDataSchema = z
  .object({
    requestId: nonEmptyStringSchema,
    workspaceId: workspaceIdSchema,
    deviceId: nonEmptyStringSchema,
    rejectedAt: timestampSchema,
    reason: z.string().max(256).optional(),
    hlc: hlcSchema,
  })
  .strict()

export type JoinRejectData = z.infer<typeof joinRejectDataSchema>
export const signedJoinRejectSchema = signedRecordSchema(joinRejectDataSchema)
export type SignedJoinReject = z.infer<typeof signedJoinRejectSchema>

export const ns3StateSchema = z
  .object({
    requests: z.record(nonEmptyStringSchema, signedJoinRequestSchema),
    rejected: z.record(nonEmptyStringSchema, signedJoinRejectSchema),
  })
  .strict()

export type Ns3State = z.infer<typeof ns3StateSchema>

export const ns3DeltaSchema = z
  .object({
    requests: z.array(signedJoinRequestSchema).optional(),
    rejected: z.array(signedJoinRejectSchema).optional(),
  })
  .strict()

export type Ns3Delta = z.infer<typeof ns3DeltaSchema>

// ---------------------------------------------------------------------------
// NS4: Peer Presence
// ---------------------------------------------------------------------------

export const peerPresenceDataSchema = z
  .object({
    workspaceId: workspaceIdSchema,
    deviceId: nonEmptyStringSchema,
    tailnetIp: nonEmptyStringSchema.optional(),
    tailnetName: nonEmptyStringSchema.optional(),
    lanIps: z.array(nonEmptyStringSchema).optional(),
    peerPort: z.number().int().min(0).max(65535),
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    home: nonEmptyStringSchema.optional(),
    webEnabled: z.boolean(),
    webBind: webBindModeSchema.optional(),
    webPort: portSchema.optional(),
    features: z.array(brokerFeatureNameSchema).max(128),
    caps: deviceCapsSchema,
    hlc: hlcSchema,
  })
  .strict()

export type PeerPresenceData = z.infer<typeof peerPresenceDataSchema>
export const signedPeerPresenceSchema = signedRecordSchema(peerPresenceDataSchema)
export type SignedPeerPresence = z.infer<typeof signedPeerPresenceSchema>

// ---------------------------------------------------------------------------
// 完整快照（Snapshot Reset & 磁盘持久化）
// ---------------------------------------------------------------------------

export const workspaceSnapshotSchema = z
  .object({
    version: z.literal(1),
    ns1: ns1StateSchema,
    ns2: z.record(nonEmptyStringSchema, ns2EntrySchema),
    ns3: ns3StateSchema,
    ns4: z.record(nonEmptyStringSchema, signedPeerPresenceSchema),
  })
  .strict()

export type WorkspaceSnapshot = z.infer<typeof workspaceSnapshotSchema>

export const workspaceDeltaSchema = z
  .object({
    ns1: ns1DeltaSchema.optional(),
    ns2: z.array(ns2EntrySchema).optional(),
    ns3: ns3DeltaSchema.optional(),
    ns4: z.array(signedPeerPresenceSchema).optional(),
  })
  .strict()

export type WorkspaceDelta = z.infer<typeof workspaceDeltaSchema>
