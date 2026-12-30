import type { z } from 'zod'

import { nonEmptyStringSchema } from '../../common.js'
import {
  hostAgentMemoryClearScopeBodySchema,
  hostAgentMemoryClearScopeResponseSchema,
  hostAgentMemoryDeleteTopicBodySchema,
  hostAgentMemoryDeleteTopicResponseSchema,
  hostAgentMemoryInspectBodySchema,
  hostAgentMemoryInspectResponseSchema,
  hostAgentMemoryReadTopicBodySchema,
  hostAgentMemoryReadTopicResponseSchema,
  type HostAgentMemoryClearScopeResponse,
  type HostAgentMemoryDeleteTopicResponse,
  type HostAgentMemoryInspectResponse,
  type HostAgentMemoryReadTopicResponse,
} from '../../memory.js'
import { hostAgentEventBodySchema, type HostAgentEventBody } from '../../hostAgent.js'
import { withDeviceId } from './helpers.js'

export const uiHostAgentMemoryInspectBodySchema = withDeviceId(hostAgentMemoryInspectBodySchema)
export const uiHostAgentMemoryReadTopicBodySchema = withDeviceId(hostAgentMemoryReadTopicBodySchema)
export const uiHostAgentMemoryDeleteTopicBodySchema = withDeviceId(
  hostAgentMemoryDeleteTopicBodySchema,
)
export const uiHostAgentMemoryClearScopeBodySchema = withDeviceId(
  hostAgentMemoryClearScopeBodySchema,
)
export const uiHostAgentEventBodySchema = hostAgentEventBodySchema.extend({
  deviceId: nonEmptyStringSchema,
})

type UiReqDef<Req, Res> = {
  readonly kind: 'req'
  readonly direction: 'browser->gateway'
  readonly body: z.ZodType<Req, z.ZodTypeDef, unknown>
  readonly response: z.ZodType<Res, z.ZodTypeDef, unknown>
}

type UiEvtDef<Body> = {
  readonly kind: 'evt'
  readonly direction: 'gateway->browser'
  readonly body: z.ZodType<Body, z.ZodTypeDef, unknown>
}

export interface UiHostAgentOps {
  readonly 'hostAgent.memory.inspect': UiReqDef<
    z.infer<typeof uiHostAgentMemoryInspectBodySchema>,
    HostAgentMemoryInspectResponse
  >
  readonly 'hostAgent.memory.readTopic': UiReqDef<
    z.infer<typeof uiHostAgentMemoryReadTopicBodySchema>,
    HostAgentMemoryReadTopicResponse
  >
  readonly 'hostAgent.memory.deleteTopic': UiReqDef<
    z.infer<typeof uiHostAgentMemoryDeleteTopicBodySchema>,
    HostAgentMemoryDeleteTopicResponse
  >
  readonly 'hostAgent.memory.clearScope': UiReqDef<
    z.infer<typeof uiHostAgentMemoryClearScopeBodySchema>,
    HostAgentMemoryClearScopeResponse
  >
  readonly 'hostAgent.event': UiEvtDef<HostAgentEventBody & { deviceId: string }>
}

/** /ws/ui 分层记忆运维 op 与 HostAgent 事件定义（单机控制面已统一迁至 `bot.rpc`）。 */
export const uiHostAgentOps: UiHostAgentOps = {
  'hostAgent.memory.inspect': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentMemoryInspectBodySchema,
    response: hostAgentMemoryInspectResponseSchema,
  },
  'hostAgent.memory.readTopic': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentMemoryReadTopicBodySchema,
    response: hostAgentMemoryReadTopicResponseSchema,
  },
  'hostAgent.memory.deleteTopic': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentMemoryDeleteTopicBodySchema,
    response: hostAgentMemoryDeleteTopicResponseSchema,
  },
  'hostAgent.memory.clearScope': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentMemoryClearScopeBodySchema,
    response: hostAgentMemoryClearScopeResponseSchema,
  },
  'hostAgent.event': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiHostAgentEventBodySchema,
  },
}
