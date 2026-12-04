import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TaskRemoteStatus } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { appendChatEvent, writeChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { HostAgentManager } from './manager.js'
import { DEVICE_HOST_SCOPE } from './store.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'Magpie',
  model: 'claude-sonnet',
  protocol: 'anthropic-messages',
  endpointUrl: 'http://127.0.0.1:9999',
  apiKey: 'test-key',
}

const tempRoots: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-conf-fallback-'))
  tempRoots.push(dir)
  return dir
}

async function writeTaskMeta(
  root: string,
  chatId: string,
  projectPath: string,
  title: string,
): Promise<void> {
  mkdirSync(join(root, 'state', 'chats', chatId), { recursive: true })
  await writeChatMeta(root, {
    chatId,
    kind: 'task',
    engine: 'claude',
    mode: 'default',
    cwd: projectPath,
    projectPath,
    title,
    worktree: {
      path: `${projectPath}-wt`,
      managed: true,
      branch: `task/${chatId}`,
      baseBranch: 'master',
    },
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    createdAt: '2026-12-04T07:00:00.000Z',
    updatedAt: '2026-12-04T07:00:00.000Z',
  })
}

function makePausedStatus(
  pausedReason = '代码冲突自动解决已达上限（2 轮），请人工介入',
): TaskRemoteStatus {
  return {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'owner/starhive',
    branch: 'task/conflict',
    baseBranch: 'master',
    pr: {
      number: 108,
      title: '解决冲突',
      url: 'https://github.com/owner/starhive/pull/108',
      state: 'open',
      draft: false,
      mergeable: false,
      hasConflicts: true,
    },
    ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
    mergedIntoBase: false,
    delivery: {
      phase: 'paused',
      policy: {
        autoFixCi: true,
        autoResolveConflict: true,
        conflictStrategy: 'merge',
        autoMerge: true,
        mergeMethod: 'squash',
        maxCiFixRounds: 3,
        maxConflictRounds: 2,
      },
      ciFixRounds: 0,
      conflictRounds: 2,
      pausedReason,
      updatedAt: '2026-12-04T07:10:00.000Z',
    },
    syncedAt: '2026-12-04T07:10:00.000Z',
  }
}

