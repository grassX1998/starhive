import type { DeviceSummary, HostAgentTaskDigest, Project, TaskTriggerRecord } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { buildBotUiHostMeta, foldBotUiHostTasks, projectHostMetaDevice } from './hostMeta'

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
        dsh: { status: 'missing' },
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
        dsh: { status: 'missing' },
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
    expect(defaults.topLevelTasks).toEqual([])
    expect(defaults.rawTasks).toEqual([])
    expect(defaults.taskCounts).toEqual({ attention: 0, running: 0, merged: 0, total: 0 })
  })

  it('folds Plan↔Mission pairs and stage children into single-card tasks/topLevelTasks while preserving rawTasks and aligned taskCounts', () => {
    const planTask: HostAgentTaskDigest = {
      chatId: 'plan-ui-1',
      title: '自举看板优化方案',
      engine: 'agy',
      projectPath: '/srv/app',
      turnState: 'idle',
      taskIntent: 'plan',
      managedMissionId: 'miss-ui-1',
      updatedAt: '2026-12-28T01:00:00.000Z',
    }
    const missionTask: HostAgentTaskDigest = {
      chatId: 'miss-ui-1',
      title: '自举看板 Mission',
      engine: 'agy',
      projectPath: '/srv/app',
      turnState: 'idle',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-ui-1',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 2,
        runningStages: 1,
      },
      updatedAt: '2026-12-28T01:05:00.000Z',
    }
    const stageChild: HostAgentTaskDigest = {
      chatId: 'stage-ui-1',
      title: 'Stage 2',
      engine: 'agy',
      projectPath: '/srv/app',
      turnState: 'running',
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'mission:miss-ui-1',
        parentTaskId: 'miss-ui-1',
        parentTaskTitle: '自举看板 Mission',
        milestoneId: 's2',
        boundAt: '2026-12-28T01:03:00.000Z',
      },
      updatedAt: '2026-12-28T01:06:00.000Z',
    }

    const folded = foldBotUiHostTasks([planTask, missionTask, stageChild])
    expect(folded).toHaveLength(1)
    expect(folded[0]).toMatchObject({
      chatId: 'plan-ui-1',
      compositeKind: 'composite',
      defaultFace: 'mission',
      managedMissionId: 'miss-ui-1',
      isRunning: true,
      isBlocked: false,
      runningChildrenCount: 1,
    })
    expect(folded[0]?.boundMission?.chatId).toBe('miss-ui-1')
    expect(folded[0]?.stageChildren.map(c => c.chatId)).toEqual(['stage-ui-1'])

    const meta = buildBotUiHostMeta({
      tasks: [planTask, missionTask, stageChild],
      decisions: [],
      confirmations: [],
      flows: [],
      scopedProjects: [],
    })
    expect(meta.tasks).toHaveLength(1)
    expect(meta.topLevelTasks).toEqual(meta.tasks)
    expect(meta.rawTasks).toHaveLength(3)
    expect(meta.taskCounts).toEqual({ attention: 0, running: 1, merged: 0, total: 1 })
  })
})
