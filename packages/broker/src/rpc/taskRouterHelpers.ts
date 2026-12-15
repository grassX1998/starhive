import {
  hasTasksV1,
  hasTasksV2,
  isTasksV2OnlyOp,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'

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
