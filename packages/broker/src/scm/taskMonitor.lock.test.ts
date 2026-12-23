import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TaskRemoteStatus } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ResolvedTaskRemoteContext, ScmManager } from './manager.js'
import { readTaskRemoteStatus } from './remoteStatusStore.js'
import { createTaskMonitor } from './taskMonitor.js'

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function makeStatus(ciState: 'running' | 'passed', syncedAt: string): TaskRemoteStatus {
  return {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'org/repo',
    branch: 'feat/lock',
    baseBranch: 'main',
    mergedIntoBase: false,
    ci: { state: ciState, total: 1, passed: ciState === 'passed' ? 1 : 0, failed: 0, pending: ciState === 'running' ? 1 : 0, checks: [] },
    syncedAt,
  }
}

describe('TaskMonitor per-chat status lock', () => {
  it('serializes onStatusPolled + remote-status persistence/broadcast per chatId', async () => {
    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-monitor-lock-'))
    dirs.push(brokerRoot)

    const chatId = 'chatlock0001'
    const meta: ChatMeta = {
      chatId,
      engine: 'claude',
      cwd: brokerRoot,
      mode: 'default',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      kind: 'task',
      worktree: {
        path: brokerRoot,
        branch: 'feat/lock',
        baseBranch: 'main',
        managed: true,
      },
      configRev: 0,
      baseSeq: 0,
      pendingNativeConfirms: [],
      hostInstances: [],
    }
    await writeChatMeta(brokerRoot, meta)

    let pollCall = 0
    let firstPollStarted!: () => void
    const firstPollReady = new Promise<void>(resolve => {
      firstPollStarted = resolve
    })
    let releaseFirstPoll!: () => void
    const firstPollGate = new Promise<void>(resolve => {
      releaseFirstPoll = resolve
    })
    const ctx = {
      provider: 'github',
      branch: 'feat/lock',
      baseBranch: 'main',
    } as unknown as ResolvedTaskRemoteContext
    const scm = {
      resolveTaskRemote: async () => ctx,
      pollTaskRemote: async () => {
        pollCall += 1
        const call = pollCall
        if (call === 1) {
          firstPollStarted()
          await firstPollGate
        }
        return {
          status: makeStatus(
            call === 1 ? 'running' : 'passed',
            `2026-01-01T00:00:0${call}.000Z`,
          ),
        }
      },
    } as unknown as ScmManager

    let activeHookCount = 0
    let maxConcurrentHook = 0
    const hookOrder: string[] = []
    const monitor = createTaskMonitor({
      brokerRoot,
      scm,
      getGit: () => undefined,
      sendTaskRemoteStatus: () => true,
      onStatusPolled: async (_id, status) => {
        activeHookCount += 1
        maxConcurrentHook = Math.max(maxConcurrentHook, activeHookCount)
        hookOrder.push(`start:${status.ci.state}`)
        await new Promise(resolve => setTimeout(resolve, 40))
        hookOrder.push(`end:${status.ci.state}`)
        activeHookCount -= 1
        return status
      },
    })

    const p1 = monitor.pollOnce()
    await firstPollReady
    const p2 = monitor.refreshTask(chatId, { force: true })
    releaseFirstPoll()
    await Promise.all([p1, p2])

    expect(maxConcurrentHook).toBe(1)
    expect(hookOrder.length).toBe(4)
    expect(hookOrder[0]).toMatch(/^start:/)
    expect(hookOrder[1]).toBe(hookOrder[0]!.replace('start:', 'end:'))
    expect(hookOrder[2]).toMatch(/^start:/)
    expect(hookOrder[3]).toBe(hookOrder[2]!.replace('start:', 'end:'))
    const stored = await readTaskRemoteStatus(brokerRoot, chatId)
    expect(stored?.ci.state).toBe(hookOrder[3]!.replace('end:', ''))
  })

  it('replays followup refresh when scheduleRefresh fires while refreshTask is still inFlight, and does not leak after stop()', async () => {
    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-monitor-followup-'))
    dirs.push(brokerRoot)

    const chatId = 'chatfollowup1'
    const meta: ChatMeta = {
      chatId,
      engine: 'claude',
      cwd: brokerRoot,
      mode: 'default',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      kind: 'task',
      worktree: {
        path: brokerRoot,
        branch: 'feat/lock',
        baseBranch: 'main',
        managed: true,
      },
      configRev: 0,
      baseSeq: 0,
      pendingNativeConfirms: [],
      hostInstances: [],
    }
    await writeChatMeta(brokerRoot, meta)

    let pollCall = 0
    const ctx = {
      provider: 'github',
      branch: 'feat/lock',
      baseBranch: 'main',
    } as unknown as ResolvedTaskRemoteContext
    const pollTaskRemote = vi.fn(async () => {
      pollCall += 1
      return {
        status: makeStatus(
          pollCall === 1 ? 'running' : 'passed',
          `2026-01-01T00:00:0${pollCall}.000Z`,
        ),
      }
    })
    const scm = {
      resolveTaskRemote: async () => ctx,
      pollTaskRemote,
    } as unknown as ScmManager

    let monitorRef: ReturnType<typeof createTaskMonitor> | null = null
    const monitor = createTaskMonitor({
      brokerRoot,
      scm,
      getGit: () => undefined,
      sendTaskRemoteStatus: () => true,
      onStatusPolled: async (id, status) => {
        if (pollCall === 1) {
          monitorRef?.scheduleRefresh(id, 20)
          await new Promise(resolve => setTimeout(resolve, 60))
        }
        return status
      },
    })
    monitorRef = monitor

    try {
      await monitor.refreshTask(chatId, { force: true })
      await vi.waitFor(
        async () => {
          expect(pollTaskRemote).toHaveBeenCalledTimes(2)
          const stored = await readTaskRemoteStatus(brokerRoot, chatId)
          expect(stored?.ci.state).toBe('passed')
        },
        { timeout: 2_000 },
      )
    } finally {
      monitor.stop()
    }

    // 验证 stop() 后不再泄漏补发刷新
    let stopPollCall = 0
    const stopPollTaskRemote = vi.fn(async () => {
      stopPollCall += 1
      return {
        status: makeStatus('running', `2026-01-01T00:01:0${stopPollCall}.000Z`),
      }
    })
    let stopMonitorRef: ReturnType<typeof createTaskMonitor> | null = null
    const stopMonitor = createTaskMonitor({
      brokerRoot,
      scm: {
        resolveTaskRemote: async () => ctx,
        pollTaskRemote: stopPollTaskRemote,
      } as unknown as ScmManager,
      getGit: () => undefined,
      sendTaskRemoteStatus: () => true,
      onStatusPolled: async (id, status) => {
        if (stopPollCall === 1) {
          stopMonitorRef?.scheduleRefresh(id, 20)
          await new Promise(resolve => setTimeout(resolve, 60))
          stopMonitorRef?.stop()
        }
        return status
      },
    })
    stopMonitorRef = stopMonitor

    await stopMonitor.refreshTask(chatId, { force: true })
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(stopPollTaskRemote).toHaveBeenCalledTimes(1)
  })
})
