/**
 * Contract tests for the RPC failure exit: status-bearing errors (the clock
 * guard's 503) reach the HTTP response code, while ordinary adapter failures
 * keep the legacy HTTP 200 envelope.
 *
 * @module @starhive/control/api/http-status.test
 */
import { describe, expect, it } from 'vitest'
import { ClockUnsafeError } from '../core/store/index.js'
import { failureFrom } from './handlers/errors.js'
import type { StarhiveApiHandler } from './handlers.js'
import { ApiError } from './handlers.js'
import { createRouteFetch, STARHIVE_API_ENDPOINT } from './index.js'

function request(): Request {
  return new Request('http://127.0.0.1/api/starhive', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: 'rpc-clock',
      method: STARHIVE_API_ENDPOINT,
      payload: { endpoint: 'devices/approve', payload: {} },
    }),
  })
}

function failing(error: unknown): StarhiveApiHandler {
  return async () => ({ ok: false, error: failureFrom(error) })
}

async function dispatch(error: unknown): Promise<{
  status: number
  body: { result?: { ok: boolean; error?: { code: string; status?: number } } }
}> {
  const response = await createRouteFetch(failing(error))(request())
  return {
    status: response.status,
    body: (await response.json()) as {
      result?: { ok: boolean; error?: { code: string; status?: number } }
    },
  }
}

describe('management RPC HTTP status', () => {
  it('returns 503 for the clock guard refusal', async () => {
    const result = await dispatch(new ClockUnsafeError('CLOCK_ROLLBACK', 'clock is unsafe'))
    expect(result.status).toBe(503)
    expect(result.body.result).toMatchObject({
      ok: false,
      error: { code: 'CLOCK_UNSAFE', status: 503 },
    })
  })

  it('maps a wrapped CLOCK_UNSAFE failure to 503 as well', async () => {
    const deviceError = Object.assign(new Error('wrapped clock refusal'), {
      code: 'CLOCK_UNSAFE',
    })
    const result = await dispatch(deviceError)
    expect(result.status).toBe(503)
    expect(result.body.result?.error?.code).toBe('CLOCK_UNSAFE')
  })

  it('honors an explicit ApiError status and keeps other failures at 200', async () => {
    const conflict = await dispatch(new ApiError('revision_conflict', 'stale', {}, 409))
    expect(conflict.status).toBe(409)

    const plain = await dispatch(new ApiError('invalid_request', 'bad payload'))
    expect(plain.status).toBe(200)
    expect(plain.body.result).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    })
  })
})
