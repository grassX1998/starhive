import { z } from 'zod'

import {
  botDefinitionSchema,
  botIdSchema,
  botRpcActionSchema,
  botSetDefaultEngineBodySchema,
  botSetDefaultEngineResponseSchema,
  type BotDefinition,
  type BotSetDefaultEngineBody,
  type BotSetDefaultEngineResponse,
} from '../../bot.js'
import { emptyObjectSchema, nonEmptyStringSchema } from '../../common.js'
import {
  hostAgentStreamEventSchema,
  hostAgentSummarySchema,
  type HostAgentStreamEvent,
  type HostAgentSummary,
} from '../../hostAgentCore.js'

export const uiBotRpcBodySchema = z
  .object({
    botId: botIdSchema,
    action: botRpcActionSchema,
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

export const uiBotListSummariesResponseSchema = z
  .object({
    summaries: z.record(z.string(), hostAgentSummarySchema),
    offlineBotIds: z.array(z.string()),
  })
  .strict()

export const uiBotEventBodySchema = z
  .object({
    botId: botIdSchema,
    hostDeviceId: nonEmptyStringSchema,
    event: hostAgentStreamEventSchema,
  })
  .strict()

export const uiBotsChangedBodySchema = z
  .object({
    bots: z.array(botDefinitionSchema),
  })
  .strict()

export interface UiBotListSummariesResponse {
  summaries: Record<string, HostAgentSummary>
  offlineBotIds: string[]
}

export interface UiBotEventBody {
  botId: string
  hostDeviceId: string
  event: HostAgentStreamEvent
}

export interface UiBotsChangedBody {
  bots: BotDefinition[]
}

export interface UiBotReqDef<Body, Res> {
  readonly kind: 'req'
  readonly direction: 'browser->gateway'
  readonly body: z.ZodType<Body, z.ZodTypeDef, unknown>
  readonly response: z.ZodType<Res, z.ZodTypeDef, unknown>
}

export interface UiBotEvtDef<Body> {
  readonly kind: 'evt'
  readonly direction: 'gateway->browser'
  readonly body: z.ZodType<Body, z.ZodTypeDef, unknown>
}

export interface UiBotOps {
  readonly 'bot.rpc': UiBotReqDef<z.infer<typeof uiBotRpcBodySchema>, unknown>
  readonly 'bot.listSummaries': UiBotReqDef<Record<string, never>, UiBotListSummariesResponse>
  readonly 'bot.setDefaultEngine': UiBotReqDef<BotSetDefaultEngineBody, BotSetDefaultEngineResponse>
  readonly 'bot.event': UiBotEvtDef<UiBotEventBody>
  readonly 'bots.changed': UiBotEvtDef<UiBotsChangedBody>
}

export const uiBotOps: UiBotOps = {
  'bot.rpc': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiBotRpcBodySchema,
    response: z.unknown(),
  },
  'bot.listSummaries': {
    kind: 'req',
    direction: 'browser->gateway',
    body: emptyObjectSchema,
    response: uiBotListSummariesResponseSchema,
  },
  'bot.setDefaultEngine': {
    kind: 'req',
    direction: 'browser->gateway',
    body: botSetDefaultEngineBodySchema,
    response: botSetDefaultEngineResponseSchema,
  },
  'bot.event': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiBotEventBodySchema,
  },
  'bots.changed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiBotsChangedBodySchema,
  },
}
