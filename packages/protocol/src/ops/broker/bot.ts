import { z } from 'zod'

import { botIdSchema, botRpcActionSchema } from '../../bot.js'
import { emptyObjectSchema } from '../../common.js'
import {
  flowRemoteCheckBodySchema,
  flowRemoteCheckResponseSchema,
  type FlowRemoteCheckBody,
  type FlowRemoteCheckResponse,
} from '../../flow.js'
import {
  hostAgentStreamEventSchema,
  hostAgentSummarySchema,
  type HostAgentStreamEvent,
  type HostAgentSummary,
} from '../../hostAgentCore.js'

export const brokerBotRpcBodySchema = z
  .object({
    botId: botIdSchema,
    action: botRpcActionSchema,
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

export const brokerBotSummariesResponseSchema = z
  .object({
    summaries: z.record(z.string(), hostAgentSummarySchema),
  })
  .strict()

export const brokerBotEventBodySchema = z
  .object({
    botId: botIdSchema,
    event: hostAgentStreamEventSchema,
  })
  .strict()

export interface BrokerBotSummariesResponse {
  summaries: Record<string, HostAgentSummary>
}

export interface BrokerBotEventBody {
  botId: string
  event: HostAgentStreamEvent
}

export interface BrokerBotReqDef<Body, Res> {
  readonly kind: 'req'
  readonly direction: 'gateway->broker'
  readonly body: z.ZodType<Body, z.ZodTypeDef, unknown>
  readonly response: z.ZodType<Res, z.ZodTypeDef, unknown>
}

export interface BrokerBotEvtDef<Body> {
  readonly kind: 'evt'
  readonly direction: 'broker->gateway'
  readonly body: z.ZodType<Body, z.ZodTypeDef, unknown>
}

export interface BrokerBotOps {
  readonly 'bot.rpc': BrokerBotReqDef<z.infer<typeof brokerBotRpcBodySchema>, unknown>
  readonly 'bot.summaries': BrokerBotReqDef<Record<string, never>, BrokerBotSummariesResponse>
  readonly 'bot.event': BrokerBotEvtDef<BrokerBotEventBody>
  readonly 'flow.remoteCheck': BrokerBotReqDef<FlowRemoteCheckBody, FlowRemoteCheckResponse>
}

export const brokerBotOps: BrokerBotOps = {
  'bot.rpc': {
    kind: 'req',
    direction: 'gateway->broker',
    body: brokerBotRpcBodySchema,
    response: z.unknown(),
  },
  'bot.summaries': {
    kind: 'req',
    direction: 'gateway->broker',
    body: emptyObjectSchema,
    response: brokerBotSummariesResponseSchema,
  },
  'bot.event': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: brokerBotEventBodySchema,
  },
  'flow.remoteCheck': {
    kind: 'req',
    direction: 'gateway->broker',
    body: flowRemoteCheckBodySchema,
    response: flowRemoteCheckResponseSchema,
  },
}
