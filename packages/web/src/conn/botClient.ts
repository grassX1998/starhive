import type {
  BotIdeasDeleteResponse,
  BotIdeasListResponse,
  BotIdeasPromoteToTaskResponse,
  BotIdeasUpsertPayload,
  BotIdeasUpsertResponse,
  BotRpcAction,
  BotTelemetryDismissPayload,
  BotTelemetryDismissResponse,
  BotTelemetryListResponse,
  BotTelemetryPromoteToPlanPayload,
  BotTelemetryPromoteToPlanResponse,
  BotUiDeletePageResponse,
  BotUiHistoryResponse,
  BotUiListPagesResponse,
  BotUiListProjectFilesResponse,
  BotUiReadDataResponse,
  BotUiReadPageBundleResponse,
  BotUiReadProjectFileResponse,
  BotUiRollbackPayload,
  BotUiRollbackResponse,
  ChatAttachment,
  CronJobUpsertInput,
  EngineName,
  HostAgentClearResponse,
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
  HostAgentModelSelection,
  HostAgentQueueEditResponse,
  HostAgentReplyContext,
  HostAgentRetryResponse,
  HostAgentSendResponse,
  HostAgentSubscribeResponse,
  HostAgentTriggersCancelResponse,
  HostAgentTriggersListResponse,
  ScenarioFlow,
  ScenarioFlowRunRecord,
  ScenarioFlowUpsertInput,
  TaskTriggerCategory,
  TaskTriggerStatus,
  UiResBody,
} from '@starhive/protocol'

import type { ConnChannelHost } from './types'

/** `bot.*` 浏览器 WS RPC 客户端（bot.v1，由 web-server 按 NS2 hostDeviceId 透明路由至对应宿主）。 */
export class BotRpcClient {
  /** `ui.*` Bot 多页自定义 UI 与 L2a/L2b 只读数据 RPC 子客户端。 */
  readonly ui: {
    listPages: (botId: string) => Promise<BotUiListPagesResponse>
    readPageBundle: (botId: string, pageId: string) => Promise<BotUiReadPageBundleResponse>
    readData: (botId: string, key: string) => Promise<BotUiReadDataResponse>
    listProjectFiles: (
      botId: string,
      projectPath: string,
      dir?: string,
    ) => Promise<BotUiListProjectFilesResponse>
    readProjectFile: (
      botId: string,
      projectPath: string,
      filePath: string,
    ) => Promise<BotUiReadProjectFileResponse>
    history: (botId: string, limit?: number) => Promise<BotUiHistoryResponse>
    rollback: (botId: string, input: BotUiRollbackPayload) => Promise<BotUiRollbackResponse>
    deletePage: (botId: string, pageId: string) => Promise<BotUiDeletePageResponse>
  }

  /** `ideas.*` 原生 Bot Idea List 持久化与一键直发转调研 RPC 子客户端。 */
  readonly ideas: {
    list: (botId: string) => Promise<BotIdeasListResponse>
    upsert: (botId: string, input: BotIdeasUpsertPayload) => Promise<BotIdeasUpsertResponse>
    delete: (botId: string, ideaId: string) => Promise<BotIdeasDeleteResponse>
    promoteToTask: (botId: string, ideaId: string) => Promise<BotIdeasPromoteToTaskResponse>
  }

  /** `telemetry.*` 归属 Bot Tier 1 遥测聚合观测 RPC 子客户端。 */
  readonly telemetry: {
    list: (
      botId: string,
      options?: { includePromoted?: boolean },
    ) => Promise<BotTelemetryListResponse>
    promoteToPlan: (
      botId: string,
      input: BotTelemetryPromoteToPlanPayload,
    ) => Promise<BotTelemetryPromoteToPlanResponse>
    dismiss: (
      botId: string,
      input: BotTelemetryDismissPayload,
    ) => Promise<BotTelemetryDismissResponse>
  }

