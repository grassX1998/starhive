import type {
  ChatAttachment,
  CronJobUpsertInput,
  EngineName,
  HostAgentCompressResponse,
  HostAgentConfigureResponse,
  HostAgentConfirmationDismissResponse,
  HostAgentCronListResponse,
  HostAgentCronRunNowResponse,
  HostAgentCronToggleResponse,
  HostAgentCronUpsertResponse,
  HostAgentDelivery,
  HostAgentGetResponse,
  HostAgentHistoryResponse,
  HostAgentListResponse,
  HostAgentMemoryClearScopeResponse,
  HostAgentMemoryDeleteTopicResponse,
  HostAgentMemoryInspectResponse,
  HostAgentMemoryReadTopicResponse,
  HostAgentModelSelection,
  HostAgentProposalApproveResponse,
  HostAgentProposalRejectResponse,
  HostAgentProposalsListResponse,
  HostAgentQueueEditResponse,
  HostAgentReplyContext,
  HostAgentRetryResponse,
  HostAgentScope,
  HostAgentSendResponse,
  HostAgentSubscribeResponse,
  HostAgentTriggersCancelResponse,
  HostAgentTriggersListResponse,
  MemoryScopeTarget,
  ProposalStatus,
  StagingDraftEdit,
  TaskTriggerCategory,
  TaskTriggerStatus,
} from '@starhive/protocol'

import type { ConnChannelHost } from './types'

/** `hostAgent.*` 浏览器 WS RPC 客户端（hostAgent.v1）。 */
export class HostAgentRpcClient {
  constructor(private readonly host: ConnChannelHost) {}

  list(deviceId: string): Promise<HostAgentListResponse> {
    return this.host.request('hostAgent.list', { deviceId })
  }

  get(deviceId: string, scope: HostAgentScope): Promise<HostAgentGetResponse> {
    return this.host.request('hostAgent.get', { deviceId, scope })
  }

  configure(
    deviceId: string,
    input: {
      scope: HostAgentScope
      modelSelection?: HostAgentModelSelection
      memory?: string
      memoryTarget?: HostAgentScope
    },
  ): Promise<HostAgentConfigureResponse> {
    return this.host.request('hostAgent.configure', { deviceId, ...input })
  }

  subscribe(
    deviceId: string,
    scope: HostAgentScope,
    fromSeq?: number,
  ): Promise<HostAgentSubscribeResponse> {
    return this.host.request('hostAgent.subscribe', {
      deviceId,
      scope,
      ...(fromSeq !== undefined ? { fromSeq } : {}),
    })
  }

  unsubscribe(deviceId: string, hostId: string): Promise<Record<string, never>> {
    return this.host.request('hostAgent.unsubscribe', { deviceId, hostId })
  }

  history(
    deviceId: string,
    scope: HostAgentScope,
    options?: { beforeSeq?: number; aroundSeq?: number; limit?: number },
  ): Promise<HostAgentHistoryResponse> {
    return this.host.request('hostAgent.history', {
      deviceId,
      scope,
      ...(options?.beforeSeq !== undefined ? { beforeSeq: options.beforeSeq } : {}),
      ...(options?.aroundSeq !== undefined ? { aroundSeq: options.aroundSeq } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    })
  }

  /** hostAgent.queue.v1：`options.delivery` / `clientMessageId` 缺省时保持旧语义（立即落 transcript）。 */
  send(
    deviceId: string,
    scope: HostAgentScope,
    text: string,
    attachments?: readonly ChatAttachment[],
    replyTo?: HostAgentReplyContext,
    options?: { delivery?: HostAgentDelivery; clientMessageId?: string },
  ): Promise<HostAgentSendResponse> {
    return this.host.request('hostAgent.send', {
      deviceId,
      scope,
      text,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments: [...attachments] } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(options?.delivery !== undefined ? { delivery: options.delivery } : {}),
      ...(options?.clientMessageId !== undefined
        ? { clientMessageId: options.clientMessageId }
        : {}),
    })
  }

  /** hostAgent.queue.v1：编辑排队项（取消 / 转插话 / 改写），返回最新队列快照。 */
  queueEdit(
    deviceId: string,
    input: {
      scope: HostAgentScope
      clientMessageId: string
      version: number
      op: 'cancel' | 'steer' | 'replace'
      text?: string
    },
  ): Promise<HostAgentQueueEditResponse> {
    return this.host.request('hostAgent.queueEdit', {
      deviceId,
      scope: input.scope,
      clientMessageId: input.clientMessageId,
      version: input.version,
      op: input.op,
      ...(input.text !== undefined ? { text: input.text } : {}),
    })
  }

  abort(deviceId: string, scope: HostAgentScope): Promise<Record<string, never>> {
    return this.host.request('hostAgent.abort', { deviceId, scope })
  }

  retry(deviceId: string, scope: HostAgentScope): Promise<HostAgentRetryResponse> {
    return this.host.request('hostAgent.retry', { deviceId, scope })
  }

  compress(deviceId: string, scope: HostAgentScope): Promise<HostAgentCompressResponse> {
    return this.host.request('hostAgent.compress', { deviceId, scope })
  }

