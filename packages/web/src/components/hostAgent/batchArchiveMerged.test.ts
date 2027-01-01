import type { HostAgentTaskDigest } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { ConnectionError, type TaskArchiveResult } from '../../conn/types'
import { keyForProject } from '../../state/workspaceState'
import {
  batchArchiveMerged,
  type BatchArchiveProgress,
} from './batchArchiveMerged'

function makeTask(
  chatId: string,
  overrides: Partial<HostAgentTaskDigest> = {},
): HostAgentTaskDigest {
  return {
    chatId,
    title: `任务 ${chatId}`,
    engine: 'agy',
    projectPath: '/workspace/starhive',
    turnState: 'idle',
    prNumber: 100,
    prState: 'merged',
    updatedAt: '2026-12-15T02:00:00.000Z',
    ...overrides,
  }
}

const ARCHIVED_OK: TaskArchiveResult = {
  archived: true,
  reason: 'merged',
  cleanup: {
    worktreeRemoved: true,
    branchDeleted: true,
    terminalsKilled: 0,
    sharedByOthers: false,
  },
}

describe('batchArchiveMerged', () => {
  it('全部成功时严格串行以 force=false 归档，回调进度并生成摘要 Toast', async () => {
    const order: string[] = []
    let activeCalls = 0
    let maxConcurrent = 0
    const archiveTask = vi.fn(async (_deviceId: string, chatId: string, force?: boolean) => {
      activeCalls += 1
      maxConcurrent = Math.max(maxConcurrent, activeCalls)
      order.push(`start:${chatId}:${String(force)}`)
      await new Promise(resolve => setTimeout(resolve, 10))
      order.push(`end:${chatId}`)
      activeCalls -= 1
      return ARCHIVED_OK
    })
    const progresses: BatchArchiveProgress[] = []

    const tasks = [
      makeTask('chat-1'),
      makeTask('chat-2', { deviceId: 'dev-remote', projectPath: '/workspace/other' }),
      makeTask('chat-3'),
    ]

    const result = await batchArchiveMerged({
      connection: { archiveTask },
      defaultDeviceId: 'dev-1',
      tasks,
      onProgress: p => progresses.push(p),
    })

    expect(maxConcurrent).toBe(1)
    expect(order).toEqual([
      'start:chat-1:false',
      'end:chat-1',
      'start:chat-2:false',
      'end:chat-2',
      'start:chat-3:false',
      'end:chat-3',
    ])
    expect(archiveTask).toHaveBeenNthCalledWith(1, 'dev-1', 'chat-1', false)
    expect(archiveTask).toHaveBeenNthCalledWith(2, 'dev-remote', 'chat-2', false)
    expect(archiveTask).toHaveBeenNthCalledWith(3, 'dev-1', 'chat-3', false)
    expect(progresses).toEqual([
      { completed: 1, total: 3, currentChatId: 'chat-1' },
      { completed: 2, total: 3, currentChatId: 'chat-2' },
      { completed: 3, total: 3, currentChatId: 'chat-3' },
    ])
    expect(result.archived).toEqual([
      { nodeId: 'dev-1', projectKey: keyForProject({ deviceId: 'dev-1', path: '/workspace/starhive' }), chatId: 'chat-1' },
      { nodeId: 'dev-remote', projectKey: keyForProject({ deviceId: 'dev-remote', path: '/workspace/other' }), chatId: 'chat-2' },
      { nodeId: 'dev-1', projectKey: keyForProject({ deviceId: 'dev-1', path: '/workspace/starhive' }), chatId: 'chat-3' },
    ])
    expect(result.blocked).toEqual([])
    expect(result.errors).toEqual([])
    expect(result.toastMessage).toBe('已归档 3 个已合并任务')
  })

  it('部分 blocked（not_merged）时绝不强制归档并继续处理后续任务', async () => {
    const archiveTask = vi.fn(async (_deviceId: string, chatId: string, _force?: boolean): Promise<TaskArchiveResult> => {
      if (chatId === 'chat-dirty') {
        return {
          archived: false,
          blocked: {
            reason: 'not_merged',
            branch: 'task/dirty',
            baseBranch: 'master',
            dirtyFiles: 2,
            unpushedCommits: 1,
          },
        }
      }
      return ARCHIVED_OK
    })
    const progresses: BatchArchiveProgress[] = []

    const result = await batchArchiveMerged({
      connection: { archiveTask },
      defaultDeviceId: 'dev-1',
      tasks: [makeTask('chat-ok-1'), makeTask('chat-dirty'), makeTask('chat-ok-2')],
      onProgress: p => progresses.push(p),
    })

    expect(archiveTask).toHaveBeenCalledTimes(3)
    expect(archiveTask.mock.calls.every(call => call[2] === false)).toBe(true)
    expect(result.archived.map(item => item.chatId)).toEqual(['chat-ok-1', 'chat-ok-2'])
    expect(result.blocked).toHaveLength(1)
    expect(result.blocked[0]?.task.chatId).toBe('chat-dirty')
    expect(result.blocked[0]?.reason).toBe('blocked')
    expect(result.blocked[0]?.blocked?.reason).toBe('not_merged')
    expect(result.errors).toEqual([])
    expect(progresses.map(p => p.completed)).toEqual([1, 2, 3])
    expect(result.toastMessage).toBe(
      '已归档 2/3 个任务，1 个被门禁拦截保留（保留项可单独点击归档查看原因）',
    )
  })

  it('部分 CONFLICT（子任务阻断）时绝不强制归档并继续处理后续任务', async () => {
    const archiveTask = vi.fn(async (_deviceId: string, chatId: string, _force?: boolean): Promise<TaskArchiveResult> => {
      if (chatId === 'chat-subtask-block') {
        throw new ConnectionError('CONFLICT', '存在未归档的关联子任务')
      }
      return ARCHIVED_OK
    })

    const result = await batchArchiveMerged({
      connection: { archiveTask },
      defaultDeviceId: 'dev-1',
      tasks: [makeTask('chat-subtask-block'), makeTask('chat-ok')],
    })

    expect(archiveTask).toHaveBeenCalledTimes(2)
    expect(archiveTask.mock.calls.every(call => call[2] === false)).toBe(true)
    expect(result.archived.map(item => item.chatId)).toEqual(['chat-ok'])
    expect(result.blocked).toHaveLength(1)
    expect(result.blocked[0]).toMatchObject({
      reason: 'conflict',
      message: '存在未归档的关联子任务',
    })
    expect(result.errors).toEqual([])
    expect(result.toastMessage).toBe(
      '已归档 1/2 个任务，1 个因子任务阻断保留（保留项可单独点击归档查看原因）',
    )
  })

  it('部分请求异常与超时时继续处理后续任务并汇总失败数', async () => {
    const archiveTask = vi.fn(async (_deviceId: string, chatId: string): Promise<TaskArchiveResult> => {
      if (chatId === 'chat-timeout') {
        return new Promise<TaskArchiveResult>(() => {
          // 永不 resolve，验证 timeoutMs 超时保护
        })
      }
      if (chatId === 'chat-err') {
        throw new ConnectionError('BROKER_DISCONNECTED', '设备离线')
      }
      return ARCHIVED_OK
    })

    const result = await batchArchiveMerged({
      connection: { archiveTask },
      defaultDeviceId: 'dev-1',
      tasks: [makeTask('chat-timeout'), makeTask('chat-err'), makeTask('chat-ok')],
      timeoutMs: 25,
    })

    expect(result.archived.map(item => item.chatId)).toEqual(['chat-ok'])
    expect(result.blocked).toEqual([])
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]).toMatchObject({
      code: 'TIMEOUT',
      message: '归档请求超时',
    })
    expect(result.errors[1]).toMatchObject({
      code: 'BROKER_DISCONNECTED',
      message: '设备离线',
    })
    expect(result.toastMessage).toBe('已归档 1/3 个任务，2 个归档失败')
  })

  it('混合阻断、子任务冲突与异常时生成完整分类摘要，空列表返回空摘要', async () => {
    const emptyRes = await batchArchiveMerged({
      connection: { archiveTask: vi.fn() },
      defaultDeviceId: 'dev-1',
      tasks: [],
    })
    expect(emptyRes.total).toBe(0)
    expect(emptyRes.toastMessage).toBe('')

    const archiveTask = vi.fn(async (_deviceId: string, chatId: string): Promise<TaskArchiveResult> => {
      if (chatId === 't-blocked') {
        return {
          archived: false,
          blocked: {
            reason: 'not_merged',
            branch: 'task/b',
            baseBranch: 'master',
            dirtyFiles: 1,
            unpushedCommits: 0,
          },
        }
      }
      if (chatId === 't-conflict') throw new ConnectionError('CONFLICT', '子任务阻断')
      if (chatId === 't-error') throw new Error('network down')
      return ARCHIVED_OK
    })

    const result = await batchArchiveMerged({
      connection: { archiveTask },
      defaultDeviceId: 'dev-1',
      tasks: [makeTask('t-blocked'), makeTask('t-conflict'), makeTask('t-error')],
    })

    expect(result.archived).toEqual([])
    expect(result.blocked).toHaveLength(2)
    expect(result.errors).toHaveLength(1)
    expect(result.toastMessage).toBe(
      '未归档任何任务，1 个被门禁拦截保留，1 个因子任务阻断保留，1 个归档失败（保留项可单独点击归档查看原因）',
    )
  })

  it('Mission 归档返回 archivedOwnerPlanChatId 时一并写入 archived 清理列表且 Toast 按主任务计数', async () => {
    const archiveTask = vi.fn(async (): Promise<TaskArchiveResult> => ({
      ...ARCHIVED_OK,
      archivedOwnerPlanChatId: 'plan-owner-1',
    }))
    const missionTask = makeTask('miss-done-1', {
      taskKind: 'orchestrator',
      missionProgress: {
        phase: 'completed',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 2,
        totalStages: 2,
      },
    })
    const result = await batchArchiveMerged({
      connection: { archiveTask },
      defaultDeviceId: 'dev-1',
      tasks: [missionTask],
    })
    expect(archiveTask).toHaveBeenCalledTimes(1)
    expect(result.archived.map(e => e.chatId)).toEqual(['miss-done-1', 'plan-owner-1'])
    expect(result.toastMessage).toBe('已归档 1 个已合并任务')
  })
})
