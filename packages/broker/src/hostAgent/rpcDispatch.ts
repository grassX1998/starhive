import type {
  ChatAttachment,
  CronJob,
  CronJobUpsertInput,
  CronRunRecord,
  HostAgentCronListResponse,
  HostAgentCronRunNowResponse,
  HostAgentCronToggleResponse,
  HostAgentCronUpsertResponse,
  HostAgentMemoryClearScopeResponse,
  HostAgentMemoryDeleteTopicResponse,
  HostAgentMemoryInspectResponse,
  HostAgentMemoryReadTopicResponse,
  HostAgentModelSelection,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentStreamEvent,
  HostAgentTriggersCancelResponse,
  HostAgentTriggersListResponse,
  HostProposal,
  MemoryScopeTarget,
  TaskTriggerCategory,
  TaskTriggerStatus,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import type { HostSendQueueInput } from './queueOrchestrator.js'
import { DEVICE_HOST_SCOPE, hostIdForScope, normalizeProjectPath } from './storeHelpers.js'

/**
 * @deprecated 3-day compatibility window — forwards legacy `cron.*` RPCs to Unified Flow.
 */
export interface HostCronBridge {
  list(scope?: HostAgentScope): { jobs: CronJob[]; recentRuns: CronRunRecord[] }
  upsert(input: CronJobUpsertInput, callerScope?: HostAgentScope): CronJob | Promise<CronJob>
  toggle(jobId: string, enabled: boolean, callerScope?: HostAgentScope): CronJob | Promise<CronJob>
  delete(
    jobId: string,
    callerScope?: HostAgentScope,
  ): HostAgentScope | null | Promise<HostAgentScope | null>
  runNow(jobId: string, callerScope?: HostAgentScope, signal?: AbortSignal): Promise<CronRunRecord>
  startNow?(jobId: string, callerScope?: HostAgentScope): CronRunRecord
  countEnabled(scope?: HostAgentScope): number
}

export interface HostAgentDispatchTarget {
  listAgents(): Promise<unknown>
  getAgent(scope: HostAgentScope): Promise<unknown>
  configureAgent(input: {
    scope: HostAgentScope
    modelSelection?: HostAgentModelSelection
    memory?: string
    memoryTarget?: HostAgentScope
  }): Promise<unknown>
  subscribeAgent(scope: HostAgentScope, fromSeq?: number): Promise<unknown>
  getHistory(
    scope: HostAgentScope,
    options?: { beforeSeq?: number; aroundSeq?: number; limit?: number },
  ): Promise<unknown>
  sendUserMessage(
    scope: HostAgentScope,
    text: string,
    attachments?: readonly ChatAttachment[],
    replyTo?: HostAgentReplyContext,
  ): Promise<unknown>
  sendUserMessageWithDelivery(scope: HostAgentScope, input: HostSendQueueInput): Promise<unknown> | unknown
  queueEdit(input: {
    scope: HostAgentScope
    clientMessageId: string
    version: number
    op: 'cancel' | 'steer' | 'replace'
    text?: string
  }): unknown
  abortTurn(scope: HostAgentScope): void | Promise<void>
  retryLastFailedTurn(scope: HostAgentScope): Promise<unknown>
  compressNow(scope: HostAgentScope): Promise<unknown>
  dismissConfirmation(chatId: string, targetDeviceId?: string): Promise<unknown>
  listProposals(
    scope: HostAgentScope,
    status?: HostProposal['status'],
    projectPath?: string,
  ): unknown
  approveProposal(input: {
    scope: HostAgentScope
    proposalId: string
    userNote?: string
    engine?: HostProposal['suggestedEngine']
    model?: string
    allowSharedInplace?: boolean
    approvedDraftIds?: string[]
    editedDrafts?: import('@starhive/protocol').StagingDraftEdit[]
  }): Promise<unknown>
  rejectProposal(input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  }): Promise<unknown>
  getCronBridge(): HostCronBridge | null
  listTriggers?: (input: {
    scope?: HostAgentScope
    status?: TaskTriggerStatus | 'active' | 'all'
    chatId?: string
    ownerChatId?: string
    category?: TaskTriggerCategory
    limit?: number
  }) => Promise<HostAgentTriggersListResponse>
  cancelTriggers?: (input: {
    scope?: HostAgentScope
    triggerId?: string
    chatId?: string
    ownerChatId?: string
    category?: TaskTriggerCategory
    reason?: string
  }) => Promise<HostAgentTriggersCancelResponse>
  memoryInspect?: (scope?: MemoryScopeTarget) => HostAgentMemoryInspectResponse
  memoryReadTopic?: (target: MemoryScopeTarget, slug: string) => HostAgentMemoryReadTopicResponse
  memoryDeleteTopic?: (target: MemoryScopeTarget, slug: string) => HostAgentMemoryDeleteTopicResponse
  memoryClearScope?: (target: MemoryScopeTarget) => HostAgentMemoryClearScopeResponse
  emitEvent(scope: HostAgentScope, event: HostAgentStreamEvent): void
}

