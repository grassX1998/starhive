import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GatewayConfig } from '@starhive/contracts'
import {
  MAX_GATEWAY_CONFIG_BYTES,
  loadGatewayConfig,
  validateGatewayConfig,
  writeGatewayConfigAtomic,
} from './config.js'
import { GatewayConfigError } from './errors.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function validConfig(): GatewayConfig {
  return {
    schemaVersion: 1,
    gatewayId: 'gw_local',
    listeners: [
      {
        bind: '127.0.0.1',
        port: 8843,
        routeId: 'route_main',
        service: 'bootstrap',
        target: { host: '127.0.0.1', port: 8792 },
      },
      {
        bind: '::1',
        port: 8844,
        routeId: 'route_main',
        service: 'mtls',
        target: { host: '::1', port: 8791 },
      },
    ],
    limits: {
      maxConnections: 256,
      perConnectionBufferBytes: 262_144,
      totalBufferBytes: 67_108_864,
    },
  }
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'starhive-gateway-config-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function expectConfigError(fn: () => unknown, code: string): void {
  try {
    fn()
    throw new Error('expected GatewayConfigError')
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayConfigError)
    expect((error as GatewayConfigError).code).toBe(code)
  }
}

describe('gateway config validation', () => {
  it('accepts the approved §4 shape with IPv4 and IPv6 bind literals', () => {
    const parsed = validateGatewayConfig(validConfig())
    expect(parsed.listeners).toHaveLength(2)
    expect(parsed.limits.maxConnections).toBe(256)
  })

  it('rejects unknown top-level fields (no default route, no SOCKS mode)', () => {
    expectConfigError(
      () => validateGatewayConfig({ ...validConfig(), defaultRoute: {} }),
      'CONFIG_INVALID',
    )
    expectConfigError(
      () => validateGatewayConfig({ ...validConfig(), proxy: { type: 'socks', host: '127.0.0.1' } }),
      'CONFIG_INVALID',
    )
  })

  it('rejects listener-level SOCKS/CONNECT or client-supplied target shapes', () => {
    const base = validConfig()
    const listener = base.listeners[0]!
    expectConfigError(
      () => validateGatewayConfig({ ...base, listeners: [{ ...listener, type: 'socks' }] }),
      'CONFIG_INVALID',
    )
    expectConfigError(
      () => validateGatewayConfig({ ...base, listeners: [{ ...listener, targetFromClient: true }] }),
      'CONFIG_INVALID',
    )
    expectConfigError(
      () =>
        validateGatewayConfig({
          ...base,
          listeners: [{ ...listener, allowDynamicTarget: true }],
        }),
      'CONFIG_INVALID',
    )
  })

  it('rejects non-loopback backends, unspecified binds, privileged ports and empty listener sets', () => {
    const base = validConfig()
    const listener = base.listeners[0]!
    expectConfigError(
      () =>
        validateGatewayConfig({
          ...base,
          listeners: [{ ...listener, target: { host: '10.0.0.5', port: 8792 } }],
        }),
      'CONFIG_INVALID',
    )
    expectConfigError(
      () => validateGatewayConfig({ ...base, listeners: [{ ...listener, bind: '0.0.0.0' }] }),
      'CONFIG_INVALID',
    )
    expectConfigError(
      () => validateGatewayConfig({ ...base, listeners: [{ ...listener, bind: '::' }] }),
      'CONFIG_INVALID',
    )
    expectConfigError(
      () => validateGatewayConfig({ ...base, listeners: [{ ...listener, port: 80 }] }),
      'CONFIG_INVALID',
    )
    expectConfigError(() => validateGatewayConfig({ ...base, listeners: [] }), 'CONFIG_INVALID')
  })

  it('rejects duplicate bind/port and duplicate route/service listeners', () => {
    const base = validConfig()
    const listener = base.listeners[0]!
    expectConfigError(
      () =>
        validateGatewayConfig({
          ...base,
          listeners: [listener, { ...listener, routeId: 'route_other' }],
        }),
      'CONFIG_INVALID',
    )
    expectConfigError(
      () =>
        validateGatewayConfig({
          ...base,
          listeners: [
            listener,
            { ...listener, bind: '::1', port: 9000, routeId: listener.routeId, service: listener.service },
          ],
        }),
      'CONFIG_INVALID',
    )
  })

  it('rejects totalBufferBytes below perConnectionBufferBytes', () => {
    const base = validConfig()
    expectConfigError(
      () =>
        validateGatewayConfig({
          ...base,
          limits: { maxConnections: 8, perConnectionBufferBytes: 4096, totalBufferBytes: 2048 },
        }),
      'CONFIG_INVALID',
    )
  })
})

describe('gateway config file IO', () => {
  it('loads and validates a file', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'config.json')
    await writeFile(file, JSON.stringify(validConfig()), 'utf8')
    const loaded = await loadGatewayConfig(file)
    expect(loaded.gatewayId).toBe('gw_local')
    expect(loaded.listeners.map((listener) => listener.service)).toEqual(['bootstrap', 'mtls'])
  })

  it('rejects invalid JSON and unknown fields without falling back', async () => {
    const dir = await tempDir()
    const broken = path.join(dir, 'broken.json')
    await writeFile(broken, '{"schemaVersion":1,', 'utf8')
    await expect(loadGatewayConfig(broken)).rejects.toMatchObject({ code: 'CONFIG_PARSE_FAILED' })

    const unknown = path.join(dir, 'unknown.json')
    await writeFile(unknown, JSON.stringify({ ...validConfig(), extra: true }), 'utf8')
    await expect(loadGatewayConfig(unknown)).rejects.toMatchObject({ code: 'CONFIG_INVALID' })
  })

  it('reports a missing file as unreadable', async () => {
    const dir = await tempDir()
    await expect(loadGatewayConfig(path.join(dir, 'nope.json'))).rejects.toMatchObject({
      code: 'CONFIG_UNREADABLE',
    })
  })

  it('rejects oversized config files', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'large.json')
    await writeFile(file, `{"x":"${'a'.repeat(MAX_GATEWAY_CONFIG_BYTES)}"}`)
    await expect(loadGatewayConfig(file)).rejects.toMatchObject({ code: 'CONFIG_TOO_LARGE' })
  })

  it('writes atomically with mode 0600 and round-trips', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'nested', 'config.json')
    await writeGatewayConfigAtomic(file, validConfig())
    const info = await stat(file)
    expect(info.mode & 0o777).toBe(0o600)
    const raw = JSON.parse(await readFile(file, 'utf8')) as GatewayConfig
    expect(raw).toEqual(validConfig())
    await expect(writeGatewayConfigAtomic(file, { ...validConfig(), extra: true } as never)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    })
  })
})
