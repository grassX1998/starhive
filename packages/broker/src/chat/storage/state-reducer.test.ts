import { describe, expect, it } from 'vitest'

import { projectChatSummaryToV2 } from '@starhive/protocol'

import type { ChatMeta } from './paths.js'
import { buildChatSummary } from './snapshot-store.js'
import { applyChatStateEvent, countRunningTasks, reconstructChat } from './state-reducer.js'

const BASE_META: ChatMeta = {
  chatId: 'chat-subagent-1',
  engine: 'agy',
  cwd: '/tmp/repo',
  mode: 'auto',
  createdAt: '2026-11-23T08:00:00.000Z',
  updatedAt: '2026-11-23T08:05:00.000Z',
  title: '子代理测试会话',
  configRev: 1,
  baseSeq: 0,
  hostInstances: [],
  pendingNativeConfirms: [],
}

describe('state-reducer & buildChatSummary 子 Agent / 后台任务计数', () => {
  it('主 turn 空闲但存在运行中的子 Agent 与后台命令时准确区分计数，且 v2 投影剥离新字段', () => {
    const state = reconstructChat(BASE_META, [])
    applyChatStateEvent(state, {
      type: 'turn_state',
      state: 'running',
      turnId: 't-1',
    })
    applyChatStateEvent(state, {
      type: 'tool_call',
      id: 'sub-1',
      name: 'invoke_subagent',
      kind: 'agent',
      status: 'started',
      summary: 'Codebase Researcher',
      childRef: 'child-1',
    })
    applyChatStateEvent(state, {
      type: 'tool_call',
      id: 'bg-1',
      name: 'run_command',
      kind: 'exec',
      status: 'started',
      summary: 'pnpm test (background)',
      input: JSON.stringify({ background: true }),
    })
    applyChatStateEvent(state, {
      type: 'turn_state',
      state: 'idle',
      turnId: 't-1',
    })

    expect(state.turnState).toBe('idle')
    expect(countRunningTasks(state.runningTools, state.turnState)).toEqual({
      runningSubagents: 1,
      runningBgTasks: 1,
    })

    const summary = buildChatSummary(BASE_META, state, { hostAlive: true })
    expect(summary.turnState).toBe('idle')
    expect(summary.runningSubagents).toBe(1)
    expect(summary.runningBgTasks).toBe(1)

    const v2 = projectChatSummaryToV2(summary)
    expect('runningSubagents' in v2).toBe(false)
    expect('runningBgTasks' in v2).toBe(false)

    // 宿主不存活时不再误报运行中的任务。
    const deadSummary = buildChatSummary(BASE_META, state, { hostAlive: false })
    expect(deadSummary.runningSubagents).toBeUndefined()
    expect(deadSummary.runningBgTasks).toBeUndefined()

    // 工具结束后计数归零。
    applyChatStateEvent(state, {
      type: 'tool_call',
      id: 'sub-1',
      name: 'invoke_subagent',
      kind: 'agent',
      status: 'succeeded',
      summary: 'Codebase Researcher',
    })
    applyChatStateEvent(state, {
      type: 'tool_call',
      id: 'bg-1',
      name: 'run_command',
      kind: 'exec',
      status: 'succeeded',
      summary: 'pnpm test (background)',
    })
    expect(countRunningTasks(state.runningTools, state.turnState)).toEqual({
      runningSubagents: 0,
      runningBgTasks: 0,
    })
    const finished = buildChatSummary(BASE_META, state, { hostAlive: true })
    expect(finished.runningSubagents).toBeUndefined()
    expect(finished.runningBgTasks).toBeUndefined()
  })
})
