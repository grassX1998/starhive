import { BrokerRequestError } from '../shared/errors.js'

export function requireCodeReviewService<T>(service: T | null | undefined, op: string): T {
  if (service === null || service === undefined) {
    throw new BrokerRequestError('SERVICE_UNAVAILABLE', `${op}: code review service is not available`)
  }
  return service
}
