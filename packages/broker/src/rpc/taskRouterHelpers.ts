import {
  hasScmV1,
  hasSubtasksV1,
  hasTasksV1,
  hasTasksV2,
  isTasksV2OnlyOp,
  projectChatSummaryToV2,
  projectChatSummaryWithoutScm,
  projectChatSummaryWithoutSubtasks,
  projectChatSummaryWithoutTasks,
  projectChatSummaryWithoutTasksV2,
  type ChatSummary,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'

/** 按协商特性集把单条 ChatSummary 投影为对端可识别的严格 schema。 */
export function projectChatSummaryForFeatures(
  summary: ChatSummary,
  negotiated: Iterable<string>,
  hasChatV3: boolean,
): ChatSummary {
  if (!hasChatV3) return projectChatSummaryToV2(summary)
  let next = summary
  if (!hasTasksV1(negotiated)) next = projectChatSummaryWithoutTasks(next)
  else if (!hasTasksV2(negotiated)) next = projectChatSummaryWithoutTasksV2(next)
  if (!hasScmV1(negotiated)) next = projectChatSummaryWithoutScm(next)
  if (!hasSubtasksV1(negotiated)) next = projectChatSummaryWithoutSubtasks(next)
  return next
}

/** 校验 `task.*` 与 `project.inspect` / `project.gitInit` 协商门槛。 */
export function assertTaskOrProjectOpNegotiated(
  op: string,
  negotiated: Iterable<string>,
): void {
  if (isTasksV2OnlyOp(op)) {
    if (!hasTasksV2(negotiated)) {
      throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${op} requires tasks.v2 negotiation`)
    }
    return
  }
  if (!hasTasksV1(negotiated)) {
    throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${op} requires tasks.v1 negotiation`)
  }
}

export function requireCodeReviewService<T>(service: T | null | undefined, op: string): T {
  if (service === null || service === undefined) {
    throw new BrokerRequestError('SERVICE_UNAVAILABLE', `${op}: code review service is not available`)
  }
  return service
}
