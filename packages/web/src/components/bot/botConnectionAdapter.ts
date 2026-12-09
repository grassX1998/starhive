import type { HostAgentScope } from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'
import type { HostAgentRpcClient } from '../../conn/hostAgentClient'
import type { ConnectionEvent } from '../../conn/types'

const DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

/**
 * 将 `UiConnection` 适配为面向单个 Scenario Bot 的透明路由连接代理：
 * - 所有 `hostAgent.*` 调用透明转为 `connection.bot.*(botId, ...)`（由 web-server 按 NS2 `hostDeviceId` 1 跳路由至对应宿主）；
 * - 将 `bot-event`（仅限当前 `botId`）映射为 `host-agent-event`，使 `useHostAgentSession` 与 `HostAgentView` 零重复代码全量复用。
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
        agents: res.summaries[botId] !== undefined ? [res.summaries[botId]] : [],
        models: [],
      })),
    get: () => botClient.get(botId),
    configure: (_deviceId, input) =>
      botClient.configure(botId, {
        ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
        ...(input.memory !== undefined ? { memory: input.memory } : {}),
      }),
    subscribe: (_deviceId, _scope, fromSeq) => botClient.subscribe(botId, fromSeq),
    unsubscribe: () => botClient.unsubscribe(botId),
    history: (_deviceId, _scope, options) => botClient.history(botId, options),
    send: (_deviceId, _scope, text, attachments, replyTo, options) =>
      botClient.send(botId, text, attachments, replyTo, options),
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
                event: event.event,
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
