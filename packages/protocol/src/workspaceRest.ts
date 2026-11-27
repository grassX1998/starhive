import { z } from 'zod'

import { nonEmptyStringSchema, timestampSchema } from './common.js'
import { httpUrlSchema } from './releases.js'
import { workspaceIdSchema, workspaceRoleSchema } from './workspace.js'

/** Workspace 成员展示项（GET /api/workspace/status）。 */
export const workspaceMemberViewSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    label: nonEmptyStringSchema,
    role: workspaceRoleSchema,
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
    role: z.enum(['root', 'trusted', 'untrusted', 'revoked', 'unknown']),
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
    inviteCode: nonEmptyStringSchema,
    inviteHash: nonEmptyStringSchema,
    expiresAt: timestampSchema,
  })
  .strict()

export type WorkspaceInviteResponse = z.infer<typeof workspaceInviteResponseSchema>

/** POST /api/workspace/join-requests/:requestId/approve */
export const workspaceApproveJoinRequestSchema = z
  .object({
    role: z.enum(['trusted', 'untrusted']),
    label: nonEmptyStringSchema.optional(),
  })
  .strict()

export type WorkspaceApproveJoinRequest = z.infer<typeof workspaceApproveJoinRequestSchema>

export const workspaceApproveJoinResponseSchema = z
  .object({
    approved: z.literal(true),
    deviceId: nonEmptyStringSchema,
    role: z.enum(['trusted', 'untrusted']),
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

/** Zero-Hub 节点直连 GitHub Release 三件套热更新 RPC 请求体。 */
export const brokerDirectUpdateBodySchema = z
  .object({
    updateId: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    tgzUrl: httpUrlSchema,
    manifestUrl: httpUrlSchema,
    sigUrl: httpUrlSchema,
    proxyUrl: httpUrlSchema.optional(),
  })
  .strict()

export type BrokerDirectUpdateBody = z.infer<typeof brokerDirectUpdateBodySchema>
