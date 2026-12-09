import {
  desktopStatusResponseSchema,
  tailnetPolicyPublishResponseSchema,
  tailnetPolicySimulateResponseSchema,
  tailnetPolicyStateResponseSchema,
  tailnetPolicyValidateResponseSchema,
  workspaceApproveJoinResponseSchema,
  workspaceInviteResponseSchema,
  workspaceRejectJoinResponseSchema,
  workspaceRevokeMemberResponseSchema,
  workspaceStatusResponseSchema,
  type DesktopAttachLocalRequest,
  type DesktopPairImportBundleRequest,
  type DesktopPairStartRequest,
  type DesktopStatusResponse,
  type TailnetPolicyModel,
  type TailnetPolicyPublishRequest,
  type TailnetPolicyPublishResponse,
  type TailnetPolicyRollbackRequest,
  type TailnetPolicySimulateRequest,
  type TailnetPolicySimulateResponse,
  type TailnetPolicyStateResponse,
  type TailnetPolicyValidateResponse,
  type WorkspaceApproveJoinRequest,
  type WorkspaceApproveJoinResponse,
  type WorkspaceInviteResponse,
  type WorkspaceRejectJoinResponse,
  type WorkspaceRevokeMemberResponse,
  type WorkspaceStatusResponse,
} from '@starhive/protocol'

import type { ApiRequestFn } from './transport'

/** Tailnet 策略与 Zero-Hub Workspace 成员管理 REST 域客户端。 */
export class WorkspaceApi {
  constructor(private readonly request: ApiRequestFn) {}

  getTailnetPolicy(): Promise<TailnetPolicyStateResponse> {
    return this.request('GET', '/api/tailnet/policy', tailnetPolicyStateResponseSchema)
  }

  validateTailnetPolicy(model: TailnetPolicyModel): Promise<TailnetPolicyValidateResponse> {
    return this.request('POST', '/api/tailnet/policy/validate', tailnetPolicyValidateResponseSchema, {
      model,
    })
  }

  publishTailnetPolicy(body: TailnetPolicyPublishRequest): Promise<TailnetPolicyPublishResponse> {
    return this.request('PUT', '/api/tailnet/policy', tailnetPolicyPublishResponseSchema, body)
  }

  rollbackTailnetPolicy(body: TailnetPolicyRollbackRequest): Promise<TailnetPolicyPublishResponse> {
    return this.request(
      'POST',
      '/api/tailnet/policy/rollback',
      tailnetPolicyPublishResponseSchema,
      body,
    )
  }

  simulateTailnetPolicy(body: TailnetPolicySimulateRequest): Promise<TailnetPolicySimulateResponse> {
    return this.request(
      'POST',
      '/api/tailnet/policy/simulate',
      tailnetPolicySimulateResponseSchema,
      body,
    )
  }

  getWorkspaceStatus(): Promise<WorkspaceStatusResponse> {
    return this.request('GET', '/api/workspace/status', workspaceStatusResponseSchema)
  }

  createWorkspaceInvite(ttlMs?: number): Promise<WorkspaceInviteResponse> {
    return this.request(
      'POST',
      '/api/workspace/invites',
      workspaceInviteResponseSchema,
      ttlMs !== undefined ? { ttlMs } : {},
    )
  }

  approveWorkspaceJoin(
    requestId: string,
    body: WorkspaceApproveJoinRequest,
  ): Promise<WorkspaceApproveJoinResponse> {
    return this.request(
      'POST',
      `/api/workspace/join-requests/${encodeURIComponent(requestId)}/approve`,
      workspaceApproveJoinResponseSchema,
      body,
    )
  }

  rejectWorkspaceJoin(requestId: string, reason?: string): Promise<WorkspaceRejectJoinResponse> {
    return this.request(
      'POST',
      `/api/workspace/join-requests/${encodeURIComponent(requestId)}/reject`,
      workspaceRejectJoinResponseSchema,
      reason !== undefined ? { reason } : {},
    )
  }

  revokeWorkspaceMember(
    deviceId: string,
    reason?: string,
  ): Promise<WorkspaceRevokeMemberResponse> {
    return this.request(
      'POST',
      `/api/workspace/members/${encodeURIComponent(deviceId)}/revoke`,
      workspaceRevokeMemberResponseSchema,
      reason !== undefined ? { reason } : {},
    )
  }

  getDesktopStatus(): Promise<DesktopStatusResponse> {
    return this.request('GET', '/api/desktop/status', desktopStatusResponseSchema)
  }

  startDesktopPairing(body: DesktopPairStartRequest): Promise<DesktopStatusResponse> {
    return this.request('POST', '/api/desktop/pair/start', desktopStatusResponseSchema, body)
  }

  cancelDesktopPairing(): Promise<DesktopStatusResponse> {
    return this.request('POST', '/api/desktop/pair/cancel', desktopStatusResponseSchema, {})
  }

  importDesktopBundle(body: DesktopPairImportBundleRequest): Promise<DesktopStatusResponse> {
    return this.request('POST', '/api/desktop/pair/import-bundle', desktopStatusResponseSchema, body)
  }

  attachDesktopLocalBroker(body: DesktopAttachLocalRequest = {}): Promise<DesktopStatusResponse> {
    return this.request('POST', '/api/desktop/local-broker/attach', desktopStatusResponseSchema, body)
  }
}
