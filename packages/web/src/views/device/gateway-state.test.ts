import { describe, expect, it } from 'vitest'
import type { GatewayStatusView, GatewayView } from '../../api/types'
import { gatewayEntries, projectGateway } from './gateway-state'

const NOW = '2026-10-31T00:00:00.000Z'

function gateway(overrides: Partial<GatewayView> = {}): GatewayView {
  return {
    id: 'gw_local',
    deploymentMode: 'local-managed',
    state: 'ready',
    ownerControlInstanceId: 'ci_aaaaaaaaaaaaaaaa',
    routeId: 'route_local',
    listeners: [
      {
        bind: '10.156.217.13',
        port: 8843,
        routeId: 'route_local',
        service: 'bootstrap',
        target: { host: '127.0.0.1', port: 8792 },
      },
      {
        bind: '10.156.217.13',
        port: 8844,
        routeId: 'route_local',
        service: 'mtls',
        target: { host: '127.0.0.1', port: 8791 },
      },
    ],
    limits: { maxConnections: 100, perConnectionBufferBytes: 1024, totalBufferBytes: 4096 },
    lastCheckedAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function status(overrides: Partial<GatewayStatusView> = {}): GatewayStatusView {
  return {
    gateway: gateway(),
    state: 'ready',
    rebootPersistent: true,
    checks: [
      { name: 'listener:bootstrap', ok: true, detail: '' },
      { name: 'listener:mtls', ok: true, detail: '' },
      { name: 'backend:bootstrap', ok: true, detail: '' },
      { name: 'backend:mtls', ok: true, detail: '' },
    ],
    ...overrides,
  }
}

describe('gateway projection', () => {
  it('healthy requires process, entry listeners and backend route', () => {
    const projection = projectGateway({ status: status(), gateway: gateway(), observationError: false })
    expect(projection.health).toBe('healthy')
    expect(projection.entry).toContain('可达')
    expect(projection.route).toBe('健康')
    expect(projection.copy).toContain('不代表设备在线')
  })

  it('reports route-down when the entry works but backends fail', () => {
    const projection = projectGateway({
      status: status({
        checks: [
          { name: 'listener:bootstrap', ok: true, detail: '' },
          { name: 'backend:bootstrap', ok: false, detail: 'refused' },
        ],
      }),
      gateway: gateway(),
      observationError: false,
    })
    expect(projection.health).toBe('route-down')
    expect(projection.entry).toContain('可达')
    expect(projection.route).toBe('异常')
  })

  it('reports gateway-down for a failed process or unreachable entry', () => {
    const failed = projectGateway({
      status: status({ state: 'failed' }),
      gateway: gateway({ state: 'failed' }),
      observationError: false,
    })
    expect(failed.health).toBe('gateway-down')

    const entryDown = projectGateway({
      status: status({
        checks: [{ name: 'listener:bootstrap', ok: false, detail: '' }],
      }),
      gateway: gateway(),
      observationError: false,
    })
    expect(entryDown.health).toBe('gateway-down')
    expect(entryDown.entry).toBe('不可达')
  })

  it('keeps the last observation when the status call fails', () => {
    const projection = projectGateway({
      status: null,
      gateway: gateway(),
      observationError: true,
    })
    expect(projection.health).toBe('unknown')
    expect(projection.process).toBe('ready')
    expect(projection.observedAt).toBeDefined()
    expect(projection.copy).toContain('保留的是最后观察')
  })

  it('distinguishes "not configured" from a failed list observation', () => {
    const none = projectGateway({ status: null, gateway: null, observationError: false })
    expect(none.title).toBe('尚未配置 gateway')
    expect(none.entry).toBe('—')

    const failed = projectGateway({ status: null, gateway: null, observationError: true })
    expect(failed.title).toBe('无法读取 gateway 列表')
  })

  it('lists unique bootstrap/mtls entry addresses', () => {
    expect(gatewayEntries(gateway().listeners)).toEqual(['10.156.217.13:8843', '10.156.217.13:8844'])
  })
})
