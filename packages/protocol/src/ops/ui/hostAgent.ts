import type { z } from 'zod'

import { emptyObjectSchema, nonEmptyStringSchema } from '../../common.js'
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
import {
  hostAgentAbortBodySchema,
  hostAgentRetryBodySchema,
  hostAgentRetryResponseSchema,
  hostAgentCompressBodySchema,
  hostAgentCompressResponseSchema,
  hostAgentConfigureBodySchema,
  hostAgentConfigureResponseSchema,
  hostAgentConfirmationDismissBodySchema,
  hostAgentConfirmationDismissResponseSchema,
  hostAgentCronDeleteBodySchema,
  hostAgentCronListBodySchema,
  hostAgentCronListResponseSchema,
  hostAgentCronRunNowBodySchema,
  hostAgentCronRunNowResponseSchema,
  hostAgentCronToggleBodySchema,
  hostAgentCronToggleResponseSchema,
  hostAgentCronUpsertBodySchema,
  hostAgentCronUpsertResponseSchema,
  hostAgentEventBodySchema,
  hostAgentGetBodySchema,
  hostAgentGetResponseSchema,
  hostAgentHistoryBodySchema,
  hostAgentHistoryResponseSchema,
  hostAgentListBodySchema,
  hostAgentListResponseSchema,
  hostAgentProposalApproveBodySchema,
  hostAgentProposalApproveResponseSchema,
  hostAgentProposalRejectBodySchema,
  hostAgentProposalRejectResponseSchema,
  hostAgentProposalsListBodySchema,
  hostAgentProposalsListResponseSchema,
  hostAgentQueueEditBodySchema,
  hostAgentQueueEditResponseSchema,
  hostAgentSendBodyObjectSchema,
  hostAgentSendResponseSchema,
  hostAgentSubscribeBodySchema,
  hostAgentSubscribeResponseSchema,
  hostAgentTriggersCancelBodySchema,
  hostAgentTriggersCancelResponseSchema,
  hostAgentTriggersListBodySchema,
  hostAgentTriggersListResponseSchema,
  hostAgentUnsubscribeBodySchema,
  validateHostAgentSendBody,
  type HostAgentCompressResponse,
  type HostAgentConfigureResponse,
  type HostAgentConfirmationDismissResponse,
  type HostAgentCronListResponse,
  type HostAgentCronRunNowResponse,
  type HostAgentCronToggleResponse,
  type HostAgentCronUpsertResponse,
  type HostAgentEventBody,
  type HostAgentGetResponse,
  type HostAgentHistoryResponse,
  type HostAgentListResponse,
  type HostAgentProposalApproveResponse,
  type HostAgentProposalRejectResponse,
  type HostAgentProposalsListResponse,
  type HostAgentQueueEditResponse,
  type HostAgentRetryResponse,
  type HostAgentSendResponse,
  type HostAgentSubscribeResponse,
  type HostAgentTriggersCancelResponse,
  type HostAgentTriggersListResponse,
} from '../../hostAgent.js'
import { withDeviceId } from './helpers.js'

