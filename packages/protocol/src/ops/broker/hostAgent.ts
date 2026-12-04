import type { z } from 'zod'

import { ackBodySchema } from '../../brokerBodies.js'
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
  hostAgentSendBodySchema,
  hostAgentSendResponseSchema,
  hostAgentSubscribeBodySchema,
  hostAgentSubscribeResponseSchema,
  hostAgentUnsubscribeBodySchema,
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
} from '../../hostAgent.js'

type AckBody = z.infer<typeof ackBodySchema>

type ReqDef<Req, Res> = {
  readonly kind: 'req'
  readonly direction: 'gateway->broker'
  readonly body: z.ZodType<Req, z.ZodTypeDef, unknown>
  readonly response: z.ZodType<Res, z.ZodTypeDef, unknown>
}

type EvtDef<Body> = {
  readonly kind: 'evt'
  readonly direction: 'broker->gateway'
  readonly body: z.ZodType<Body, z.ZodTypeDef, unknown>
}

export interface BrokerHostAgentOps {
  readonly 'hostAgent.list': ReqDef<z.infer<typeof hostAgentListBodySchema>, HostAgentListResponse>
  readonly 'hostAgent.get': ReqDef<z.infer<typeof hostAgentGetBodySchema>, HostAgentGetResponse>
  readonly 'hostAgent.configure': ReqDef<
    z.infer<typeof hostAgentConfigureBodySchema>,
    HostAgentConfigureResponse
  >
  readonly 'hostAgent.subscribe': ReqDef<
    z.infer<typeof hostAgentSubscribeBodySchema>,
    HostAgentSubscribeResponse
  >
  readonly 'hostAgent.unsubscribe': ReqDef<z.infer<typeof hostAgentUnsubscribeBodySchema>, AckBody>
  readonly 'hostAgent.history': ReqDef<
    z.infer<typeof hostAgentHistoryBodySchema>,
    HostAgentHistoryResponse
  >
  readonly 'hostAgent.send': ReqDef<z.infer<typeof hostAgentSendBodySchema>, HostAgentSendResponse>
  readonly 'hostAgent.abort': ReqDef<z.infer<typeof hostAgentAbortBodySchema>, AckBody>
  readonly 'hostAgent.retry': ReqDef<z.infer<typeof hostAgentRetryBodySchema>, HostAgentRetryResponse>
  readonly 'hostAgent.compress': ReqDef<
    z.infer<typeof hostAgentCompressBodySchema>,
    HostAgentCompressResponse
  >
  readonly 'hostAgent.confirmations.dismiss': ReqDef<
    z.infer<typeof hostAgentConfirmationDismissBodySchema>,
    HostAgentConfirmationDismissResponse
  >
  readonly 'hostAgent.proposals.list': ReqDef<
    z.infer<typeof hostAgentProposalsListBodySchema>,
    HostAgentProposalsListResponse
  >
  readonly 'hostAgent.proposals.approve': ReqDef<
    z.infer<typeof hostAgentProposalApproveBodySchema>,
    HostAgentProposalApproveResponse
  >
  readonly 'hostAgent.proposals.reject': ReqDef<
    z.infer<typeof hostAgentProposalRejectBodySchema>,
    HostAgentProposalRejectResponse
  >
  readonly 'hostAgent.cron.list': ReqDef<
    z.infer<typeof hostAgentCronListBodySchema>,
    HostAgentCronListResponse
  >
  readonly 'hostAgent.cron.upsert': ReqDef<
    z.infer<typeof hostAgentCronUpsertBodySchema>,
    HostAgentCronUpsertResponse
  >
  readonly 'hostAgent.cron.toggle': ReqDef<
    z.infer<typeof hostAgentCronToggleBodySchema>,
    HostAgentCronToggleResponse
  >
  readonly 'hostAgent.cron.delete': ReqDef<z.infer<typeof hostAgentCronDeleteBodySchema>, AckBody>
  readonly 'hostAgent.cron.runNow': ReqDef<
    z.infer<typeof hostAgentCronRunNowBodySchema>,
    HostAgentCronRunNowResponse
  >
  readonly 'hostAgent.queueEdit': ReqDef<
    z.infer<typeof hostAgentQueueEditBodySchema>,
    HostAgentQueueEditResponse
  >
  readonly 'hostAgent.event': EvtDef<HostAgentEventBody>
}

/** broker Host Agent、提案闭环与原生 Cron op 定义（hostAgent.v1）。 */
export const brokerHostAgentOps: BrokerHostAgentOps = {
  'hostAgent.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentListBodySchema,
    response: hostAgentListResponseSchema,
  },
  'hostAgent.get': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentGetBodySchema,
    response: hostAgentGetResponseSchema,
  },
  'hostAgent.configure': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentConfigureBodySchema,
    response: hostAgentConfigureResponseSchema,
  },
  'hostAgent.subscribe': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentSubscribeBodySchema,
    response: hostAgentSubscribeResponseSchema,
  },
  'hostAgent.unsubscribe': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentUnsubscribeBodySchema,
    response: ackBodySchema,
  },
  'hostAgent.history': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentHistoryBodySchema,
    response: hostAgentHistoryResponseSchema,
  },
  'hostAgent.send': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentSendBodySchema,
    response: hostAgentSendResponseSchema,
  },
  'hostAgent.abort': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentAbortBodySchema,
    response: ackBodySchema,
  },
  'hostAgent.retry': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRetryBodySchema,
    response: hostAgentRetryResponseSchema,
  },
  'hostAgent.compress': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentCompressBodySchema,
    response: hostAgentCompressResponseSchema,
  },
  'hostAgent.confirmations.dismiss': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentConfirmationDismissBodySchema,
    response: hostAgentConfirmationDismissResponseSchema,
  },
  'hostAgent.proposals.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentProposalsListBodySchema,
    response: hostAgentProposalsListResponseSchema,
  },
  'hostAgent.proposals.approve': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentProposalApproveBodySchema,
    response: hostAgentProposalApproveResponseSchema,
  },
  'hostAgent.proposals.reject': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentProposalRejectBodySchema,
    response: hostAgentProposalRejectResponseSchema,
  },
  'hostAgent.cron.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentCronListBodySchema,
    response: hostAgentCronListResponseSchema,
  },
  'hostAgent.cron.upsert': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentCronUpsertBodySchema,
    response: hostAgentCronUpsertResponseSchema,
  },
  'hostAgent.cron.toggle': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentCronToggleBodySchema,
    response: hostAgentCronToggleResponseSchema,
  },
  'hostAgent.cron.delete': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentCronDeleteBodySchema,
    response: ackBodySchema,
  },
  'hostAgent.cron.runNow': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentCronRunNowBodySchema,
    response: hostAgentCronRunNowResponseSchema,
  },
  'hostAgent.queueEdit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentQueueEditBodySchema,
    response: hostAgentQueueEditResponseSchema,
  },
  'hostAgent.event': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: hostAgentEventBodySchema,
  },
}
