import type { z } from 'zod'

import { ackBodySchema } from '../../brokerBodies.js'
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
  hostAgentQueueEditBodySchema,
  hostAgentQueueEditResponseSchema,
  hostAgentRemoteBoardBodySchema,
  hostAgentRemoteBoardResponseSchema,
  hostAgentRemoteDelegateBodySchema,
  hostAgentRemoteDelegateResponseSchema,
  hostAgentRemoteDeviceTaskCreateBodySchema,
  hostAgentRemoteProjectRegisterBodySchema,
  hostAgentRemoteProjectRegisterResponseSchema,
  hostAgentRemoteTaskAnswerBodySchema,
  hostAgentRemoteTaskApplyCopyBodySchema,
  hostAgentRemoteTaskApplyCopyResponseSchema,
  hostAgentRemoteTaskArchiveBodySchema,
  hostAgentRemoteTaskConfirmationBodySchema,
  hostAgentRemoteTaskConfirmationResponseSchema,
  hostAgentRemoteTaskCreateBodySchema,
  hostAgentRemoteTaskCreateResponseSchema,
  hostAgentRemoteTaskDetailBodySchema,
  hostAgentRemoteTaskDetailResponseSchema,
  hostAgentRemoteTaskDiffBodySchema,
  hostAgentRemoteTaskDiffResponseSchema,
  hostAgentRemoteTaskMergeLocalBodySchema,
  hostAgentRemoteTaskMergeLocalResponseSchema,
  hostAgentRemoteTaskOkResponseSchema,
  hostAgentRemoteTaskPromoteBodySchema,
  hostAgentRemoteTaskPromoteResponseSchema,
  hostAgentRemoteTaskReopenBodySchema,
  hostAgentRemoteTaskReopenResponseSchema,
  hostAgentRemoteTaskResumeDeliveryBodySchema,
  hostAgentRemoteTaskResumeDeliveryResponseSchema,
  hostAgentRemoteTaskRollbackBodySchema,
  hostAgentRemoteTaskRollbackResponseSchema,
  hostAgentRemoteTaskSendBodySchema,
  hostAgentRemoteTaskStopBodySchema,
  hostAgentSendBodySchema,
  hostAgentSendResponseSchema,
  hostAgentSubscribeBodySchema,
  hostAgentSubscribeResponseSchema,
  hostAgentTriggersCancelBodySchema,
  hostAgentTriggersCancelResponseSchema,
  hostAgentTriggersListBodySchema,
  hostAgentTriggersListResponseSchema,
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
  type HostAgentQueueEditResponse,
  type HostAgentRemoteBoardResponse,
  type HostAgentRemoteDelegateResponse,
  type HostAgentRemoteProjectRegisterResponse,
  type HostAgentRemoteTaskApplyCopyResponse,
  type HostAgentRemoteTaskConfirmationResponse,
  type HostAgentRemoteTaskCreateResponse,
  type HostAgentRemoteTaskDetailResponse,
  type HostAgentRemoteTaskDiffResponse,
  type HostAgentRemoteTaskMergeLocalResponse,
  type HostAgentRemoteTaskOkResponse,
  type HostAgentRemoteTaskPromoteResponse,
  type HostAgentRemoteTaskReopenResponse,
  type HostAgentRemoteTaskResumeDeliveryResponse,
  type HostAgentRemoteTaskRollbackResponse,
  type HostAgentRetryResponse,
  type HostAgentSendResponse,
  type HostAgentSubscribeResponse,
  type HostAgentTriggersCancelResponse,
  type HostAgentTriggersListResponse,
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
  readonly 'hostAgent.triggers.list': ReqDef<
    z.infer<typeof hostAgentTriggersListBodySchema>,
    HostAgentTriggersListResponse
  >
  readonly 'hostAgent.triggers.cancel': ReqDef<
    z.infer<typeof hostAgentTriggersCancelBodySchema>,
    HostAgentTriggersCancelResponse
  >
  readonly 'hostAgent.memory.inspect': ReqDef<
    z.infer<typeof hostAgentMemoryInspectBodySchema>,
    HostAgentMemoryInspectResponse
  >
  readonly 'hostAgent.memory.readTopic': ReqDef<
    z.infer<typeof hostAgentMemoryReadTopicBodySchema>,
    HostAgentMemoryReadTopicResponse
  >
  readonly 'hostAgent.memory.deleteTopic': ReqDef<
    z.infer<typeof hostAgentMemoryDeleteTopicBodySchema>,
    HostAgentMemoryDeleteTopicResponse
  >
  readonly 'hostAgent.memory.clearScope': ReqDef<
    z.infer<typeof hostAgentMemoryClearScopeBodySchema>,
    HostAgentMemoryClearScopeResponse
  >
  readonly 'hostAgent.queueEdit': ReqDef<
    z.infer<typeof hostAgentQueueEditBodySchema>,
    HostAgentQueueEditResponse
  >
  readonly 'hostAgent.remote.board': ReqDef<
    z.infer<typeof hostAgentRemoteBoardBodySchema>,
    HostAgentRemoteBoardResponse
  >
  readonly 'hostAgent.remote.taskDetail': ReqDef<
    z.infer<typeof hostAgentRemoteTaskDetailBodySchema>,
    HostAgentRemoteTaskDetailResponse
  >
  readonly 'hostAgent.remote.taskCreate': ReqDef<
    z.infer<typeof hostAgentRemoteTaskCreateBodySchema>,
    HostAgentRemoteTaskCreateResponse
  >
  readonly 'hostAgent.remote.deviceTaskCreate': ReqDef<
    z.infer<typeof hostAgentRemoteDeviceTaskCreateBodySchema>,
    HostAgentRemoteTaskCreateResponse
  >
  readonly 'hostAgent.remote.projectRegister': ReqDef<
    z.infer<typeof hostAgentRemoteProjectRegisterBodySchema>,
    HostAgentRemoteProjectRegisterResponse
  >
  readonly 'hostAgent.remote.taskMergeLocal': ReqDef<
    z.infer<typeof hostAgentRemoteTaskMergeLocalBodySchema>,
    HostAgentRemoteTaskMergeLocalResponse
  >
  readonly 'hostAgent.remote.taskApplyCopy': ReqDef<
    z.infer<typeof hostAgentRemoteTaskApplyCopyBodySchema>,
    HostAgentRemoteTaskApplyCopyResponse
  >
  readonly 'hostAgent.remote.taskDiff': ReqDef<
    z.infer<typeof hostAgentRemoteTaskDiffBodySchema>,
    HostAgentRemoteTaskDiffResponse
  >
  readonly 'hostAgent.remote.taskRollback': ReqDef<
    z.infer<typeof hostAgentRemoteTaskRollbackBodySchema>,
    HostAgentRemoteTaskRollbackResponse
  >
  readonly 'hostAgent.remote.taskReopen': ReqDef<
    z.infer<typeof hostAgentRemoteTaskReopenBodySchema>,
    HostAgentRemoteTaskReopenResponse
  >
  readonly 'hostAgent.remote.taskSend': ReqDef<
    z.infer<typeof hostAgentRemoteTaskSendBodySchema>,
    HostAgentRemoteTaskOkResponse
  >
  readonly 'hostAgent.remote.taskPromote': ReqDef<
    z.infer<typeof hostAgentRemoteTaskPromoteBodySchema>,
    HostAgentRemoteTaskPromoteResponse
  >
  readonly 'hostAgent.remote.taskStop': ReqDef<
    z.infer<typeof hostAgentRemoteTaskStopBodySchema>,
    HostAgentRemoteTaskOkResponse
  >
  readonly 'hostAgent.remote.taskArchive': ReqDef<
    z.infer<typeof hostAgentRemoteTaskArchiveBodySchema>,
    HostAgentRemoteTaskOkResponse
  >
  readonly 'hostAgent.remote.taskAnswer': ReqDef<
    z.infer<typeof hostAgentRemoteTaskAnswerBodySchema>,
    HostAgentRemoteTaskOkResponse
  >
  readonly 'hostAgent.remote.taskConfirmation': ReqDef<
    z.infer<typeof hostAgentRemoteTaskConfirmationBodySchema>,
    HostAgentRemoteTaskConfirmationResponse
  >
  readonly 'hostAgent.remote.taskResumeDelivery': ReqDef<
    z.infer<typeof hostAgentRemoteTaskResumeDeliveryBodySchema>,
    HostAgentRemoteTaskResumeDeliveryResponse
  >
  readonly 'hostAgent.remote.delegate': ReqDef<
    z.infer<typeof hostAgentRemoteDelegateBodySchema>,
    HostAgentRemoteDelegateResponse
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
  'hostAgent.triggers.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentTriggersListBodySchema,
    response: hostAgentTriggersListResponseSchema,
  },
  'hostAgent.triggers.cancel': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentTriggersCancelBodySchema,
    response: hostAgentTriggersCancelResponseSchema,
  },
  'hostAgent.memory.inspect': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentMemoryInspectBodySchema,
    response: hostAgentMemoryInspectResponseSchema,
  },
  'hostAgent.memory.readTopic': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentMemoryReadTopicBodySchema,
    response: hostAgentMemoryReadTopicResponseSchema,
  },
  'hostAgent.memory.deleteTopic': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentMemoryDeleteTopicBodySchema,
    response: hostAgentMemoryDeleteTopicResponseSchema,
  },
  'hostAgent.memory.clearScope': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentMemoryClearScopeBodySchema,
    response: hostAgentMemoryClearScopeResponseSchema,
  },
  'hostAgent.queueEdit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentQueueEditBodySchema,
    response: hostAgentQueueEditResponseSchema,
  },
  'hostAgent.remote.board': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteBoardBodySchema,
    response: hostAgentRemoteBoardResponseSchema,
  },
  'hostAgent.remote.taskDetail': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskDetailBodySchema,
    response: hostAgentRemoteTaskDetailResponseSchema,
  },
  'hostAgent.remote.taskCreate': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskCreateBodySchema,
    response: hostAgentRemoteTaskCreateResponseSchema,
  },
  'hostAgent.remote.deviceTaskCreate': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteDeviceTaskCreateBodySchema,
    response: hostAgentRemoteTaskCreateResponseSchema,
  },
  'hostAgent.remote.projectRegister': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteProjectRegisterBodySchema,
    response: hostAgentRemoteProjectRegisterResponseSchema,
  },
  'hostAgent.remote.taskMergeLocal': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskMergeLocalBodySchema,
    response: hostAgentRemoteTaskMergeLocalResponseSchema,
  },
  'hostAgent.remote.taskApplyCopy': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskApplyCopyBodySchema,
    response: hostAgentRemoteTaskApplyCopyResponseSchema,
  },
  'hostAgent.remote.taskDiff': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskDiffBodySchema,
    response: hostAgentRemoteTaskDiffResponseSchema,
  },
  'hostAgent.remote.taskRollback': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskRollbackBodySchema,
    response: hostAgentRemoteTaskRollbackResponseSchema,
  },
  'hostAgent.remote.taskReopen': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskReopenBodySchema,
    response: hostAgentRemoteTaskReopenResponseSchema,
  },
  'hostAgent.remote.taskSend': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskSendBodySchema,
    response: hostAgentRemoteTaskOkResponseSchema,
  },
  'hostAgent.remote.taskPromote': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskPromoteBodySchema,
    response: hostAgentRemoteTaskPromoteResponseSchema,
  },
  'hostAgent.remote.taskStop': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskStopBodySchema,
    response: hostAgentRemoteTaskOkResponseSchema,
  },
  'hostAgent.remote.taskArchive': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskArchiveBodySchema,
    response: hostAgentRemoteTaskOkResponseSchema,
  },
  'hostAgent.remote.taskAnswer': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskAnswerBodySchema,
    response: hostAgentRemoteTaskOkResponseSchema,
  },
  'hostAgent.remote.taskConfirmation': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskConfirmationBodySchema,
    response: hostAgentRemoteTaskConfirmationResponseSchema,
  },
  'hostAgent.remote.taskResumeDelivery': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteTaskResumeDeliveryBodySchema,
    response: hostAgentRemoteTaskResumeDeliveryResponseSchema,
  },
  'hostAgent.remote.delegate': {
    kind: 'req',
    direction: 'gateway->broker',
    body: hostAgentRemoteDelegateBodySchema,
    response: hostAgentRemoteDelegateResponseSchema,
  },
  'hostAgent.event': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: hostAgentEventBodySchema,
  },
}
