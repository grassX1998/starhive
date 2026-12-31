import { describe, expect, it } from 'vitest'

import { isSubagentToolCall } from '@starhive/protocol'

import type { ChatMeta } from './paths.js'
import { buildChatSnapshot, buildChatSummary } from './snapshot-store.js'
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
  it('主 turn 空闲但存在运行中的子 Agent 与后台命令时准确区分计数', () => {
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

  it('runningTools 合并保留静态字段、支持快照持久化与 excludeToolIds 过滤并排除控制类工具', () => {
    const snapMeta: ChatMeta = { ...BASE_META, chatId: 'a1b2c3d4e5f6' }
    const state = reconstructChat(snapMeta, [])
    applyChatStateEvent(state, {
      type: 'tool_call',
      id: 'sub-1',
      name: 'subagent',
      kind: 'task',
      status: 'running',
      summary: 'fixer：修复测试',
      input: JSON.stringify({ agent: 'fixer', description: '修复测试', background: true }),
      detail: { description: '修复测试', subagentType: 'fixer' },
      childRef: 'ses_fixer_1',
    })
    // 后续 running 进度更新省略 input（由 adapterEvents 去重省略），state.runningTools 必须保留原 input/detail/childRef。
    applyChatStateEvent(state, {
      type: 'tool_call',
      id: 'sub-1',
      name: 'subagent',
      status: 'running',
      summary: 'fixer：修复测试',
      durationMs: 15_000,
    })
    expect(state.runningTools.get('sub-1')).toMatchObject({
      childRef: 'ses_fixer_1',
      detail: { description: '修复测试', subagentType: 'fixer' },
      durationMs: 15_000,
    })
    expect(state.runningTools.get('sub-1')?.input).toContain('"fixer"')

    // 快照携带活跃 runningTools，支持从快照重建；尾页已含该工具时经 excludeToolIds 跳过避免重复。
    const fullSnap = buildChatSnapshot(snapMeta, state, { baseSeq: 20 })
    expect(fullSnap.runningTools).toHaveLength(1)
    expect(fullSnap.runningTools?.[0]?.childRef).toBe('ses_fixer_1')

    const restored = reconstructChat(snapMeta, [], { snapshot: fullSnap })
    expect(restored.runningTools.get('sub-1')?.childRef).toBe('ses_fixer_1')
    expect(countRunningTasks(restored.runningTools, restored.turnState)).toEqual({
      runningSubagents: 1,
      runningBgTasks: 0,
    })

    const excludedSnap = buildChatSnapshot(snapMeta, state, {
      baseSeq: 20,
      omitMessages: true,
      excludeToolIds: new Set(['sub-1']),
    })
    expect(excludedSnap.runningTools).toBeUndefined()

    // oh-my-opencode-slim 控制工具不误判为子 Agent。
    expect(
      isSubagentToolCall({
        type: 'tool_call',
        id: 'ctrl-1',
        name: 'task_status',
        status: 'running',
        summary: '查询子代理状态',
      }),
    ).toBe(false)
    expect(
      isSubagentToolCall({
        type: 'tool_call',
        id: 'ctrl-2',
        name: 'task_cancel',
        status: 'running',
        summary: '停止子代理',
      }),
    ).toBe(false)
  })

  it('run_workflow / swarm(add) / schedule 与转后台 run_command 在 running 与 idle 均计入 runningBgTasks，swarm(status) 不误计', () => {
    const state = reconstructChat(BASE_META, [])
    applyChatStateEvent(state, { type: 'turn_state', state: 'running', turnId: 't-bg' })
    applyChatStateEvent(state, {
      type: 'tool_call', id: 'wf-1', name: 'run_workflow', kind: 'workflow', status: 'running', summary: '运行工作流',
    })
    applyChatStateEvent(state, {
      type: 'tool_call', id: 'sw-add', name: 'swarm', kind: 'swarm', status: 'running', summary: '启动协作代理',
      input: JSON.stringify({ action: 'add', name: 'worker-1' }),
    })
    applyChatStateEvent(state, {
      type: 'tool_call', id: 'sw-status', name: 'swarm', kind: 'swarm', status: 'running', summary: '查看协作状态',
      input: JSON.stringify({ action: 'status' }),
    })
    applyChatStateEvent(state, {
      type: 'tool_call', id: 'sch-1', name: 'schedule', kind: 'schedule', status: 'running', summary: '定时任务',
    })
    applyChatStateEvent(state, {
      type: 'tool_call', id: 'cmd-bg', name: 'run_command', kind: 'shell', status: 'running', summary: 'pnpm build',
      output: 'Command is still running in the background (TaskId: bg-1)',
    })

    // running 期间：4 个显式后台原语计入 runningBgTasks，swarm(status) 不计入
    expect(countRunningTasks(state.runningTools, 'running')).toEqual({
      runningSubagents: 0,
      runningBgTasks: 4,
    })

    // 切 idle 后仍保持活跃后台任务，阻止 restartIdleHost 与 taskAutoRecycle 误杀/提前归档
    applyChatStateEvent(state, {
      type: 'tool_call', id: 'sw-status', name: 'swarm', kind: 'swarm', status: 'succeeded', summary: '查看协作状态',
    })
    applyChatStateEvent(state, { type: 'turn_state', state: 'idle', turnId: 't-bg' })
    const summary = buildChatSummary(BASE_META, state, { hostAlive: true })
    expect(summary.runningBgTasks).toBe(4)
  })

  it('countRunningTasks 按 childRef 对运行中子代理去重，防止 synthetic 与真实卡片双重计数', () => {
    const state = reconstructChat(BASE_META, [])
    applyChatStateEvent(state, {
      type: 'tool_call',
      id: 'agy-subagent-child-1',
      name: 'invoke_subagent',
      kind: 'task',
      status: 'running',
      summary: '子会话 child-1',
      childRef: 'child-1',
    })
    applyChatStateEvent(state, {
      type: 'tool_call',
      id: 'call_real_1',
      name: 'invoke_subagent',
      kind: 'task',
      status: 'running',
      summary: '委派子任务 Researcher',
      childRef: 'child-1',
    })
    applyChatStateEvent(state, {
      type: 'tool_call',
      id: 'call_real_2',
      name: 'invoke_subagent',
      kind: 'task',
      status: 'running',
      summary: '委派子任务 Reviewer',
      childRef: 'child-2',
    })
    expect(countRunningTasks(state.runningTools, 'idle')).toEqual({
      runningSubagents: 2,
      runningBgTasks: 0,
    })
  })
})
