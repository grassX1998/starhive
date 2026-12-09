import { beforeEach, describe, expect, it } from 'vitest'

import type { HostAgentSummary } from '@starhive/protocol'

import { makeDevice } from '../../test/fixtures'
import { projectKey } from '../../state/projects'
import type { DeviceGroups } from '../../state/workspaceState'
import {
  hostSeenStorageKey,
  readHostSeenSeq,
  selectSidebarHostQueue,
  writeHostSeenSeq,
} from './hostAgentQueue'

function makeSummary(overrides: Partial<HostAgentSummary> & { hostId: string }): HostAgentSummary {
  return {
    scope: { kind: 'device' },
    title: 'Host Agent',
    turnState: 'idle',
    modelSelection: {},
    lastSeq: 1,
    pendingDecisionsCount: 0,
    pendingProposalsCount: 0,
    activeTasksCount: 0,
    enabledCronsCount: 0,
    compression: {
      estimatedTokens: 0,
      softBudgetTokens: 80000,
      hardBudgetTokens: 120000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    },
    updatedAt: '2026-12-03T10:00:00.000Z',
    ...overrides,
  }
}

describe('selectSidebarHostQueue', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('按紧急度准确划入 action / respond / active / idle 四组并构建索引', () => {
    const dev = makeDevice({
      deviceId: 'd-1',
      hostname: 'node-1',
    })
    const pAction = '/work/app-action'
    const pRespond = '/work/app-respond'
    const pActive = '/work/app-active'
    const pIdle = '/work/app-idle'
    const kAction = projectKey('d-1', pAction)
    const kRespond = projectKey('d-1', pRespond)
    const kActive = projectKey('d-1', pActive)
    const kIdle = projectKey('d-1', pIdle)

    // 先写入历史已读游标：pRespond 有新消息（lastSeq 10 > seen 4），pIdle 已读（lastSeq 2 === seen 2）
    writeHostSeenSeq(hostSeenStorageKey('d-1', 'project:respond'), 4)
    writeHostSeenSeq(hostSeenStorageKey('d-1', 'project:idle'), 2)

    const groups: DeviceGroups[] = [
      {
        device: dev,
        loose: [],
        suggestions: [],
        groups: [pAction, pRespond, pActive, pIdle].map(p => ({
          key: projectKey('d-1', p),
          path: p,
          project: { deviceId: 'd-1', path: p, addedAt: '2026-12-01T00:00:00.000Z' },
          sessions: [],
        })),
      },
    ]

    const result = selectSidebarHostQueue({
      groups,
      active: null,
      hostAgentsByDevice: {
        'd-1': [
          makeSummary({
            hostId: 'project:action',
            scope: { kind: 'project', projectPath: pAction },
            pendingDecisionsCount: 1,
            lastSeq: 6,
          }),
          makeSummary({
            hostId: 'project:respond',
            scope: { kind: 'project', projectPath: pRespond },
            lastSeq: 10,
            previewText: '巡检完成，发现 2 处优化点',
          }),
          makeSummary({
            hostId: 'project:active',
            scope: { kind: 'project', projectPath: pActive },
            turnState: 'running',
            lastSeq: 3,
          }),
          makeSummary({
            hostId: 'project:idle',
            scope: { kind: 'project', projectPath: pIdle },
            lastSeq: 2,
          }),
          makeSummary({
            hostId: 'device',
            scope: { kind: 'device' },
            turnState: 'error',
            previewText: '模型鉴权失败',
            lastSeq: 8,
          }),
        ],
      },
    })

    expect(result.byProjectKey[kAction]?.bucket).toBe('action')
    expect(result.byProjectKey[kRespond]?.bucket).toBe('respond')
    expect(result.byProjectKey[kRespond]?.unread).toBe(true)
    expect(result.byProjectKey[kActive]?.bucket).toBe('active')
    expect(result.byProjectKey[kIdle]?.bucket).toBe('idle')
    expect(result.byDeviceId['d-1']?.bucket).toBe('respond')
    expect(result.byDeviceId['d-1']?.hasError).toBe(true)

    expect(result.actionCount).toBe(1)
    expect(result.respondCount).toBe(2)
    expect(result.attentionCount).toBe(3)
    expect(result.runningCount).toBe(1)
    expect(result.idleItems.map(i => i.projectKey)).toEqual([kIdle])
  })

  it('writeHostSeenSeq 单调递增并在达到 lastSeq 后清除未读状态', () => {
    const key = hostSeenStorageKey('d-1', 'project:demo')
    writeHostSeenSeq(key, 5)
    expect(readHostSeenSeq(key)).toBe(5)
    // 较小值不会回退游标
    writeHostSeenSeq(key, 3)
    expect(readHostSeenSeq(key)).toBe(5)
    writeHostSeenSeq(key, 9)
    expect(readHostSeenSeq(key)).toBe(9)
  })

  it('单机 Host Agent 存在 unconfirmedTasksCount 时自动归入 action 需处理分组', () => {
    const dev = makeDevice({ deviceId: 'd-2', hostname: 'box-2' })
    const result = selectSidebarHostQueue({
      groups: [{ device: dev, loose: [], suggestions: [], groups: [] }],
      active: null,
      hostAgentsByDevice: {
        'd-2': [
          makeSummary({
            hostId: 'device:self',
            scope: { kind: 'device' },
            singleHostMode: true,
            unconfirmedTasksCount: 2,
            lastSeq: 5,
          }),
        ],
      },
    })
    expect(result.byDeviceId['d-2']?.bucket).toBe('action')
    expect(result.byDeviceId['d-2']?.needsConfirmation).toBe(true)
    expect(result.actionCount).toBe(1)
  })

  it('无 Host 摘要的离线或老版本设备自动生成设备兜底项并保留托管项目数，且在线排在离线之前', () => {
    const online = makeDevice({ deviceId: 'd-on', hostname: 'box-on', status: 'online' })
    const offline = makeDevice({ deviceId: 'd-off', hostname: 'box-off', status: 'offline' })
    const result = selectSidebarHostQueue({
      groups: [
        {
          device: offline,
          loose: [],
          suggestions: [],
          groups: [
            {
              key: projectKey('d-off', '/srv/a'),
              path: '/srv/a',
              project: { deviceId: 'd-off', path: '/srv/a', addedAt: '2026-12-01T00:00:00.000Z' },
              sessions: [],
            },
          ],
        },
        {
          device: online,
          loose: [],
          suggestions: [],
          groups: [],
        },
      ],
      active: null,
    })

    expect(result.totalCount).toBe(2)
    expect(result.idleItems.map(item => item.deviceId)).toEqual(['d-on', 'd-off'])
    expect(result.byDeviceId['d-off']?.hasSummary).toBe(false)
    expect(result.byDeviceId['d-off']?.projectCount).toBe(1)
    expect(result.byDeviceId['d-off']?.offline).toBe(true)
  })
})
