import type {
  EngineName,
  FlowStagingDraft,
  FlowTrustTier,
  HostAgentId,
  HostAgentScope,
  ScenarioFlowUpsertInput,
  TaskTriggerOrigin,
} from '@starhive/protocol'

/**
 * PR 3 -> PR 4 过渡类型占位（后端协议与 RPC 已在 PR 3 移除，PR 4 将彻底移除前端提案组件与本文件）。
 */
export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'dispatched'
export type ProposalSeverity = 'low' | 'medium' | 'high' | 'critical'
export type ProposalApplyAction = 'dispatch_task' | 'upsert_flow'

export interface HostProposal {
  id: string
  hostId: HostAgentId
  scope: HostAgentScope
  status: ProposalStatus
  title: string
  category: string
  severity: ProposalSeverity
  fingerprint: string
  summary: string
  context: string
  proposedPlan: string
  affectedFiles: string[]
  verificationPlan?: string
  suggestedEngine?: EngineName
  sourceCronJobId?: string
  sourceScoutChatId?: string
  dispatchedTaskChatId?: string
  userNote?: string
  rejectedReason?: string
  occurrenceCount?: number
  evidenceRefs?: string[]
  applyAction?: ProposalApplyAction
  draftFlow?: ScenarioFlowUpsertInput
  targetBotId?: string
  adoptedAt?: string
  trustTier?: FlowTrustTier
  taintSources?: string[]
  triggerOrigin?: TaskTriggerOrigin
  stagingDrafts?: FlowStagingDraft[]
  createdAt: string
  updatedAt: string
}

export interface HostAgentProposalsListResponse {
  proposals: HostProposal[]
}

export interface HostAgentProposalApproveResponse {
  proposal: HostProposal
  taskChatId?: string
}

export interface HostAgentProposalRejectResponse {
  proposal: HostProposal
}