async function waitUntil(cond: () => Promise<boolean>, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('waitUntil timed out')
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

describe('HostAgent confirmation fallback for running tasks & delivery_paused', () => {
  it('skips auto pr_merge confirmation when delayed task.delivery_paused arrives for an already running task, while still registering for an idle task', async () => {
    const root = makeRoot()
    const proj = '/workspace/starhive'
    const runningChat = 'task-running-conflict'
    const idleChat = 'task-idle-conflict'
    await writeTaskMeta(root, runningChat, proj, '正在解冲突的任务')
    await writeTaskMeta(root, idleChat, proj, '已停下的冲突任务')

    // 让 runningChat 真实处于 running 状态
    await appendChatEvent(root, runningChat, 1, { type: 'turn_state', state: 'running', turnId: 't1' })

    let streamCalls = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [proj],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 15,
      streamImpl: async (): Promise<LlmStreamResponse> => {
        streamCalls += 1
        return {
          text: '已观察到交付暂停事件。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 40, outputTokens: 10 },
        }
      },
    })

    // 1. 运行中任务收到滞后 delivery_paused：不自动挂起 pr_merge 待确认
    manager.onTaskRemoteStatus(runningChat, makePausedStatus())
    await waitUntil(async () => streamCalls >= 1)
    await new Promise(resolve => setTimeout(resolve, 40))
    const board1 = (await manager.getAgent(DEVICE_HOST_SCOPE)).board
    expect(board1.pendingTaskConfirmations ?? []).toHaveLength(0)

    // 2. 空闲任务收到 delivery_paused：保留自动兜底挂起 pr_merge
    manager.onTaskRemoteStatus(idleChat, makePausedStatus())
    await waitUntil(async () => streamCalls >= 2)
    await new Promise(resolve => setTimeout(resolve, 40))
    const board2 = (await manager.getAgent(DEVICE_HOST_SCOPE)).board
    expect(board2.pendingTaskConfirmations).toHaveLength(1)
    expect(board2.pendingTaskConfirmations![0]!.taskRef.chatId).toBe(idleChat)
    expect(board2.pendingTaskConfirmations![0]!.category).toBe('pr_merge')

    manager.stop()
  })

  it('still honors explicit set_task_confirmation_state when Host Agent explicitly flags a running task', async () => {
    const root = makeRoot()
    const proj = '/workspace/starhive'
    const chatId = 'task-explicit-running'
    await writeTaskMeta(root, chatId, proj, '运行中但需人工拍板的任务')
    await appendChatEvent(root, chatId, 1, { type: 'turn_state', state: 'running', turnId: 't1' })

    let calledTool = false
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [proj],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 15,
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        const last = req.messages[req.messages.length - 1]
        if (!calledTool && last?.role === 'user' && typeof last.content === 'string') {
          calledTool = true
          const input = {
            chatId,
            state: 'awaiting_confirmation',
            category: 'pr_merge',
            summary: '任务虽在运行，但合并策略需用户确认',
          }
          return {
            text: '',
            toolCalls: [
              {
                callId: 'call-conf-1',
                name: 'set_task_confirmation_state',
                input,
                rawInputJson: JSON.stringify(input),
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 30, outputTokens: 15 },
          }
        }
        return {
          text: '已登记合并策略待确认。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 50, outputTokens: 15 },
        }
      },
    })

    manager.onTaskRemoteStatus(chatId, makePausedStatus())
    await waitUntil(async () => {
      const board = (await manager.getAgent(DEVICE_HOST_SCOPE)).board
      return (board.pendingTaskConfirmations ?? []).length === 1
    })

    const conf = (await manager.getAgent(DEVICE_HOST_SCOPE)).board.pendingTaskConfirmations![0]!
    expect(conf.taskRef.chatId).toBe(chatId)
    expect(conf.category).toBe('pr_merge')
    expect(conf.summary).toBe('任务虽在运行，但合并策略需用户确认')
    expect(conf.reportSeq).toBeTypeOf('number')

    manager.stop()
  })

  it('clears stale pr_merge when Host Agent wakes a paused task via send_to_task in a user turn, and skips auto fallback when background subagents are running', async () => {
    const root = makeRoot()
    const proj = '/workspace/starhive'
    const chatId = 'task-woken-by-host'
    const bgChatId = 'task-bg-subagent'
    await writeTaskMeta(root, chatId, proj, '待人工指令唤醒解冲突任务')
    await writeTaskMeta(root, bgChatId, proj, '后台子代理运行中任务')

    // bgChatId 主 turn idle，但有活跃的子代理 tool_call 正在运行
    await appendChatEvent(root, bgChatId, 1, {
      type: 'tool_call',
      id: 'sub-1',
      name: 'invoke_subagent',
      summary: '调研子任务',
      status: 'running',
      kind: 'agent',
    })

    const dispatch = vi.fn(async () => ({ ok: true }))
    const fakeChat = { dispatch, isHostAlive: () => true } as unknown as ChatManager

    let sentOnce = false
    let eventTurnCount = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [proj],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 15,
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        const last = req.messages[req.messages.length - 1]
        const content =
          last?.role === 'user' && typeof last.content === 'string' ? last.content : ''
        if (!sentOnce && content.includes('拉取最新 master 解冲突')) {
          sentOnce = true
          const input = { chatId, text: '请拉取最新 origin/master 并解决冲突' }
          return {
            text: '',
            toolCalls: [
              {
                callId: 'call-send-1',
                name: 'send_to_task',
                input,
                rawInputJson: JSON.stringify(input),
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 30, outputTokens: 15 },
          }
        }
        if (content.includes('【后台聚合事件通知】')) {
          eventTurnCount += 1
        }
        return {
          text: '已处理。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 40, outputTokens: 15 },
        }
      },
    })

    // 1. 预先挂有 pr_merge 待确认，用户通过 Host Agent 发送指令调用 send_to_task 唤醒：立即消解过期 pr_merge
    manager.confirmations.upsertPending(
      {
        taskRef: { chatId, title: '待人工指令唤醒解冲突任务', projectPath: proj },
        category: 'pr_merge',
        summary: 'PR 待确认（合并冲突）',
      },
      '2026-12-04T07:05:00.000Z',
    )
    const userRes = await manager.sendUserMessageAndWait(
      DEVICE_HOST_SCOPE,
      '让它拉取最新 master 解冲突',
    )
    expect(userRes.ok).toBe(true)
    expect(dispatch).toHaveBeenCalledWith('chat.send', expect.objectContaining({ chatId }))
    expect(manager.confirmations.getByChatId(chatId)?.state).toBe('resolved')

    // 2. 后台子代理运行中的任务收到滞后 delivery_paused：同样跳过自动兜底挂起
    manager.onTaskRemoteStatus(bgChatId, makePausedStatus())
    await waitUntil(async () => eventTurnCount >= 1)
    await new Promise(resolve => setTimeout(resolve, 40))
    expect((await manager.getAgent(DEVICE_HOST_SCOPE)).board.pendingTaskConfirmations ?? []).toHaveLength(0)

    manager.stop()
  })

  it('auto-resolves stale pr_merge when task re-enters running or delivery recovers from paused, without touching ci_or_error or decision_needed', async () => {
    const root = makeRoot()
    const proj = '/workspace/starhive'
    const prChat = 'task-pr-stale'
    const recoverChat = 'task-pr-recover'
    const ciChat = 'task-ci-keep'
    await writeTaskMeta(root, prChat, proj, '重新进入运行的冲突任务')
    await writeTaskMeta(root, recoverChat, proj, '交付恢复监控的任务')
    await writeTaskMeta(root, ciChat, proj, 'CI 异常待处理任务')

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [proj],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
    })

    manager.confirmations.upsertPending(
      {
        taskRef: { chatId: prChat, title: '重新进入运行的冲突任务', projectPath: proj },
        category: 'pr_merge',
        summary: 'PR 待确认（冲突暂停）',
      },
      '2026-12-04T07:00:00.000Z',
    )
    manager.confirmations.upsertPending(
      {
        taskRef: { chatId: recoverChat, title: '交付恢复监控的任务', projectPath: proj },
        category: 'pr_merge',
        summary: 'PR 待确认（冲突暂停）',
      },
      '2026-12-04T07:00:00.000Z',
    )
    manager.confirmations.upsertPending(
      {
        taskRef: { chatId: ciChat, title: 'CI 异常待处理任务', projectPath: proj },
        category: 'ci_or_error',
        summary: 'CI 失败待确认',
      },
      '2026-12-04T07:00:00.000Z',
    )

    // 1. 重新进入 running：消解 pr_merge，不动 ci_or_error
    manager.onChatEvent({ chatId: prChat, seq: 10, event: { type: 'turn_state', state: 'running' } })
    manager.onChatEvent({ chatId: ciChat, seq: 11, event: { type: 'turn_state', state: 'running' } })
    await waitUntil(async () => manager.confirmations.getByChatId(prChat)?.state === 'resolved')
    expect(manager.confirmations.getByChatId(ciChat)?.state).toBe('pending')

    // 2. 交付阶段恢复为 watching：自动消解过期 pr_merge
    const watchingStatus: TaskRemoteStatus = {
      ...makePausedStatus(),
      delivery: {
        ...makePausedStatus().delivery!,
        phase: 'watching',
      },
      syncedAt: '2026-12-04T07:15:00.000Z',
    }
    delete watchingStatus.delivery!.pausedReason
    manager.onTaskRemoteStatus(recoverChat, watchingStatus)
    await waitUntil(async () => manager.confirmations.getByChatId(recoverChat)?.state === 'resolved')

    manager.stop()
  })
})