export async function dispatchHostAgentRpc(
  target: HostAgentDispatchTarget,
  op: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const requireCron = (): HostCronBridge => {
    const bridge = target.getCronBridge()
    if (bridge === null) throw new Error('Cron 调度器未启用')
    return bridge
  }

  switch (op) {
    case 'hostAgent.list':
      return target.listAgents()
    case 'hostAgent.get':
      return target.getAgent(body.scope as HostAgentScope)
    case 'hostAgent.configure':
      return target.configureAgent(
        body as {
          scope: HostAgentScope
          modelSelection?: HostAgentModelSelection
          memory?: string
          memoryTarget?: HostAgentScope
        },
      )
    case 'hostAgent.subscribe':
      return target.subscribeAgent(body.scope as HostAgentScope, body.fromSeq as number | undefined)
    case 'hostAgent.unsubscribe':
      return {}
    case 'hostAgent.history':
      return target.getHistory(body.scope as HostAgentScope, {
        ...(body.beforeSeq !== undefined ? { beforeSeq: body.beforeSeq as number } : {}),
        ...(body.aroundSeq !== undefined ? { aroundSeq: body.aroundSeq as number } : {}),
        ...(body.limit !== undefined ? { limit: body.limit as number } : {}),
      })
    case 'hostAgent.send': {
      if (body.delivery === undefined) {
        if (body.clientMessageId !== undefined) {
          throw new BrokerRequestError(
            'BAD_REQUEST',
            'hostAgent.send 携带 clientMessageId 时必须同时提供 delivery',
          )
        }
        return target.sendUserMessage(
          body.scope as HostAgentScope,
          body.text as string,
          body.attachments as ChatAttachment[] | undefined,
          body.replyTo as HostAgentReplyContext | undefined,
        )
      }
      return target.sendUserMessageWithDelivery(body.scope as HostAgentScope, {
        text: body.text as string,
        delivery: body.delivery as HostSendQueueInput['delivery'],
        ...(body.clientMessageId !== undefined
          ? { clientMessageId: body.clientMessageId as string }
          : {}),
        ...(body.attachments !== undefined
          ? { attachments: body.attachments as ChatAttachment[] }
          : {}),
        ...(body.replyTo !== undefined ? { replyTo: body.replyTo as HostAgentReplyContext } : {}),
      })
    }
    case 'hostAgent.queueEdit':
      return target.queueEdit(
        body as {
          scope: HostAgentScope
          clientMessageId: string
          version: number
          op: 'cancel' | 'steer' | 'replace'
          text?: string
        },
      )
    case 'hostAgent.abort':
      await target.abortTurn(body.scope as HostAgentScope)
      return {}
    case 'hostAgent.retry':
      return target.retryLastFailedTurn(body.scope as HostAgentScope)
    case 'hostAgent.compress':
      return target.compressNow(body.scope as HostAgentScope)
    case 'hostAgent.confirmations.dismiss':
      return target.dismissConfirmation(
        body.chatId as string,
        body.targetDeviceId as string | undefined,
      )
    case 'hostAgent.proposals.list':
      return target.listProposals(
        body.scope as HostAgentScope,
        body.status as HostProposal['status'] | undefined,
        body.projectPath as string | undefined,
      )
    case 'hostAgent.proposals.approve':
      return target.approveProposal(
        body as {
          scope: HostAgentScope
          proposalId: string
          userNote?: string
          engine?: HostProposal['suggestedEngine']
          model?: string
          allowSharedInplace?: boolean
          approvedDraftIds?: string[]
    editedDrafts?: import('@starhive/protocol').StagingDraftEdit[]
        },
      )
    case 'hostAgent.proposals.reject':
      return target.rejectProposal(
        body as {
          scope: HostAgentScope
          proposalId: string
          reason?: string
          dismissPermanently?: boolean
        },
      )
    /** @deprecated 3-day compatibility window — forwards to Unified Flow via HostCronBridge. */
    case 'hostAgent.cron.list': {
      const projectPath = body.projectPath as string | undefined
      const effectiveScope =
        projectPath !== undefined
          ? ({ kind: 'project', projectPath: normalizeProjectPath(projectPath) } as const)
          : (body.scope as HostAgentScope | undefined)
      const list: HostAgentCronListResponse = requireCron().list(effectiveScope)
      return list
    }
    case 'hostAgent.cron.upsert': {
      const cron = requireCron()
      const job = await cron.upsert(body.job as CronJobUpsertInput)
      const res: HostAgentCronUpsertResponse = { job }
      target.emitEvent(DEVICE_HOST_SCOPE, {
        type: 'crons_changed',
        jobs: cron.list(DEVICE_HOST_SCOPE).jobs,
      })
      return res
    }
    case 'hostAgent.cron.toggle': {
      const cron = requireCron()
      const job = await cron.toggle(body.jobId as string, body.enabled as boolean)
      const res: HostAgentCronToggleResponse = { job }
      target.emitEvent(DEVICE_HOST_SCOPE, {
        type: 'crons_changed',
        jobs: cron.list(DEVICE_HOST_SCOPE).jobs,
      })
      return res
    }
    case 'hostAgent.cron.delete': {
      const cron = requireCron()
      const deletedScope = await cron.delete(body.jobId as string)
      if (deletedScope !== null) {
        target.emitEvent(DEVICE_HOST_SCOPE, {
          type: 'crons_changed',
          jobs: cron.list(DEVICE_HOST_SCOPE).jobs,
        })
      }
      return {}
    }
    case 'hostAgent.cron.runNow': {
      const cron = requireCron()
      const run = cron.startNow !== undefined ? cron.startNow(body.jobId as string) : await cron.runNow(body.jobId as string)
      const res: HostAgentCronRunNowResponse = { run }
      return res
    }
    case 'hostAgent.triggers.list': {
      if (target.listTriggers === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'TaskTrigger 运行时未启用')
      }
      return target.listTriggers({
        ...(body.scope !== undefined ? { scope: body.scope as HostAgentScope } : {}),
        ...(body.status !== undefined
          ? { status: body.status as TaskTriggerStatus | 'active' | 'all' }
          : {}),
        ...(body.chatId !== undefined ? { chatId: body.chatId as string } : {}),
        ...(body.ownerChatId !== undefined ? { ownerChatId: body.ownerChatId as string } : {}),
        ...(body.category !== undefined ? { category: body.category as TaskTriggerCategory } : {}),
        ...(body.limit !== undefined ? { limit: body.limit as number } : {}),
      })
    }
    case 'hostAgent.triggers.cancel': {
      if (target.cancelTriggers === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'TaskTrigger 运行时未启用')
      }
      return target.cancelTriggers({
        ...(body.scope !== undefined ? { scope: body.scope as HostAgentScope } : {}),
        ...(body.triggerId !== undefined ? { triggerId: body.triggerId as string } : {}),
        ...(body.chatId !== undefined ? { chatId: body.chatId as string } : {}),
        ...(body.ownerChatId !== undefined ? { ownerChatId: body.ownerChatId as string } : {}),
        ...(body.category !== undefined ? { category: body.category as TaskTriggerCategory } : {}),
        ...(body.reason !== undefined ? { reason: body.reason as string } : {}),
      })
    }
    case 'hostAgent.memory.inspect': {
      if (target.memoryInspect === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', '分层记忆运维接口未启用')
      }
      return target.memoryInspect(body.scope as MemoryScopeTarget | undefined)
    }
    case 'hostAgent.memory.readTopic': {
      if (target.memoryReadTopic === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', '分层记忆运维接口未启用')
      }
      return target.memoryReadTopic(body.target as MemoryScopeTarget, body.slug as string)
    }
    case 'hostAgent.memory.deleteTopic': {
      if (target.memoryDeleteTopic === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', '分层记忆运维接口未启用')
      }
      return target.memoryDeleteTopic(body.target as MemoryScopeTarget, body.slug as string)
    }
    case 'hostAgent.memory.clearScope': {
      if (target.memoryClearScope === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', '分层记忆运维接口未启用')
      }
      return target.memoryClearScope(body.target as MemoryScopeTarget)
    }
    default:
      throw new Error(`unsupported hostAgent op: ${op}`)
  }
}

/**
 * 校验 Cron 操作归属：
 * - 单机设备级 Host Agent（`callerScope.kind === 'device'`）天然拥有本机全部设备级与已托管项目级 Cron 权限；
 * - 兼容旧项目级调用方：仍仅允许操作匹配自身项目的 Cron。
 */
export function assertCronOwnedByScope(
  jobScope: HostAgentScope,
  callerScope?: HostAgentScope,
): void {
  if (callerScope === undefined || callerScope.kind === 'device') return
  if (hostIdForScope(jobScope) !== hostIdForScope(callerScope)) {
    throw new Error('权限拒绝：不允许跨作用域操作其他项目或设备的定时任务')
  }
}
