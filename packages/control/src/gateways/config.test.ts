import { describe, expect, it } from 'vitest'
import { gatewayConfigSchema } from '@starhive/contracts'
import {
  DEFAULT_GATEWAY_BIND_HOST,
  DEFAULT_GATEWAY_BOOTSTRAP_PORT,
  DEFAULT_GATEWAY_MTLS_PORT,
  buildGatewayConfig,
  buildGatewayListeners,
  resolveGatewaysConfig,
} from './config.js'

const STORE = '/tmp/starhive-control-home'

describe('gateways config single source', () => {
  it('resolves §4 defaults and the gateway-only known_hosts path', () => {
    const resolved = resolveGatewaysConfig({}, { storeHome: STORE, envHome: '/home/tester' })
    expect(resolved.bindHost).toBe(DEFAULT_GATEWAY_BIND_HOST)
    expect(resolved.bootstrapPort).toBe(DEFAULT_GATEWAY_BOOTSTRAP_PORT)
    expect(resolved.mtlsPort).toBe(DEFAULT_GATEWAY_MTLS_PORT)
    expect(resolved.gatewayKnownHostsPath).toBe(`${STORE}/gateways/known_hosts`)
    expect(resolved.gatewayHome).toBe('/home/tester')
    expect(resolved.enabled).toBe(true)
    expect(resolved.releaseDirectories).toEqual([])
  })

  it('round-trips an explicit knownHostsPath into the provisioner input', () => {
    const resolved = resolveGatewaysConfig(
      { knownHostsPath: '/srv/starhive/gateway-known-hosts', bindHost: '127.0.0.1' },
      { storeHome: STORE },
    )
    expect(resolved.gatewayKnownHostsPath).toBe('/srv/starhive/gateway-known-hosts')
    expect(resolved.bindHost).toBe('127.0.0.1')
  })

  it('builds the fixed bootstrap/mTLS listener table', () => {
    const resolved = resolveGatewaysConfig(
      {
        bindHost: '127.0.0.1',
        bootstrapPort: 18_843,
        mtlsPort: 18_844,
        controlBootstrapPort: 18_792,
        controlMtlsPort: 18_791,
      },
      { storeHome: STORE },
    )
    const listeners = buildGatewayListeners(resolved)
    expect(listeners).toEqual([
      {
        bind: '127.0.0.1',
        port: 18_843,
        routeId: 'route_main',
        service: 'bootstrap',
        target: { host: '127.0.0.1', port: 18_792 },
      },
      {
        bind: '127.0.0.1',
        port: 18_844,
        routeId: 'route_main',
        service: 'mtls',
        target: { host: '127.0.0.1', port: 18_791 },
      },
    ])
    expect(() => buildGatewayConfig('gw_local', listeners, resolved.limits)).not.toThrow()
  })

  it('rejects duplicate/privileged bind configuration before persistence', () => {
    expect(() =>
      resolveGatewaysConfig({ bootstrapPort: 9_000, mtlsPort: 9_000 }, { storeHome: STORE }),
    ).toThrow(/must differ/)
    expect(() =>
      resolveGatewaysConfig({ bootstrapPort: 80 }, { storeHome: STORE }),
    ).toThrow()
  })
})

describe('gateway config schema negatives on the control injection path', () => {
  const limits = {
    maxConnections: 16,
    perConnectionBufferBytes: 1_024,
    totalBufferBytes: 4_096,
  }

  it('rejects SOCKS/open-proxy fields, wildcard binds and client targets', () => {
    const base = {
      schemaVersion: 1 as const,
      gatewayId: 'gw_local',
      limits,
    }
    for (const listener of [
      { bind: '127.0.0.1', port: 8_843, routeId: 'route_main', service: 'bootstrap', target: { host: '127.0.0.1', port: 8_792 }, socks: true },
      { bind: '0.0.0.0', port: 8_843, routeId: 'route_main', service: 'bootstrap', target: { host: '127.0.0.1', port: 8_792 } },
      { bind: '127.0.0.1', port: 8_843, routeId: 'route_main', service: 'bootstrap', target: { host: '8.8.8.8', port: 8_792 } },
      { bind: '127.0.0.1', port: 8_843, routeId: 'route_main', service: 'bootstrap', target: { host: '127.0.0.1', port: 8_792 }, clientTarget: 'example.com:443' },
    ]) {
      expect(gatewayConfigSchema.safeParse({ ...base, listeners: [listener] }).success).toBe(false)
    }
  })

  it('rejects duplicate route/service pairs and duplicate bind ports', () => {
    const listener = {
      bind: '127.0.0.1',
      port: 8_843,
      routeId: 'route_main',
      service: 'bootstrap' as const,
      target: { host: '127.0.0.1', port: 8_792 },
    }
    expect(
      gatewayConfigSchema.safeParse({
        schemaVersion: 1,
        gatewayId: 'gw_local',
        limits,
        listeners: [listener, listener],
      }).success,
    ).toBe(false)
  })
})
