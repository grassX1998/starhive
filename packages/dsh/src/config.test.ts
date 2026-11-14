import { describe, expect, it } from 'vitest'
import { Config, deriveModuleConfigs } from './index.js'
import { StarhiveHealth } from './health.js'

/** The production-shaped profile config (token value is irrelevant here). */
const profileConfig = {
  home: {},
  webUser: { id: 'web', token: 'test-token', requireToken: true },
  self: { deviceId: 'dev_starhive_desktop', name: '本机', capabilities: { os: 'linux' } },
  endpoints: { publicHost: '10.0.0.1', transportPort: 8791, bootstrapPort: 8792, gatewayBootstrapPort: 8843, gatewayMtlsPort: 8844 },
  transport: { host: '127.0.0.1', path: '/node', bootstrap: { enabled: true, host: '127.0.0.1', routeId: 'route_main' } },
  artifacts: { releaseDirectories: ['/releases/one'] },
  gateways: { enabled: true, defaultDeploymentMode: 'local-managed', releaseDirectories: [] },
  agents: {
    definitions: [
      { agentDefId: 'agt_starhive_local', name: 'Local', version: 'v1', runtime: 'dsh', modelGroup: 'group/main' },
    ],
  },
  scenarios: {},
  sessions: { tickIntervalMs: 30_000 },
  review: { tickIntervalMs: 0 },
  memory: { maintenanceAgentDefId: 'agt_starhive_local', maintenanceSchedule: { kind: 'interval', intervalMs: 1 } },
  vault: { lockPolicy: 'wait', readProbeIntervalMs: 5000 },
  tty: { allowDevices: [] },
  dsh: {},
  mainagent: {},
  api: { trustedOrigins: ['http://10.0.0.1:3081'] },
}

describe('deriveModuleConfigs', () => {
  const resolved = new Config(profileConfig as never)
  const derived = deriveModuleConfigs(resolved) as Record<string, any>

  it('fans the single web user out to policy, flow and api', () => {
    expect(derived.policy.tokens).toEqual([{ token: 'test-token', userId: 'web' }])
    expect(derived.flow.webUserId).toBe('web')
    expect(derived.api.webUserId).toBe('web')
    expect(derived.api.webUserToken).toBe('test-token')
  })

  it('derives public URLs and ports from endpoints', () => {
    expect(derived.transport.serverHost).toBe('10.0.0.1')
    expect(derived.transport.port).toBe(8791)
    expect(derived.transport.bootstrap.publicBootstrapUrl).toBe('https://10.0.0.1:8843/bootstrap/v1')
    expect(derived.transport.bootstrap.publicMtlsUrl).toBe('wss://10.0.0.1:8844/node')
    expect(derived.gateways).toMatchObject({
      bindHost: '10.0.0.1',
      bootstrapPort: 8843,
      mtlsPort: 8844,
      controlBootstrapPort: 8792,
      controlMtlsPort: 8791,
    })
  })

  it('defaults agent definitions and the memory device to self.deviceId', () => {
    expect(derived.agents.definitions[0].deviceId).toBe('dev_starhive_desktop')
    expect(derived.memory.maintenanceDeviceId).toBe('dev_starhive_desktop')
    expect(derived.devices).toMatchObject({ selfDeviceId: 'dev_starhive_desktop', selfName: '本机' })
  })

  it('keeps distributable defaults free of machine values', () => {
    const defaults = deriveModuleConfigs(new Config({} as never)) as Record<string, any>
    expect(defaults.gateways.bindHost).toBe('127.0.0.1')
    expect(defaults.transport.serverHost).toBeUndefined()
    expect(defaults.transport.bootstrap.publicBootstrapUrl).toBeUndefined()
    expect(defaults.review.tickIntervalMs).toBe(0)
    expect(defaults.policy.tokens).toEqual([])
    expect(defaults.memory).toEqual({})
    expect(defaults.devices.selfDeviceId).toBeUndefined()
    expect(defaults.devices.selfName).toBeUndefined()
  })

  it('omits requiredToken-less api token and keeps enroll origins', () => {
    const noToken = deriveModuleConfigs(new Config({ ...profileConfig, webUser: { id: 'web', requireToken: false } } as never)) as Record<string, any>
    expect(noToken.api.webUserToken).toBeUndefined()
    expect(noToken.api.enrollment).toEqual({ trustedOrigins: ['http://10.0.0.1:3081'] })
  })
})

describe('StarhiveHealth', () => {
  const fiber = (state: number, error?: Error) => {
    const f = {
      state,
      await: async () => {
        if (error !== undefined) throw error
        return f
      },
    }
    return f
  }

  it('reports every tracked module and an overall flag', () => {
    const logs: string[] = []
    const health = new StarhiveHealth({ info: (m) => logs.push(m), error: (m) => logs.push(m) })
    health.track('store', fiber(2))
    health.track('api', fiber(0))
    expect(health.snapshot()).toEqual({
      ok: false,
      modules: [
        { module: 'store', state: 'active' },
        { module: 'api', state: 'pending' },
      ],
    })
    expect(health.summary()).toContain('api=pending')
  })

  it('records a failed sub-module error and clears it on recovery', async () => {
    const logs: string[] = []
    const health = new StarhiveHealth({ info: (m) => logs.push(m), error: (m) => logs.push(m) })
    const transport = fiber(3, new Error('EADDRINUSE'))
    health.track('transport', transport)
    health.onStatus(transport)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(health.snapshot().modules[0]).toEqual({
      module: 'transport',
      state: 'failed',
      error: 'EADDRINUSE',
    })
    expect(logs.some((line) => line.includes('transport FAILED: EADDRINUSE'))).toBe(true)
    ;(transport as { state: number }).state = 2
    health.onStatus(transport)
    expect(health.snapshot().modules[0]).toEqual({ module: 'transport', state: 'active' })
  })
})
