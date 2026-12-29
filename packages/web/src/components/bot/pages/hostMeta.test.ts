import type { DeviceSummary, Project, TaskTriggerRecord } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { buildBotUiHostMeta, projectHostMetaDevice } from './hostMeta'

function makeDevice(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    deviceId: 'dev-1',
    hostname: 'gpu-node',
    os: 'linux',
    arch: 'x64',
    version: '0.183.0',
    status: 'online',
    lastSeenAt: '2026-12-28T00:00:00.000Z',
    ...overrides,
  }
}

describe('projectHostMetaDevice / buildBotUiHostMeta', () => {
  it('maps full device summary fields and renames tailnet.name to tailnet.dnsName', () => {
    const dev = makeDevice({
      tailnet: { ip: '100.64.0.9', name: 'gpu-node.ts.net' },
      linkMode: 'direct',
      engines: {
        codex: { status: 'ready', activeVersion: '0.1.0' },
        opencode: { status: 'missing' },
      },
      metrics: {
        cpuLoad: { load1: 0.7, load5: 0.5, load15: 0.4 },
        cpuPercent: 31.4,
        cpuCores: 8,
        sampledAt: '2026-12-28T00:00:00.000Z',
        mem: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3 },
        disk: { totalBytes: 500 * 1024 ** 3, usedBytes: 200 * 1024 ** 3 },
        disks: [{ mount: '/', totalBytes: 500 * 1024 ** 3, usedBytes: 200 * 1024 ** 3 }],
        uptimeSec: 3600,
      },
    })

    const projected = projectHostMetaDevice(dev)
    expect(projected).toEqual({
      deviceId: 'dev-1',
      hostname: 'gpu-node',
      status: 'online',
      os: 'linux',
      arch: 'x64',
      version: '0.183.0',
      lastSeenAt: '2026-12-28T00:00:00.000Z',
      tailnet: { ip: '100.64.0.9', dnsName: 'gpu-node.ts.net', online: true },
      engines: {
        codex: { status: 'ready', activeVersion: '0.1.0' },
        opencode: { status: 'missing' },
      },
      linkMode: 'direct',
      metrics: dev.metrics,
    })
    expect('online' in projected).toBe(false)
    expect('role' in projected).toBe(false)
  })

  it('omits optional fields when absent and sets tailnet.online=false for offline devices', () => {
    const minimal = projectHostMetaDevice(makeDevice({ status: 'offline', lastSeenAt: null }))
    expect(minimal).toEqual({
      deviceId: 'dev-1',
      hostname: 'gpu-node',
      status: 'offline',
      os: 'linux',
      arch: 'x64',
      version: '0.183.0',
      lastSeenAt: null,
    })
    expect('tailnet' in minimal).toBe(false)
    expect('metrics' in minimal).toBe(false)

    const offlineWithTailnet = projectHostMetaDevice(
      makeDevice({ status: 'offline', tailnet: { ip: '100.64.0.2', name: 'off.ts.net' } }),
    )
    expect(offlineWithTailnet.tailnet).toEqual({
      ip: '100.64.0.2',
      dnsName: 'off.ts.net',
      online: false,
    })
  })

  it('builds consistent hostMeta with defaults and explicit triggers/memorySummary', () => {
    const projects: Project[] = [
      { deviceId: 'dev-1', path: '/srv/app', addedAt: '2026-12-28T00:00:00.000Z' },
    ]
    const trigger = { id: 'trg-1' } as unknown as TaskTriggerRecord
    const meta = buildBotUiHostMeta({
      tasks: [],
      decisions: [],
      confirmations: [],
      flows: [],
      triggers: [trigger],
      devices: [makeDevice()],
      scopedProjects: projects,
      memorySummary: 'ops notes',
    })
    expect(meta.triggers).toEqual([trigger])
    expect(meta.memorySummary).toBe('ops notes')
    expect(meta.scopedProjects).toEqual([{ deviceId: 'dev-1', path: '/srv/app' }])
    expect(meta.devices).toHaveLength(1)
    expect(meta.devices[0]?.deviceId).toBe('dev-1')

    const defaults = buildBotUiHostMeta({
      tasks: [],
      decisions: [],
      confirmations: [],
      flows: [],
      scopedProjects: [],
    })
    expect(defaults.triggers).toEqual([])
    expect(defaults.devices).toEqual([])
    expect(defaults.memorySummary).toBe('')
  })
})
