import {
  botFlowDeletePayloadSchema,
  botFlowGetPayloadSchema,
  botFlowListPayloadSchema,
  botFlowRunNowPayloadSchema,
  botFlowRunsPayloadSchema,
  botFlowTogglePayloadSchema,
  botFlowUpsertPayloadSchema,
  botUnsubscribePayloadSchema,
  hostAgentAbortBodySchema,
  hostAgentClearBodySchema,
  hostAgentCompressBodySchema,
  hostAgentConfigureBodySchema,
  hostAgentConfirmationDismissBodySchema,
  hostAgentGetBodySchema,
  hostAgentHistoryBodySchema,
  hostAgentQueueEditBodySchema,
  hostAgentRetryBodySchema,
  hostAgentSendBodySchema,
  hostAgentSubscribeBodySchema,
  hostAgentTriggersCancelBodySchema,
  hostAgentTriggersListBodySchema,
  type BotRpcAction,
} from '@starhive/protocol'

import { hasLongRunningFlowStep } from '../flow/botFlowTools.js'
import type { ScenarioFlowEngine } from '../flow/engine.js'
import type { ScenarioFlowStore } from '../flow/store.js'
import { DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { BrokerRequestError } from '../shared/errors.js'

interface SafeParseSchema<T> {
  safeParse(input: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> } }
}

/** 统一使用 Zod `.safeParse()` 校验 `bot.rpc` 入参，失败一律转为 400 `BAD_REQUEST`。 */
export function parseBotRpcPayload<T>(
  schema: SafeParseSchema<T>,
  input: unknown,
  action: string,
): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map(issue => `${issue.path.map(String).join('.') || 'payload'}: ${issue.message}`)
      .join('; ')
    throw new BrokerRequestError('BAD_REQUEST', `${action} 参数校验失败：${detail}`)
  }
  return parsed.data
}

/** 校验 `bot.rpc` 顶层 payload 为普通 JSON 对象，防止 `null` / 原始值 / 数组触发 `TypeError`。 */
export function assertPlainBotRpcPayload(
  payload: unknown,
  action: string,
): Record<string, unknown> {
  if (payload === undefined) return {}
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new BrokerRequestError('BAD_REQUEST', `${action} 参数校验失败：payload 必须为 JSON 对象`)
  }
  return payload as Record<string, unknown>
}

export {
  botFlowDeletePayloadSchema as flowDeletePayloadSchema,
  botFlowGetPayloadSchema as flowGetPayloadSchema,
  botFlowListPayloadSchema as flowListPayloadSchema,
  botFlowRunNowPayloadSchema as flowRunNowPayloadSchema,
  botFlowRunsPayloadSchema as flowRunsPayloadSchema,
  botFlowTogglePayloadSchema as flowTogglePayloadSchema,
  botFlowUpsertPayloadSchema as flowUpsertPayloadSchema,
}

export type HostAgentBotRpcAction = Exclude<
  BotRpcAction,
  | `ui.${string}`
  | `ideas.${string}`
  | `telemetry.${string}`
  | `flow.${string}`
  | 'delegate'
  | 'delegationCallback'
>

interface HostAgentBotRpcSpec {
  readonly schema: SafeParseSchema<Record<string, unknown>>
  /** 是否强制注入服务端 `scope: DEVICE_HOST_SCOPE`（覆写外部传入的任何 `payload.scope`）。 */
  readonly injectScope: boolean
}

const HOST_AGENT_BOT_RPC_SPECS: Readonly<Record<HostAgentBotRpcAction, HostAgentBotRpcSpec>> = {
  get: { schema: hostAgentGetBodySchema, injectScope: true },
  configure: { schema: hostAgentConfigureBodySchema, injectScope: true },
  subscribe: { schema: hostAgentSubscribeBodySchema, injectScope: true },
  unsubscribe: { schema: botUnsubscribePayloadSchema, injectScope: false },
  history: { schema: hostAgentHistoryBodySchema, injectScope: true },
  send: { schema: hostAgentSendBodySchema, injectScope: true },
  queueEdit: { schema: hostAgentQueueEditBodySchema, injectScope: true },
  abort: { schema: hostAgentAbortBodySchema, injectScope: true },
  retry: { schema: hostAgentRetryBodySchema, injectScope: true },
  compress: { schema: hostAgentCompressBodySchema, injectScope: true },
  clear: { schema: hostAgentClearBodySchema, injectScope: true },
  'confirmations.dismiss': { schema: hostAgentConfirmationDismissBodySchema, injectScope: false },
  'triggers.list': { schema: hostAgentTriggersListBodySchema, injectScope: true },
  'triggers.cancel': { schema: hostAgentTriggersCancelBodySchema, injectScope: true },
}

