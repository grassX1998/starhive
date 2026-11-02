/**
 * Stable gateway error contract: closed set, complete messages, strict shape.
 *
 * @module @starhive/contracts/gateway-errors.test
 */
import { describe, expect, it } from 'vitest'
import {
  GATEWAY_ERROR_CODES,
  GATEWAY_ERROR_MESSAGES,
  gatewayErrorCodeSchema,
  gatewayErrorMessage,
  gatewayErrorSchema,
  isGatewayErrorCode,
} from './gatewayErrors.js'

describe('gateway error contract', () => {
  it('contains the bootstrap and management codes WP04a/WP04b rely on', () => {
    for (const code of [
      'TICKET_INVALID',
      'TICKET_ALREADY_REVEALED',
      'CLAIM_CONFLICT',
      'CLAIM_RECOVERY_EXPIRED',
      'INSTALL_SLOT_CONFLICT',
      'RATE_LIMITED',
      'REQUEST_TOO_LARGE',
      'INVALID_REQUEST',
      'NOT_FOUND',
      'METHOD_NOT_ALLOWED',
      'ENROLLMENT_UNAVAILABLE',
      'PKI_STATE_INVALID',
      'CLOCK_UNSAFE',
      'INTERNAL',
    ]) {
      expect(GATEWAY_ERROR_CODES as readonly string[]).toContain(code)
    }
  })

  it('has a stable non-empty message for every code and nothing else', () => {
    expect(Object.keys(GATEWAY_ERROR_MESSAGES).sort()).toEqual(
      [...GATEWAY_ERROR_CODES].sort(),
    )
    for (const code of GATEWAY_ERROR_CODES) {
      expect(GATEWAY_ERROR_MESSAGES[code].length).toBeGreaterThan(0)
      expect(gatewayErrorMessage(code)).toBe(GATEWAY_ERROR_MESSAGES[code])
    }
  })

  it('rejects unknown codes and accepts the closed set only', () => {
    for (const code of GATEWAY_ERROR_CODES) {
      expect(gatewayErrorCodeSchema.parse(code)).toBe(code)
      expect(isGatewayErrorCode(code)).toBe(true)
    }
    expect(() => gatewayErrorCodeSchema.parse('TICKET_WHATEVER')).toThrow()
    expect(isGatewayErrorCode('TICKET_WHATEVER')).toBe(false)
    expect(isGatewayErrorCode(42)).toBe(false)
  })

  it('parses a structured error strictly', () => {
    expect(
      gatewayErrorSchema.parse({
        code: 'RATE_LIMITED',
        message: GATEWAY_ERROR_MESSAGES.RATE_LIMITED,
        retryable: true,
      }),
    ).toEqual({
      code: 'RATE_LIMITED',
      message: GATEWAY_ERROR_MESSAGES.RATE_LIMITED,
      retryable: true,
    })
    expect(() =>
      gatewayErrorSchema.parse({
        code: 'RATE_LIMITED',
        message: 'limited',
        retryable: false,
        extra: 'nope',
      }),
    ).toThrow()
  })
})