export const uiHostAgentListBodySchema = withDeviceId(hostAgentListBodySchema)
export const uiHostAgentGetBodySchema = withDeviceId(hostAgentGetBodySchema)
export const uiHostAgentConfigureBodySchema = withDeviceId(hostAgentConfigureBodySchema)
export const uiHostAgentSubscribeBodySchema = withDeviceId(hostAgentSubscribeBodySchema)
export const uiHostAgentUnsubscribeBodySchema = withDeviceId(hostAgentUnsubscribeBodySchema)
export const uiHostAgentHistoryBodySchema = withDeviceId(hostAgentHistoryBodySchema)
export const uiHostAgentSendBodySchema = hostAgentSendBodyObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .superRefine(validateHostAgentSendBody)
export const uiHostAgentQueueEditBodySchema = withDeviceId(hostAgentQueueEditBodySchema)
export const uiHostAgentAbortBodySchema = withDeviceId(hostAgentAbortBodySchema)
export const uiHostAgentRetryBodySchema = withDeviceId(hostAgentRetryBodySchema)
export const uiHostAgentCompressBodySchema = withDeviceId(hostAgentCompressBodySchema)
export const uiHostAgentConfirmationDismissBodySchema = withDeviceId(
  hostAgentConfirmationDismissBodySchema,
)
export const uiHostAgentProposalsListBodySchema = withDeviceId(hostAgentProposalsListBodySchema)
export const uiHostAgentProposalApproveBodySchema = withDeviceId(hostAgentProposalApproveBodySchema)
export const uiHostAgentProposalRejectBodySchema = withDeviceId(hostAgentProposalRejectBodySchema)
export const uiHostAgentCronListBodySchema = withDeviceId(hostAgentCronListBodySchema)
export const uiHostAgentCronUpsertBodySchema = withDeviceId(hostAgentCronUpsertBodySchema)
export const uiHostAgentCronToggleBodySchema = withDeviceId(hostAgentCronToggleBodySchema)
export const uiHostAgentCronDeleteBodySchema = withDeviceId(hostAgentCronDeleteBodySchema)
export const uiHostAgentCronRunNowBodySchema = withDeviceId(hostAgentCronRunNowBodySchema)
export const uiHostAgentTriggersListBodySchema = withDeviceId(hostAgentTriggersListBodySchema)
export const uiHostAgentTriggersCancelBodySchema = withDeviceId(hostAgentTriggersCancelBodySchema)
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

type EmptyBody = Record<string, never>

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
  readonly 'hostAgent.list': UiReqDef<z.infer<typeof uiHostAgentListBodySchema>, HostAgentListResponse>
  readonly 'hostAgent.get': UiReqDef<z.infer<typeof uiHostAgentGetBodySchema>, HostAgentGetResponse>
  readonly 'hostAgent.configure': UiReqDef<
    z.infer<typeof uiHostAgentConfigureBodySchema>,
    HostAgentConfigureResponse
  >
  readonly 'hostAgent.subscribe': UiReqDef<
    z.infer<typeof uiHostAgentSubscribeBodySchema>,
    HostAgentSubscribeResponse
  >
  readonly 'hostAgent.unsubscribe': UiReqDef<
    z.infer<typeof uiHostAgentUnsubscribeBodySchema>,
    EmptyBody
  >
  readonly 'hostAgent.history': UiReqDef<
    z.infer<typeof uiHostAgentHistoryBodySchema>,
    HostAgentHistoryResponse
  >
  readonly 'hostAgent.send': UiReqDef<z.infer<typeof uiHostAgentSendBodySchema>, HostAgentSendResponse>
  readonly 'hostAgent.abort': UiReqDef<z.infer<typeof uiHostAgentAbortBodySchema>, EmptyBody>
  readonly 'hostAgent.retry': UiReqDef<z.infer<typeof uiHostAgentRetryBodySchema>, HostAgentRetryResponse>
  readonly 'hostAgent.compress': UiReqDef<
    z.infer<typeof uiHostAgentCompressBodySchema>,
    HostAgentCompressResponse
  >
  readonly 'hostAgent.confirmations.dismiss': UiReqDef<
    z.infer<typeof uiHostAgentConfirmationDismissBodySchema>,
    HostAgentConfirmationDismissResponse
  >
  readonly 'hostAgent.proposals.list': UiReqDef<
    z.infer<typeof uiHostAgentProposalsListBodySchema>,
    HostAgentProposalsListResponse
  >
  readonly 'hostAgent.proposals.approve': UiReqDef<
    z.infer<typeof uiHostAgentProposalApproveBodySchema>,
    HostAgentProposalApproveResponse
  >
  readonly 'hostAgent.proposals.reject': UiReqDef<
    z.infer<typeof uiHostAgentProposalRejectBodySchema>,
    HostAgentProposalRejectResponse
  >
  readonly 'hostAgent.cron.list': UiReqDef<
    z.infer<typeof uiHostAgentCronListBodySchema>,
    HostAgentCronListResponse
  >
  readonly 'hostAgent.cron.upsert': UiReqDef<
    z.infer<typeof uiHostAgentCronUpsertBodySchema>,
    HostAgentCronUpsertResponse
  >
  readonly 'hostAgent.cron.toggle': UiReqDef<
    z.infer<typeof uiHostAgentCronToggleBodySchema>,
    HostAgentCronToggleResponse
  >
  readonly 'hostAgent.cron.delete': UiReqDef<z.infer<typeof uiHostAgentCronDeleteBodySchema>, EmptyBody>
  readonly 'hostAgent.cron.runNow': UiReqDef<
    z.infer<typeof uiHostAgentCronRunNowBodySchema>,
    HostAgentCronRunNowResponse
  >
  readonly 'hostAgent.triggers.list': UiReqDef<
    z.infer<typeof uiHostAgentTriggersListBodySchema>,
    HostAgentTriggersListResponse
  >
  readonly 'hostAgent.triggers.cancel': UiReqDef<
    z.infer<typeof uiHostAgentTriggersCancelBodySchema>,
    HostAgentTriggersCancelResponse
  >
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
  readonly 'hostAgent.queueEdit': UiReqDef<
    z.infer<typeof uiHostAgentQueueEditBodySchema>,
    HostAgentQueueEditResponse
  >
  readonly 'hostAgent.event': UiEvtDef<HostAgentEventBody & { deviceId: string }>
}

