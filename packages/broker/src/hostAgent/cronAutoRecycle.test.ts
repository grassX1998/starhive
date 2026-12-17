import { describe, expect, it, vi } from 'vitest'

import type { BrokerEvtBody, TaskRemoteStatus } from '@starhive/protocol'

import { appendChatEvents, ensureChatDir, writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { isCronInspectTaskMeta } from './cronAutoRecycle.js'
import { HostAgentManager } from './manager.js'
import { DEVICE_HOST_ID } from './store.js'
import { useTempRoots } from './testFixtures.js'

const makeRoot = useTempRoots('starhive-cron-recycle-')

const MOCK_ROUTE = {
  providerId: 'mock',
  providerName: 'Mock',
  model: 'mock-1',
  protocol: 'anthropic-messages' as const,
  endpointUrl: 'http://127.0.0.1:1/v1/messages',
  apiKey: 'sk-test',
}

function makeTaskMeta(
  chatId: string,
  projectPath: string,
  overrides: Partial<ChatMeta> = {},
): ChatMeta {
  return {
    chatId,
    engine: 'agy',
    cwd: projectPath,
    mode: 'bypassPermissions',
    kind: 'task',
    projectPath,
    title: `任务 ${chatId}`,
    worktree: {
      path: `${projectPath}/.wt/${chatId}`,
      branch: `task/${chatId}`,
      baseBranch: 'master',
      managed: true,
    },
    createdAt: '2026-12-10T01:00:00.000Z',
    updatedAt: '2026-12-10T01:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

async function seedTask(
  root: string,
  chatId: string,
  projectPath: string,
  overrides: Partial<ChatMeta> = {},
): Promise<void> {
  await ensureChatDir(root, chatId)
  await writeChatMeta(root, makeTaskMeta(chatId, projectPath, overrides))
  await appendChatEvents(root, chatId, [
    {
      seq: 1,
      event: {
        type: 'message',
        message: { id: 'a1', role: 'assistant', text: '巡检已完成，无异常。', at: '2026-12-10T01:00:10.000Z' },
      },
    },
    { seq: 2, event: { type: 'turn_state', state: 'idle' } },
  ])
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

describe('Cron inspect task 0-Token auto-recycle', () => {
  it.each([
    ['Cron proposal worktree task', { cronScout: true, cronActionMode: 'plan' as const }, true],
    ['Cron report_only worktree task', { cronScout: true, cronActionMode: 'report_only' as const }, true],
    ['Cron task execution mode', { cronScout: true, cronActionMode: 'task' as const }, false],
    ['Manual readonly worktree task', { cronScout: undefined, cronActionMode: undefined }, false],
    ['Legacy cronScout without cronActionMode', { cronScout: true, cronActionMode: undefined }, true],
    ['Cron proposal inplace task (no worktree)', { cronScout: true, cronActionMode: 'plan' as const, worktree: undefined }, false],
  ])('classifies auto-recycle eligibility (%s)', (_label, overrides, expected) => {
    const meta = makeTaskMeta('t-1', '/workspace/starhive', overrides)
    expect(isCronInspectTaskMeta(meta)).toBe(expected)
  })

  it('auto-recycles clean Cron proposal/report_only tasks after grace period with force=false and 0 LLM calls', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedTask(root, 't-prop', projectPath, {
      title: '每日代码巡检',
      cronScout: true,
      cronActionMode: 'plan',
    })
    await seedTask(root, 't-rep', projectPath, {
      title: '每日健康汇报',
      cronScout: true,
      cronActionMode: 'report_only',
    })
    await seedTask(root, 't-scout-only', projectPath, {
      title: '无 mode 字段的旧巡检任务',
      cronScout: true,
    })
    await seedTask(root, 't-manual', projectPath, {
      title: '手动调研任务',
    })
    await seedTask(root, 't-cron-exec', projectPath, {
      title: '定时执行任务',
      cronScout: true,
      cronActionMode: 'task',
    })

    const archiveCalls: Array<{ chatId: string; force: boolean }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          archiveCalls.push({ chatId: String(body.chatId), force: Boolean(body.force) })
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager

    const streamImpl = vi.fn()
    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      eventCoalesceWindowMs: 25,
      cronAutoRecycleGraceMs: 40,
      streamImpl,
    })

    try {
      manager.onChatEvent({ chatId: 't-prop', seq: 2, event: { type: 'turn_state', state: 'idle' } })
      manager.onChatEvent({ chatId: 't-rep', seq: 2, event: { type: 'turn_state', state: 'idle' } })
      manager.onChatEvent({ chatId: 't-scout-only', seq: 2, event: { type: 'turn_state', state: 'idle' } })

      await waitFor(() => archiveCalls.length >= 3)
      await new Promise(resolve => setTimeout(resolve, 60))

      expect(archiveCalls).toEqual(
        expect.arrayContaining([
          { chatId: 't-prop', force: false },
          { chatId: 't-rep', force: false },
          { chatId: 't-scout-only', force: false },
        ]),
      )
      expect(archiveCalls).toHaveLength(3)
      expect(archiveCalls.every(c => c.force === false)).toBe(true)

      const autoArchiveEvents = events.filter(
        e =>
          e.event.type === 'entry_appended' &&
          e.event.entry.kind === 'system_event' &&
          e.event.entry.source === 'task.auto_archived',
      )
      expect(autoArchiveEvents).toHaveLength(3)

      const digests = manager.store.readArchiveDigests(DEVICE_HOST_ID)
      expect(digests.map(d => d.refId)).toEqual(expect.arrayContaining(['t-prop', 't-rep', 't-scout-only']))

      // 全程纯 0-Token 规则处理，不唤醒 Host Agent LLM
      expect(streamImpl).toHaveBeenCalledTimes(0)

      // 手动任务与 Cron task 执行模式不走自动回收
      manager.onChatEvent({ chatId: 't-manual', seq: 2, event: { type: 'turn_state', state: 'idle' } })
      manager.onChatEvent({ chatId: 't-cron-exec', seq: 2, event: { type: 'turn_state', state: 'idle' } })
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(archiveCalls).toHaveLength(3)
    } finally {
      manager.stop()
    }
  })

  it('cancels pending grace-period recycle when user sends a message or task resumes running', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedTask(root, 't-cancel', projectPath, {
      cronScout: true,
      cronActionMode: 'plan',
    })

    const archiveCalls: Array<{ chatId: string; force: boolean }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          archiveCalls.push({ chatId: String(body.chatId), force: Boolean(body.force) })
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      cronAutoRecycleGraceMs: 80,
    })

    try {
      manager.onChatEvent({ chatId: 't-cancel', seq: 2, event: { type: 'turn_state', state: 'idle' } })
      await new Promise(resolve => setTimeout(resolve, 25))
      // 宽限期内收到用户追问，取消挂起回收
      manager.onChatEvent({
        chatId: 't-cancel',
        seq: 3,
        event: {
          type: 'message',
          message: { id: 'u1', role: 'user', text: '再帮我看下这个文件', at: '2026-12-10T01:00:20.000Z' },
        },
      })
      await new Promise(resolve => setTimeout(resolve, 120))
      expect(archiveCalls).toHaveLength(0)
    } finally {
      manager.stop()
    }
  })

  it('blocks auto-recycle for dirty worktree, unmerged commits, awaiting_confirmation, pending decisions, and open PR', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'

    // 1. 脏改动拦截（底层 archiveTask force=false 返回 blocked）
    await seedTask(root, 't-dirty', projectPath, { cronScout: true, cronActionMode: 'plan' })
    // 2. 未合并提交拦截（底层 archiveTask force=false 返回 blocked）
    await seedTask(root, 't-unmerged', projectPath, { cronScout: true, cronActionMode: 'report_only' })
    // 3. awaiting_confirmation 拦截
    await seedTask(root, 't-confirm', projectPath, { cronScout: true, cronActionMode: 'plan' })
    // 4. pendingQuestions 拦截
    await ensureChatDir(root, 't-question')
    await writeChatMeta(root, makeTaskMeta('t-question', projectPath, { cronScout: true, cronActionMode: 'plan' }))
    await appendChatEvents(root, 't-question', [
      {
        seq: 1,
        event: {
          type: 'question_req',
          requestId: 'abcd1234-1',
          ownerRef: 'main',
          questions: [{ key: 'k', question: '继续？', multiSelect: false, allowOther: true, required: true, options: [] }],
        },
      },
    ])
    // 5. 已有 open PR 拦截
    await seedTask(root, 't-pr', projectPath, { cronScout: true, cronActionMode: 'plan' })
    const remoteWithPr: TaskRemoteStatus = {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/starhive',
      branch: 'task/t-pr',
      baseBranch: 'master',
      headSha: 'abc123',
      pr: {
        number: 99,
        title: 'pr',
        url: 'https://github.com/org/starhive/pull/99',
        state: 'open',
        draft: false,
        autoMergeEnabled: false,
      },
      ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
      mergedIntoBase: false,
      syncedAt: '2026-12-10T01:01:00.000Z',
    }
    await writeTaskRemoteStatus(root, 't-pr', remoteWithPr)

    const archiveCalls: Array<{ chatId: string; force: boolean }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          const cid = String(body.chatId)
          archiveCalls.push({ chatId: cid, force: Boolean(body.force) })
          if (cid === 't-dirty') {
            return {
              archived: false,
              blocked: { reason: 'not_merged', branch: 'task/t-dirty', baseBranch: 'master', dirtyFiles: 2, unpushedCommits: 0 },
            }
          }
          if (cid === 't-unmerged') {
            return {
              archived: false,
              blocked: { reason: 'not_merged', branch: 'task/t-unmerged', baseBranch: 'master', dirtyFiles: 0, unpushedCommits: 1 },
            }
          }
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager

    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      cronAutoRecycleGraceMs: 30,
    })

    try {
      for (const cid of ['t-dirty', 't-unmerged', 't-confirm', 't-question', 't-pr']) {
        manager.onChatEvent({ chatId: cid, seq: 2, event: { type: 'turn_state', state: 'idle' } })
      }
      // 任务完成后被显式标记为 awaiting_confirmation（宽限期内挂起待确认）
      manager.confirmations.upsertPending(
        {
          taskRef: { chatId: 't-confirm', title: '待确认巡检', projectPath },
          category: 'review_result',
          summary: '等待用户确认',
        },
        '2026-12-10T01:02:00.000Z',
      )

      await waitFor(() => archiveCalls.length >= 2)
      await new Promise(resolve => setTimeout(resolve, 80))

      // 仅 t-dirty 和 t-unmerged 会走到安全门禁，且严格 force=false 并被拦截，绝不二次 force=true
      expect(archiveCalls.map(c => c.chatId).sort()).toEqual(['t-dirty', 't-unmerged'])
      expect(archiveCalls.every(c => c.force === false)).toBe(true)

      // t-confirm / t-question / t-pr 在前置保护边界即被拦截，根本不会触达 task.archive
      expect(archiveCalls.some(c => ['t-confirm', 't-question', 't-pr'].includes(c.chatId))).toBe(false)

      // 没有任何自动回收成功事件
      const autoArchived = events.filter(
        e =>
          e.event.type === 'entry_appended' &&
          e.event.entry.kind === 'system_event' &&
          e.event.entry.source === 'task.auto_archived',
      )
      expect(autoArchived).toHaveLength(0)
    } finally {
      manager.stop()
    }
  })

  it('recovers and auto-recycles stale idle Cron inspect tasks on manager.start()', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedTask(root, 't-stale', projectPath, {
      title: '重启前已静置巡检',
      cronScout: true,
      cronActionMode: 'report_only',
      updatedAt: '2026-12-10T00:00:00.000Z',
    })

    const archiveCalls: Array<{ chatId: string; force: boolean }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          archiveCalls.push({ chatId: String(body.chatId), force: Boolean(body.force) })
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      now: () => new Date('2026-12-10T01:00:00.000Z'),
      cronAutoRecycleGraceMs: 10 * 60 * 1000,
    })

    try {
      manager.start()
      await waitFor(() => archiveCalls.length >= 1)
      expect(archiveCalls).toEqual([{ chatId: 't-stale', force: false }])
    } finally {
      manager.stop()
    }
  })
})