  constructor(private readonly host: ConnChannelHost) {
    this.ui = {
      listPages: botId => this.rpc<BotUiListPagesResponse>(botId, 'ui.listPages'),
      readPageBundle: (botId, pageId) =>
        this.rpc<BotUiReadPageBundleResponse>(botId, 'ui.readPageBundle', { pageId }),
      readData: async (botId, key) => {
        const res = await this.rpc<BotUiReadDataResponse>(botId, 'ui.readData', { key })
        if (res.ext === '.json' && res.json === undefined) {
          try {
            return { ...res, json: JSON.parse(res.content) as unknown }
          } catch {
            // 服务端已校验 JSON 合法性；容错保留原响应，由消费方回退 content。
          }
        }
        return res
      },
      listProjectFiles: (botId, projectPath, dir) =>
        this.rpc<BotUiListProjectFilesResponse>(botId, 'ui.listProjectFiles', {
          projectPath,
          ...(dir !== undefined ? { dir } : {}),
        }),
      readProjectFile: (botId, projectPath, filePath) =>
        this.rpc<BotUiReadProjectFileResponse>(botId, 'ui.readProjectFile', {
          projectPath,
          filePath,
        }),
      history: (botId, limit) =>
        this.rpc<BotUiHistoryResponse>(
          botId,
          'ui.history',
          limit !== undefined ? { limit } : undefined,
        ),
      rollback: (botId, input) =>
        this.rpc<BotUiRollbackResponse>(botId, 'ui.rollback', input),
      deletePage: (botId, pageId) =>
        this.rpc<BotUiDeletePageResponse>(botId, 'ui.deletePage', { pageId }),
    }
    this.ideas = {
      list: botId => this.rpc<BotIdeasListResponse>(botId, 'ideas.list'),
      upsert: (botId, input) =>
        this.rpc<BotIdeasUpsertResponse>(botId, 'ideas.upsert', input as Record<string, unknown>),
      delete: (botId, ideaId) =>
        this.rpc<BotIdeasDeleteResponse>(botId, 'ideas.delete', { ideaId }),
      promoteToTask: (botId, ideaId) =>
        this.rpc<BotIdeasPromoteToTaskResponse>(botId, 'ideas.promoteToTask', { ideaId }),
    }
    this.telemetry = {
      list: (botId, options) =>
        this.rpc<BotTelemetryListResponse>(
          botId,
          'telemetry.list',
          options?.includePromoted !== undefined
            ? { includePromoted: options.includePromoted }
            : undefined,
        ),
      promoteToPlan: (botId, input) =>
        this.rpc<BotTelemetryPromoteToPlanResponse>(
          botId,
          'telemetry.promoteToPlan',
          input as Record<string, unknown>,
        ),
      dismiss: (botId, input) =>
        this.rpc<BotTelemetryDismissResponse>(
          botId,
          'telemetry.dismiss',
          input as Record<string, unknown>,
        ),
    }
  }

  listSummaries(): Promise<UiResBody<'bot.listSummaries'>> {
    return this.host.request('bot.listSummaries', {})
  }

  setDefaultEngine(
    botId: string,
    defaultEngine: EngineName | null,
  ): Promise<UiResBody<'bot.setDefaultEngine'>> {
    return this.host.request('bot.setDefaultEngine', { botId, defaultEngine })
  }

  private rpc<T>(botId: string, action: BotRpcAction, payload?: Record<string, unknown>): Promise<T> {
    return this.host.request('bot.rpc', {
      botId,
      action,
      ...(payload !== undefined ? { payload } : {}),
    }) as Promise<T>
  }

  get(botId: string): Promise<HostAgentGetResponse> {
    return this.rpc<HostAgentGetResponse>(botId, 'get')
  }

  configure(
    botId: string,
    input: { modelSelection?: HostAgentModelSelection; memory?: string },
  ): Promise<HostAgentConfigureResponse> {
    return this.rpc<HostAgentConfigureResponse>(botId, 'configure', input)
  }

  subscribe(botId: string, fromSeq?: number): Promise<HostAgentSubscribeResponse> {
    return this.rpc<HostAgentSubscribeResponse>(
      botId,
      'subscribe',
      fromSeq !== undefined ? { fromSeq } : undefined,
    )
  }

  unsubscribe(botId: string): Promise<Record<string, never>> {
    return this.rpc<Record<string, never>>(botId, 'unsubscribe')
  }

  history(
    botId: string,
    options?: { beforeSeq?: number; aroundSeq?: number; limit?: number },
  ): Promise<HostAgentHistoryResponse> {
    return this.rpc<HostAgentHistoryResponse>(botId, 'history', options as Record<string, unknown> | undefined)
  }

  send(
    botId: string,
    text: string,
    attachments?: readonly ChatAttachment[],
    replyTo?: HostAgentReplyContext,
    options?: { delivery?: HostAgentDelivery; clientMessageId?: string },
  ): Promise<HostAgentSendResponse> {
    return this.rpc<HostAgentSendResponse>(botId, 'send', {
      text,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(options?.delivery !== undefined ? { delivery: options.delivery } : {}),
      ...(options?.clientMessageId !== undefined ? { clientMessageId: options.clientMessageId } : {}),
    })
  }

  queueEdit(
    botId: string,
    input: {
      clientMessageId: string
      version: number
      op: 'cancel' | 'steer' | 'replace'
      text?: string
    },
  ): Promise<HostAgentQueueEditResponse> {
    return this.rpc<HostAgentQueueEditResponse>(botId, 'queueEdit', input)
  }