/** /ws/ui Host Agent、提案闭环与原生 Cron op 定义（hostAgent.v1）。 */
export const uiHostAgentOps: UiHostAgentOps = {
  'hostAgent.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentListBodySchema,
    response: hostAgentListResponseSchema,
  },
  'hostAgent.get': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentGetBodySchema,
    response: hostAgentGetResponseSchema,
  },
  'hostAgent.configure': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentConfigureBodySchema,
    response: hostAgentConfigureResponseSchema,
  },
  'hostAgent.subscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentSubscribeBodySchema,
    response: hostAgentSubscribeResponseSchema,
  },
  'hostAgent.unsubscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentUnsubscribeBodySchema,
    response: emptyObjectSchema,
  },
  'hostAgent.history': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentHistoryBodySchema,
    response: hostAgentHistoryResponseSchema,
  },
  'hostAgent.send': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentSendBodySchema,
    response: hostAgentSendResponseSchema,
  },
  'hostAgent.abort': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentAbortBodySchema,
    response: emptyObjectSchema,
  },
  'hostAgent.retry': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentRetryBodySchema,
    response: hostAgentRetryResponseSchema,
  },
  'hostAgent.compress': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentCompressBodySchema,
    response: hostAgentCompressResponseSchema,
  },
  'hostAgent.confirmations.dismiss': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentConfirmationDismissBodySchema,
    response: hostAgentConfirmationDismissResponseSchema,
  },
  'hostAgent.proposals.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentProposalsListBodySchema,
    response: hostAgentProposalsListResponseSchema,
  },
  'hostAgent.proposals.approve': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentProposalApproveBodySchema,
    response: hostAgentProposalApproveResponseSchema,
  },
  'hostAgent.proposals.reject': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentProposalRejectBodySchema,
    response: hostAgentProposalRejectResponseSchema,
  },
  'hostAgent.cron.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentCronListBodySchema,
    response: hostAgentCronListResponseSchema,
  },
  'hostAgent.cron.upsert': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentCronUpsertBodySchema,
    response: hostAgentCronUpsertResponseSchema,
  },
  'hostAgent.cron.toggle': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentCronToggleBodySchema,
    response: hostAgentCronToggleResponseSchema,
  },
  'hostAgent.cron.delete': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentCronDeleteBodySchema,
    response: emptyObjectSchema,
  },
  'hostAgent.cron.runNow': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentCronRunNowBodySchema,
    response: hostAgentCronRunNowResponseSchema,
  },
  'hostAgent.triggers.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentTriggersListBodySchema,
    response: hostAgentTriggersListResponseSchema,
  },
  'hostAgent.triggers.cancel': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentTriggersCancelBodySchema,
    response: hostAgentTriggersCancelResponseSchema,
  },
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
  'hostAgent.queueEdit': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiHostAgentQueueEditBodySchema,
    response: hostAgentQueueEditResponseSchema,
  },
  'hostAgent.event': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiHostAgentEventBodySchema,
  },
}
