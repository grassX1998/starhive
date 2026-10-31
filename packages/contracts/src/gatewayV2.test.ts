import { describe, expect, it } from 'vitest'
import {
  CONTROL_INSTANCE_ID_PREFIX,
  GATEWAY_CONFIG_SCHEMA_VERSION,
  GATEWAY_DEPLOYMENT_MODES,
  GATEWAY_STATES,
  controlInstanceIdSchema,
  gatewayConfigSchema,
  gatewayDtoSchema,
  newControlInstanceId,
} from './gatewayV2.js'

const INSTANCE = `ci_${'a'.repeat(32)}`
const DIGEST = 'a'.repeat(64)

const listener = {
  bind: '10.156.217.13',
  port: 8843,
  routeId: 'route_main',
  service: 'bootstrap',
  target: { host: '127.0.0.1', port: 8792 },
}

function config(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: GATEWAY_CONFIG_SCHEMA_VERSION,
    gatewayId: 'gw_local',
    listeners: [
      listener,
      {
        bind: '10.156.217.13',
        port: 8844,
        routeId: 'route_main',
        service: 'mtls',
        target: { host: '127.0.0.1', port: 8791 },
      },
    ],
    limits: {
      maxConnections: 256,
      perConnectionBufferBytes: 262144,
      totalBufferBytes: 67108864,
    },
    ...overrides,
  }
}

function dto(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'gw_local',
    deploymentMode: 'local-managed',
    state: 'ready',
    ownerControlInstanceId: INSTANCE,
    listeners: [listener],
    limits: config().limits,
    updatedAt: '2026-10-31T00:00:00.000Z',
    ...overrides,
  }
}

describe('controlInstanceId', () => {
  it('accepts the prefixed lowercase form and mints valid ids', () => {
    expect(controlInstanceIdSchema.safeParse(INSTANCE).success).toBe(true)
    const minted = newControlInstanceId()
    expect(minted.startsWith(CONTROL_INSTANCE_ID_PREFIX)).toBe(true)
    expect(controlInstanceIdSchema.safeParse(minted).success).toBe(true)
  })

  it('rejects display-name-like, short, uppercase and unknown-prefix values', () => {
    for (const value of [
      'control',
      'dev_abc',
      'ci_short',
      `ci_${'A'.repeat(32)}`,
      `ci_${'a'.repeat(15)}`,
      `ci_${'a'.repeat(65)}`,
    ]) {
      expect(controlInstanceIdSchema.safeParse(value).success).toBe(false)
    }
  })
})

describe('gatewayConfigSchema', () => {
  it('accepts the approved stage-1 two-listener shape', () => {
    const parsed = gatewayConfigSchema.safeParse(config())
    expect(parsed.success).toBe(true)
  })

  it('rejects the unspecified bind address and out-of-range ports', () => {
    for (const bind of ['0.0.0.0', '::', 'example.com', '10.156.217']) {
      const result = gatewayConfigSchema.safeParse(
        config({ listeners: [{ ...listener, bind }] }),
      )
      expect(result.success).toBe(false)
    }
    expect(
      gatewayConfigSchema.safeParse(config({ listeners: [{ ...listener, port: 80 }] }))
        .success,
    ).toBe(false)
    expect(
      gatewayConfigSchema.safeParse({
        ...config(),
        limits: { maxConnections: 1, perConnectionBufferBytes: 10, totalBufferBytes: 9 },
      }).success,
    ).toBe(false)
  })

  it('requires a loopback target and rejects unknown fields', () => {
    expect(
      gatewayConfigSchema.safeParse(
        config({
          listeners: [{ ...listener, target: { host: '10.0.0.9', port: 8792 } }],
        }),
      ).success,
    ).toBe(false)
    expect(
      gatewayConfigSchema.safeParse(config({ defaultRoute: 'route_main' })).success,
    ).toBe(false)
    expect(
      gatewayConfigSchema.safeParse(
        config({ listeners: [{ ...listener, socks: true }] }),
      ).success,
    ).toBe(false)
  })

  it('rejects duplicate bind/port and duplicate route/service rows', () => {
    const duplicatePort = gatewayConfigSchema.safeParse({
      ...config(),
      listeners: [listener, { ...listener, service: 'mtls' }],
    })
    expect(duplicatePort.success).toBe(false)

    const duplicateRouteService = gatewayConfigSchema.safeParse({
      ...config(),
      listeners: [listener, { ...listener, port: 9000 }],
    })
    expect(duplicateRouteService.success).toBe(false)
  })
})

describe('gatewayDtoSchema', () => {
  it('accepts the public projection and all three deployment modes', () => {
    for (const mode of GATEWAY_DEPLOYMENT_MODES) {
      expect(gatewayDtoSchema.safeParse(dto({ deploymentMode: mode })).success).toBe(true)
    }
    for (const state of GATEWAY_STATES) {
      expect(gatewayDtoSchema.safeParse(dto({ state })).success).toBe(true)
    }
  })

  it('rejects unknown fields, raw payloads and invalid owner ids', () => {
    expect(gatewayDtoSchema.safeParse(dto({ configJson: '{}' })).success).toBe(false)
    expect(gatewayDtoSchema.safeParse(dto({ privateKey: 'pem' })).success).toBe(false)
    expect(gatewayDtoSchema.safeParse(dto({ ownerControlInstanceId: 'self' })).success).toBe(
      false,
    )
    expect(gatewayDtoSchema.safeParse(dto({ errorCode: 'SOMETHING_ELSE' })).success).toBe(
      false,
    )
    expect(
      gatewayDtoSchema.safeParse(dto({ lastCheckedAt: 'yesterday' })).success,
    ).toBe(false)
    expect(DIGEST).toHaveLength(64)
  })
})