  abort(botId: string): Promise<Record<string, never>> {
    return this.rpc<Record<string, never>>(botId, 'abort')
  }

  retry(botId: string): Promise<HostAgentRetryResponse> {
    return this.rpc<HostAgentRetryResponse>(botId, 'retry')
  }

  compress(botId: string): Promise<HostAgentCompressResponse> {
    return this.rpc<HostAgentCompressResponse>(botId, 'compress')
  }

  clear(botId: string): Promise<HostAgentClearResponse> {
    return this.rpc<HostAgentClearResponse>(botId, 'clear')
  }

  dismissConfirmation(
    botId: string,
    chatId: string,
    targetDeviceId?: string,
  ): Promise<HostAgentConfirmationDismissResponse> {
    return this.rpc<HostAgentConfirmationDismissResponse>(botId, 'confirmations.dismiss', {
      chatId,
      ...(targetDeviceId !== undefined ? { targetDeviceId } : {}),
    })
  }

  listCrons(botId: string, projectPath?: string): Promise<HostAgentCronListResponse> {
    return this.rpc<HostAgentCronListResponse>(
      botId,
      'cron.list',
      projectPath !== undefined ? { projectPath } : undefined,
    )
  }

  upsertCron(botId: string, job: CronJobUpsertInput): Promise<HostAgentCronUpsertResponse> {
    return this.rpc<HostAgentCronUpsertResponse>(botId, 'cron.upsert', { job })
  }

  toggleCron(botId: string, jobId: string, enabled: boolean): Promise<HostAgentCronToggleResponse> {
    return this.rpc<HostAgentCronToggleResponse>(botId, 'cron.toggle', { jobId, enabled })
  }

  deleteCron(botId: string, jobId: string): Promise<Record<string, never>> {
    return this.rpc<Record<string, never>>(botId, 'cron.delete', { jobId })
  }

  runCronNow(botId: string, jobId: string): Promise<HostAgentCronRunNowResponse> {
    return this.rpc<HostAgentCronRunNowResponse>(botId, 'cron.runNow', { jobId })
  }

  listFlows(botId: string): Promise<{ flows: ScenarioFlow[]; recentRuns: ScenarioFlowRunRecord[] }> {
    return this.rpc<{ flows: ScenarioFlow[]; recentRuns: ScenarioFlowRunRecord[] }>(
      botId,
      'flow.list',
    )
  }

  upsertFlow(botId: string, flow: ScenarioFlowUpsertInput): Promise<{ flow: ScenarioFlow }> {
    return this.rpc<{ flow: ScenarioFlow }>(botId, 'flow.upsert', { flow })
  }

  toggleFlow(botId: string, flowId: string, enabled: boolean): Promise<{ flow: ScenarioFlow }> {
    return this.rpc<{ flow: ScenarioFlow }>(botId, 'flow.toggle', { flowId, enabled })
  }

  deleteFlow(botId: string, flowId: string): Promise<{ deleted: boolean }> {
    return this.rpc<{ deleted: boolean }>(botId, 'flow.delete', { flowId })
  }

  runFlowNow(botId: string, flowId: string): Promise<{ run: ScenarioFlowRunRecord; accepted?: boolean }> {
    return this.rpc<{ run: ScenarioFlowRunRecord; accepted?: boolean }>(botId, 'flow.runNow', { flowId })
  }

  listTriggers(
    botId: string,
    options?: {
      status?: TaskTriggerStatus | 'active' | 'all'
      chatId?: string
      ownerChatId?: string
      category?: TaskTriggerCategory
      limit?: number
    },
  ): Promise<HostAgentTriggersListResponse> {
    const payload =
      options !== undefined
        ? {
            ...(options.status !== undefined ? { status: options.status } : {}),
            ...(options.chatId !== undefined ? { chatId: options.chatId } : {}),
            ...(options.ownerChatId !== undefined ? { ownerChatId: options.ownerChatId } : {}),
            ...(options.category !== undefined ? { category: options.category } : {}),
            ...(options.limit !== undefined ? { limit: options.limit } : {}),
          }
        : undefined
    return this.rpc<HostAgentTriggersListResponse>(botId, 'triggers.list', payload)
  }

  cancelTrigger(
    botId: string,
    input: {
      triggerId?: string
      chatId?: string
      ownerChatId?: string
      category?: TaskTriggerCategory
      reason?: string
    },
  ): Promise<HostAgentTriggersCancelResponse> {
    return this.rpc<HostAgentTriggersCancelResponse>(botId, 'triggers.cancel', {
      ...(input.triggerId !== undefined ? { triggerId: input.triggerId } : {}),
      ...(input.chatId !== undefined ? { chatId: input.chatId } : {}),
      ...(input.ownerChatId !== undefined ? { ownerChatId: input.ownerChatId } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    })
  }
}
