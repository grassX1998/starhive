/**
 * Adapter-level failure shape and the final exception projection.
 *
 * Route factories throw `ApiError`; the façade's catch-all converts anything
 * thrown into the wire failure via {@link failureFrom}. A failure may carry an
 * HTTP status (clock guard 503); the route helper uses it for the response code
 * while every status-less failure keeps the legacy HTTP 200 RPC envelope.
 */
import type { StarhiveApiFailure } from './types.js'

/** Adapter-level failure with a stable machine-readable code. */
export class ApiError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>
  /** Optional HTTP status the route helper must honor. */
  readonly status?: number

  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> = {},
    status?: number,
  ) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.details = details
    if (status !== undefined) this.status = status
  }
}

/** Only real HTTP client/server error codes may escape the RPC envelope. */
function httpStatus(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined
  return value >= 400 && value <= 599 ? value : undefined
}

function failureStatus(error: unknown, code: string): number | undefined {
  if (error instanceof ApiError) return error.status
  if (typeof error === 'object' && error !== null) {
    const direct = httpStatus((error as Record<string, unknown>).status)
    if (direct !== undefined) return direct
  }
  // Device/identity layers wrap the guard and drop its `status`; the stable
  // code still pins the contract.
  return code === 'CLOCK_UNSAFE' ? 503 : undefined
}

export function failureFrom(error: unknown): StarhiveApiFailure {
  if (error instanceof ApiError) {
    const status = failureStatus(error, error.code)
    return {
      code: error.code,
      message: error.message,
      details: error.details,
      ...(status === undefined ? {} : { status }),
    }
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    if (typeof record.code === 'string' && record.code.length > 0) {
      const status = failureStatus(error, record.code)
      return {
        code: record.code,
        message: typeof record.message === 'string' ? record.message : record.code,
        details:
          typeof record.details === 'object' && record.details !== null
            ? (record.details as Record<string, unknown>)
            : {},
        ...(status === undefined ? {} : { status }),
      }
    }
  }
  return {
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  }
}
