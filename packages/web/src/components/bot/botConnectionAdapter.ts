import type {
  HostAgentScope,
  HostAgentStreamEvent,
  HostAgentSummary,
} from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'
import type { HostAgentRpcClient } from '../../conn/hostAgentClient'
import type { ConnectionEvent } from '../../conn/types'

const DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

function normalizeBotSummary(summary: HostAgentSummary, botId: string): HostAgentSummary {
  return summary.hostId === botId ? summary : { ...summary, hostId: botId }
}

function normalizeBotStreamEvent(event: HostAgentStreamEvent, botId: string): HostAgentStreamEvent {
  if (event.type === 'summary_updated') {
    return { ...event, summary: normalizeBotSummary(event.summary, botId) }
  }
  return event
}

/**
 * 将 `UiConnection` 适配为面向单个 Scenario Bot 的透明路由连接代理：
 * - 所有 `hostAgent.*` 调用透明转为 `connection.bot.*(botId, ...)`（由 web-server 按 NS2 `hostDeviceId` 1 跳路由至对应宿主）；
 * - 将 `bot-event`（仅限当前 `botId`）映射为 `host-agent-event`，并统一将 `summary.hostId` / `hostId` 归一化为 `botId`，
 *   防止底层隔离 `HostAgentManager` 返回的 `device:self` 与 `bot-event` 的 `botId` 不一致导致实时事件被 `useHostAgentSession` 过滤丢弃。
 */
export function createBotConnectionAdapter(
  connection: UiConnection | null,
  botId: string,
  hostDeviceId: string,
): UiConnection | null {
  if (connection === null) return null
  const botClient = connection.bot

  const hostAgentProxy: { [K in keyof HostAgentRpcClient]: HostAgentRpcClient[K] } = {
    list: () =>
      botClient.listSummaries().then(res => ({
        agents:
          res.summaries[botId] !== undefined
            ? [normalizeBotSummary(res.summaries[botId], botId)]
            : [],
        models: [],
      })),
    get: () =>
      botClient.get(botId).then(res => ({
        ...res,
        summary: normalizeBotSummary(res.summary, botId),
      })),
    configure: (_deviceId, input) =>
      botClient
        .configure(botId, {
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          ...(input.memory !== undefined ? { memory: input.memory } : {}),
        })
        .then(res => ({
          ...res,
          summary: normalizeBotSummary(res.summary, botId),
        })),
    subscribe: (_deviceId, _scope, fromSeq) =>
      botClient.subscribe(botId, fromSeq).then(res => ({
        ...res,
        hostId: botId,
        summary: normalizeBotSummary(res.summary, botId),
      })),
    unsubscribe: () => botClient.unsubscribe(botId),
    history: (_deviceId, _scope, options) =>
      botClient.history(botId, options).then(res => ({
        ...res,
        hostId: botId,
      })),
    send: (_deviceId, _scope, text, attachments, replyTo, options) =>
      botClient.send(botId, text, attachments, replyTo, options).then(res => ({
        ...res,
        hostId: botId,
      })),
    queueEdit: (_deviceId, input) =>
      botClient.queueEdit(botId, {
        clientMessageId: input.clientMessageId,
        version: input.version,
        op: input.op,
        ...(input.text !== undefined ? { text: input.text } : {}),
      }),
    abort: () => botClient.abort(botId),
    retry: () => botClient.retry(botId),
    compress: () => botClient.compress(botId),
    dismissConfirmation: (_deviceId, chatId, targetDeviceId) =>
      botClient.dismissConfirmation(botId, chatId, targetDeviceId),
    listProposals: (_deviceId, _scope, status, projectPath) =>
      botClient.listProposals(botId, status, projectPath),
    approveProposal: (_deviceId, input) =>
      botClient.approveProposal(botId, {
        proposalId: input.proposalId,
        ...(input.userNote !== undefined ? { userNote: input.userNote } : {}),
        ...(input.engine !== undefined ? { engine: input.engine } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.allowSharedInplace !== undefined ? { allowSharedInplace: input.allowSharedInplace } : {}),
        ...(input.approvedDraftIds !== undefined ? { approvedDraftIds: input.approvedDraftIds } : {}),
        ...(input.editedDrafts !== undefined ? { editedDrafts: input.editedDrafts } : {}),
      }),
    rejectProposal: (_deviceId, input) =>
      botClient.rejectProposal(botId, {
        proposalId: input.proposalId,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.dismissPermanently !== undefined ? { dismissPermanently: input.dismissPermanently } : {}),
      }),
    listCrons: (_deviceId, scope) =>
      botClient.listCrons(botId, scope?.kind === 'project' ? scope.projectPath : undefined),
    upsertCron: (_deviceId, job) => botClient.upsertCron(botId, job),
    toggleCron: (_deviceId, jobId, enabled) => botClient.toggleCron(botId, jobId, enabled),
    deleteCron: (_deviceId, jobId) => botClient.deleteCron(botId, jobId),
    runCronNow: (_deviceId, jobId) => botClient.runCronNow(botId, jobId),
    listTriggers: (_deviceId, options) =>
      typeof botClient.listTriggers === 'function'
        ? botClient.listTriggers(
            botId,
            options !== undefined
              ? {
                  ...(options.status !== undefined ? { status: options.status } : {}),
                  ...(options.chatId !== undefined ? { chatId: options.chatId } : {}),
                  ...(options.ownerChatId !== undefined ? { ownerChatId: options.ownerChatId } : {}),
                  ...(options.category !== undefined ? { category: options.category } : {}),
                  ...(options.limit !== undefined ? { limit: options.limit } : {}),
                }
              : undefined,
          )
        : Promise.resolve({ triggers: [], recentRuns: [] }),
    cancelTrigger: (_deviceId, input) =>
      typeof botClient.cancelTrigger === 'function'
        ? botClient.cancelTrigger(botId, {
            ...(input.triggerId !== undefined ? { triggerId: input.triggerId } : {}),
            ...(input.chatId !== undefined ? { chatId: input.chatId } : {}),
            ...(input.ownerChatId !== undefined ? { ownerChatId: input.ownerChatId } : {}),
            ...(input.category !== undefined ? { category: input.category } : {}),
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
          })
        : Promise.resolve({ cancelledIds: [] }),
    inspectMemory: (deviceId, scope) => connection.hostAgent.inspectMemory(deviceId, scope),
    readMemoryTopic: (deviceId, target, slug) =>
      connection.hostAgent.readMemoryTopic(deviceId, target, slug),
    deleteMemoryTopic: (deviceId, target, slug) =>
      connection.hostAgent.deleteMemoryTopic(deviceId, target, slug),
    clearMemoryScope: (deviceId, target) => connection.hostAgent.clearMemoryScope(deviceId, target),
  }

  return new Proxy(connection, {
    get(target, prop, receiver) {
      if (prop === 'hostAgent') return hostAgentProxy
      if (prop === 'subscribe') {
        return (listener: (event: ConnectionEvent) => void) =>
          target.subscribe(event => {
            if (event.type === 'bot-event' && event.botId === botId) {
              listener({
                type: 'host-agent-event',
                deviceId: hostDeviceId,
                hostId: botId,
                scope: DEVICE_SCOPE,
                event: normalizeBotStreamEvent(event.event, botId),
              })
              return
            }
            if (event.type !== 'host-agent-event') {
              listener(event)
            }
          })
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}
