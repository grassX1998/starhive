import type { Project } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { projectKey } from '../../state/projects'
import type { DeviceGroups } from '../../state/workspaceState'
import { makeDevice } from '../../test/fixtures'
import { formatDeviceOsLabel, formatDeviceVersion, selectSidebarDevicesList } from './devicesList'

function makeProject(deviceId: string, path: string): Project {
  return { deviceId, path, addedAt: '2026-12-01T00:00:00Z' }
}

describe('selectSidebarDevicesList', () => {
  it('按在线状态优先 + 主机名字母序稳定排列，并统计各托管项目活跃任务数', () => {
    const devB = makeDevice({ deviceId: 'd-b', hostname: 'beta', os: 'linux', status: 'online' })
    const devA = makeDevice({ deviceId: 'd-a', hostname: 'alpha', os: 'darwin', status: 'online' })
    const devOff = makeDevice({ deviceId: 'd-off', hostname: 'aaa-off', os: 'win32', status: 'offline' })
    const p1 = makeProject('d-a', '/work/web')
    const p2 = makeProject('d-a', '/work/api')
    const k1 = projectKey('d-a', p1.path)
    const k2 = projectKey('d-a', p2.path)

    const groups: DeviceGroups[] = [
      { device: devOff, groups: [], loose: [], suggestions: [] },
      { device: devB, groups: [], loose: [], suggestions: [] },
      {
        device: devA,
        groups: [
          { key: k1, path: p1.path, project: p1, sessions: [] },
          { key: k2, path: p2.path, project: p2, sessions: [] },
        ],
        loose: [],
        suggestions: [],
      },
    ]

    const list = selectSidebarDevicesList({
      groups,
      projectChats: {
        [k1]: [
          {
            chatId: 'c1',
            engine: 'agy',
            cwd: p1.path,
            mode: 'default',
            kind: 'task',
            taskIntent: 'plan',
            managedMissionId: 'm1',
            turnState: 'idle',
            pendingApprovals: 0,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            lastSeq: 1,
          },
          {
            chatId: 'm1',
            engine: 'agy',
            cwd: p1.path,
            mode: 'default',
            kind: 'task',
            taskKind: 'orchestrator',
            ownerPlanChatId: 'c1',
            turnState: 'idle',
            pendingApprovals: 0,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            lastSeq: 1,
          },
          {
            chatId: 's1',
            engine: 'agy',
            cwd: p1.path,
            mode: 'default',
            kind: 'task',
            orchestrator: {
              deviceId: 'd-a',
              hostId: 'mission:m1',
              parentTaskId: 'm1',
              boundAt: '2026-12-01T00:00:00Z',
            },
            turnState: 'idle',
            pendingApprovals: 0,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            lastSeq: 1,
          },
          {
            chatId: 'c2',
            engine: 'agy',
            cwd: p1.path,
            mode: 'default',
            turnState: 'idle',
            pendingApprovals: 0,
            archived: true,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            lastSeq: 1,
          },
        ],
      },
    })

    expect(list.map(d => d.deviceId)).toEqual(['d-a', 'd-b', 'd-off'])
    expect(list[0]?.osLabel).toBe('macOS')
    expect(list[2]?.osLabel).toBe('Windows')
    expect(list[0]?.projects.map(p => [p.name, p.activeTasksCount])).toEqual([
      ['api', 0],
      ['web', 1],
    ])
  })

  it('格式化系统标签与版本号', () => {
    expect(formatDeviceOsLabel('darwin')).toBe('macOS')
    expect(formatDeviceOsLabel('win32')).toBe('Windows')
    expect(formatDeviceOsLabel('android')).toBe('Android')
    expect(formatDeviceOsLabel('linux')).toBe('Linux')
    expect(formatDeviceVersion('0.150.0')).toBe('v0.150.0')
    expect(formatDeviceVersion('v0.150.0')).toBe('v0.150.0')
  })
})
