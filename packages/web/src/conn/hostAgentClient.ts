import type {
  ChatAttachment,
  HostAgentClearResponse,
  HostAgentCompressResponse,
  HostAgentConfigureResponse,
  HostAgentConfirmationDismissResponse,
  HostAgentDelivery,
  HostAgentGetResponse,
  HostAgentHistoryResponse,
  HostAgentListResponse,
  HostAgentMemoryClearScopeResponse,
  HostAgentMemoryDeleteTopicResponse,
  HostAgentMemoryInspectResponse,
  HostAgentMemoryReadTopicResponse,
  HostAgentModelSelection,
  HostAgentQueueEditResponse,
  HostAgentReplyContext,
  HostAgentRetryResponse,
  HostAgentScope,
  HostAgentSendResponse,
  HostAgentSubscribeResponse,
  HostAgentTriggersCancelResponse,
  HostAgentTriggersListResponse,
  MemoryScopeTarget,
  TaskTriggerCategory,
  TaskTriggerStatus,
} from '@starhive/protocol'

import type { ConnChannelHost } from './types'

/**
 * 面向 Bot 会话视图的 Host Agent 通道契约（由 `createBotConnectionAdapter` 通过 `bot.rpc` 实现；
 * 仅 4 个 `hostAgent.memory.*` 直接走设备级 `HostAgentRpcClient`）。
 */
export interface HostAgentSessionClient {
  list(deviceId: string): Promise<HostAgentListResponse>
  get(deviceId: string, scope: HostAgentScope): Promise<HostAgentGetResponse>
  configure(
    deviceId: string,
    input: {
      scope: HostAgentScope
      modelSelection?: HostAgentModelSelection
      memory?: string
      memoryTarget?: HostAgentScope
    },
  ): Promise<HostAgentConfigureResponse>
  subscribe(
    deviceId: string,
    scope: HostAgentScope,
    fromSeq?: number,
  ): Promise<HostAgentSubscribeResponse>
  unsubscribe(deviceId: string, hostId: string): Promise<Record<string, never>>
  history(
    deviceId: string,
    scope: HostAgentScope,
    options?: { beforeSeq?: number; aroundSeq?: number; limit?: number },
  ): Promise<HostAgentHistoryResponse>
  send(
    deviceId: string,
    scope: HostAgentScope,
    text: string,
    attachments?: readonly ChatAttachment[],
    replyTo?: HostAgentReplyContext,
    options?: { delivery?: HostAgentDelivery; clientMessageId?: string },
  ): Promise<HostAgentSendResponse>
  queueEdit(
    deviceId: string,
    input: {
      scope: HostAgentScope
      clientMessageId: string
      version: number
      op: 'cancel' | 'steer' | 'replace'
      text?: string
    },
  ): Promise<HostAgentQueueEditResponse>
  abort(deviceId: string, scope: HostAgentScope): Promise<Record<string, never>>
  retry(deviceId: string, scope: HostAgentScope): Promise<HostAgentRetryResponse>
  compress(deviceId: string, scope: HostAgentScope): Promise<HostAgentCompressResponse>
  clear(deviceId: string, scope: HostAgentScope): Promise<HostAgentClearResponse>
  dismissConfirmation(
    deviceId: string,
    chatId: string,
    targetDeviceId?: string,
  ): Promise<HostAgentConfirmationDismissResponse>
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
  ): Promise<HostAgentTriggersListResponse>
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
  ): Promise<HostAgentTriggersCancelResponse>
  inspectMemory(
    deviceId: string,
    scope?: MemoryScopeTarget,
  ): Promise<HostAgentMemoryInspectResponse>
  readMemoryTopic(
    deviceId: string,
    target: MemoryScopeTarget,
    slug: string,
  ): Promise<HostAgentMemoryReadTopicResponse>
  deleteMemoryTopic(
    deviceId: string,
    target: MemoryScopeTarget,
    slug: string,
  ): Promise<HostAgentMemoryDeleteTopicResponse>
  clearMemoryScope(
    deviceId: string,
    target: MemoryScopeTarget,
  ): Promise<HostAgentMemoryClearScopeResponse>
}

/** `hostAgent.memory.*` 浏览器 WS RPC 客户端（单机控制面已统一迁至 `bot.rpc`）。 */
export class HostAgentRpcClient {
  constructor(private readonly host: ConnChannelHost) {}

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