  dismissConfirmation(
    deviceId: string,
    chatId: string,
    targetDeviceId?: string,
  ): Promise<HostAgentConfirmationDismissResponse> {
    return this.host.request('hostAgent.confirmations.dismiss', {
      deviceId,
      chatId,
      ...(targetDeviceId !== undefined ? { targetDeviceId } : {}),
    })
  }

  listProposals(
    deviceId: string,
    scope: HostAgentScope,
    status?: ProposalStatus,
    projectPath?: string,
  ): Promise<HostAgentProposalsListResponse> {
    return this.host.request('hostAgent.proposals.list', {
      deviceId,
      scope,
      ...(status !== undefined ? { status } : {}),
      ...(projectPath !== undefined ? { projectPath } : {}),
    })
  }

  approveProposal(
    deviceId: string,
    input: {
      scope: HostAgentScope
      proposalId: string
      userNote?: string
      engine?: EngineName
      model?: string
      allowSharedInplace?: boolean
      approvedDraftIds?: string[]
      editedDrafts?: StagingDraftEdit[]
    },
  ): Promise<HostAgentProposalApproveResponse> {
    return this.host.request('hostAgent.proposals.approve', { deviceId, ...input })
  }

  rejectProposal(
    deviceId: string,
    input: {
      scope: HostAgentScope
      proposalId: string
      reason?: string
      dismissPermanently?: boolean
    },
  ): Promise<HostAgentProposalRejectResponse> {
    return this.host.request('hostAgent.proposals.reject', {
      deviceId,
      scope: input.scope,
      proposalId: input.proposalId,
      dismissPermanently: input.dismissPermanently ?? true,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    })
  }

  listCrons(deviceId: string, scope?: HostAgentScope): Promise<HostAgentCronListResponse> {
    return this.host.request('hostAgent.cron.list', {
      deviceId,
      ...(scope !== undefined ? { scope } : {}),
    })
  }

  upsertCron(deviceId: string, job: CronJobUpsertInput): Promise<HostAgentCronUpsertResponse> {
    return this.host.request('hostAgent.cron.upsert', { deviceId, job })
  }

  toggleCron(
    deviceId: string,
    jobId: string,
    enabled: boolean,
  ): Promise<HostAgentCronToggleResponse> {
    return this.host.request('hostAgent.cron.toggle', { deviceId, jobId, enabled })
  }

  deleteCron(deviceId: string, jobId: string): Promise<Record<string, never>> {
    return this.host.request('hostAgent.cron.delete', { deviceId, jobId })
  }

  runCronNow(deviceId: string, jobId: string): Promise<HostAgentCronRunNowResponse> {
    return this.host.request('hostAgent.cron.runNow', { deviceId, jobId })
  }

  listTriggers(
    deviceId: string,
    options?: {
      scope?: HostAgentScope
      status?: TaskTriggerStatus | 'active' | 'all'
      chatId?: string
      ownerChatId?: string
      category?: TaskTriggerCategory
      limit?: number
    },
  ): Promise<HostAgentTriggersListResponse> {
    return this.host.request('hostAgent.triggers.list', {
      deviceId,
      ...(options?.scope !== undefined ? { scope: options.scope } : {}),
      ...(options?.status !== undefined ? { status: options.status } : {}),
      ...(options?.chatId !== undefined ? { chatId: options.chatId } : {}),
      ...(options?.ownerChatId !== undefined ? { ownerChatId: options.ownerChatId } : {}),
      ...(options?.category !== undefined ? { category: options.category } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    })
  }

  cancelTrigger(
    deviceId: string,
    input: {
      scope?: HostAgentScope
      triggerId?: string
      chatId?: string
      ownerChatId?: string
      category?: TaskTriggerCategory
      reason?: string
    },
  ): Promise<HostAgentTriggersCancelResponse> {
    return this.host.request('hostAgent.triggers.cancel', {
      deviceId,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.triggerId !== undefined ? { triggerId: input.triggerId } : {}),
      ...(input.chatId !== undefined ? { chatId: input.chatId } : {}),
      ...(input.ownerChatId !== undefined ? { ownerChatId: input.ownerChatId } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    })
  }

  inspectMemory(
    deviceId: string,
    scope?: MemoryScopeTarget,
  ): Promise<HostAgentMemoryInspectResponse> {
    return this.host.request('hostAgent.memory.inspect', {
      deviceId,
      ...(scope !== undefined ? { scope } : {}),
    })
  }

  readMemoryTopic(
    deviceId: string,
    target: MemoryScopeTarget,
    slug: string,
  ): Promise<HostAgentMemoryReadTopicResponse> {
    return this.host.request('hostAgent.memory.readTopic', { deviceId, target, slug })
  }

  deleteMemoryTopic(
    deviceId: string,
    target: MemoryScopeTarget,
    slug: string,
  ): Promise<HostAgentMemoryDeleteTopicResponse> {
    return this.host.request('hostAgent.memory.deleteTopic', { deviceId, target, slug })
  }

  clearMemoryScope(
    deviceId: string,
    target: MemoryScopeTarget,
  ): Promise<HostAgentMemoryClearScopeResponse> {
    return this.host.request('hostAgent.memory.clearScope', { deviceId, target })
  }
}