/**
 * 构造并校验透传给 `HostAgentManager.dispatch('hostAgent.<action>', body)` 的请求体：
 * - 对含 `scope` 的 action，以 `{ ...payload, scope: DEVICE_HOST_SCOPE }` 强制锁定服务端 scope，防止外部覆写；
 * - 对不含 `scope` 的 action，直接校验原始 payload（多余 `scope` 将被 `.strict()` 拒绝为 400）。
 */
export function prepareHostAgentBotRpcBody(
  action: BotRpcAction,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const spec = (HOST_AGENT_BOT_RPC_SPECS as Readonly<Record<string, HostAgentBotRpcSpec | undefined>>)[
    action
  ]
  if (spec === undefined) {
    throw new BrokerRequestError('BAD_REQUEST', `unsupported bot.rpc action: ${action}`)
  }
  const candidate = spec.injectScope ? { ...payload, scope: DEVICE_HOST_SCOPE } : payload
  return parseBotRpcPayload(spec.schema, candidate, `bot.rpc(${action})`)
}

/** 统一校验并分发 `bot.rpc` 的 `flow.*` 动作。 */
export async function dispatchBotFlowRpc(
  deps: { flowStore: ScenarioFlowStore | undefined; flowEngine: ScenarioFlowEngine | undefined },
  botId: string,
  action: BotRpcAction,
  payload: Record<string, unknown>,
): Promise<unknown> {
  const { flowStore, flowEngine } = deps
  if (flowStore === undefined || flowEngine === undefined) {
    throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'ScenarioFlow runtime is not initialized')
  }
  switch (action) {
    case 'flow.list': {
      parseBotRpcPayload(botFlowListPayloadSchema, payload, action)
      return { flows: flowStore.listFlows(botId), recentRuns: flowStore.listRecentRuns(botId, 30) }
    }
    case 'flow.get': {
      const { flowId } = parseBotRpcPayload(botFlowGetPayloadSchema, payload, action)
      const f = flowStore.getFlow(botId, flowId)
      if (f === undefined) throw new BrokerRequestError('NOT_FOUND', `未找到 Flow "${flowId}"`)
      return { flow: f }
    }
    case 'flow.runs': {
      const parsed = parseBotRpcPayload(botFlowRunsPayloadSchema, payload, action)
      return { runs: flowStore.listRecentRuns(botId, parsed.limit ?? 30, parsed.flowId) }
    }
    case 'flow.upsert': {
      const parsed = parseBotRpcPayload(botFlowUpsertPayloadSchema, payload, action)
      return { flow: await flowStore.upsertFlow(botId, parsed) }
    }
    case 'flow.toggle': {
      const { flowId, enabled } = parseBotRpcPayload(botFlowTogglePayloadSchema, payload, action)
      return { flow: await flowStore.toggleFlow(botId, flowId, enabled) }
    }
    case 'flow.delete': {
      const { flowId } = parseBotRpcPayload(botFlowDeletePayloadSchema, payload, action)
      return { deleted: await flowStore.deleteFlow(botId, flowId) }
    }
    case 'flow.runNow': {
      const { flowId, wait } = parseBotRpcPayload(botFlowRunNowPayloadSchema, payload, action)
      const flow = flowStore.getFlow(botId, flowId)
      if (flow === undefined) throw new BrokerRequestError('NOT_FOUND', `未找到 Flow "${flowId}"`)
      const requestedWait = wait === true
      const hasLongRunningStep = hasLongRunningFlowStep(flow)
      if (requestedWait && !hasLongRunningStep) {
        const run = await flowEngine.runFlowNow(botId, flowId, { forceNotify: false })
        return { run, accepted: run.status !== 'skipped', async: false }
      }
      const started = flowEngine.startFlowNow(botId, flowId, { forceNotify: true })
      return {
        run: started.run,
        accepted: started.accepted,
        async: true,
        ...(requestedWait && hasLongRunningStep ? { waitDowngraded: true } : {}),
        flowName: started.flowName,
        willNotifyOnComplete: started.willNotifyOnComplete,
      }
    }
    default:
      throw new BrokerRequestError('BAD_REQUEST', `unsupported flow action: ${action}`)
  }
}
