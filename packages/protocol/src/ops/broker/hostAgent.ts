import type { z } from 'zod'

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
  hostAgentEventBodySchema,
  hostAgentRemoteBoardBodySchema,
  hostAgentRemoteBoardResponseSchema,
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
  type HostAgentEventBody,
  type HostAgentRemoteBoardResponse,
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
} from '../../hostAgent.js'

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
  readonly 'hostAgent.event': EvtDef<HostAgentEventBody>
}

/** broker 分层记忆运维与跨机远端编排 op 定义（单机控制面已统一迁至 `bot.rpc`）。 */
export const brokerHostAgentOps: BrokerHostAgentOps = {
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
  'hostAgent.event': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: hostAgentEventBodySchema,
  },
}
