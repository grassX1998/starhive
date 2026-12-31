import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ChatStreamEvent } from '@starhive/protocol'

import { planRecoveryExpirations } from '../../approvals.js'
import type { AdapterEvent } from '../../contracts.js'
import {
  applyChatStateEvent,
  countRunningTasks,
  reconstructChat,
  type ReconstructedChat,
} from '../../storage/state-reducer.js'
import {
  extractAgyBgTaskId,
  hasExplicitAgyTerminalEvidence,
  isAgyAsyncBgLaunch,
} from './bgTaskHelpers.js'
import { AgyToolTracker, type AgyToolUpdateCallbacks } from './tools.js'

function createChatState(): ReconstructedChat {
  return reconstructChat(
    {
      chatId: 'chat-bg-test',
      engine: 'agy',
      cwd: '/repo',
      mode: 'bypassPermissions',
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    },
    [],
  )
}

function makeHarness(options?: ConstructorParameters<typeof AgyToolTracker>[0]) {
  const tracker = new AgyToolTracker(options)
  const emitted: AdapterEvent[] = []
  const state = createChatState()
  const cb: AgyToolUpdateCallbacks = {
    sessionId: '0e6239c5-6725-4999-8369-09544b62e515',
    redact: text => text,
    redactDetail: detail => detail,
    onFirstSeen: () => undefined,
    onTodo: () => undefined,
    onQuestion: () => undefined,
    emit: event => {
      emitted.push(event)
      if (event.type === 'tool_call') {
        applyChatStateEvent(state, event as ChatStreamEvent)
      }
    },
  }
  const latestTool = (id: string) =>
    [...emitted].reverse().find(ev => ev.type === 'tool_call' && ev.id === id)
  return { tracker, emitted, state, cb, latestTool }
}

describe('AgyToolTracker 后台任务证据判定与防幽灵计数自愈', () => {
  it('T1：复现 l3plzys5yw9o — 连续 35 次 one-shot schedule 到期 completed 不再被吞，turn 结束 runningBgTasks 归零', () => {
    const { tracker, state, cb, latestTool } = makeHarness()
    try {
      applyChatStateEvent(state, { type: 'turn_state', state: 'running', turnId: 't-1' })
      for (let i = 1; i <= 35; i += 1) {
        const id = `sch_${i}`
        tracker.handleUpdate(
          {
            toolCallId: id,
            name: 'schedule',
            kind: 'other',
            status: 'in_progress',
            title: 'Schedule 60s',
            rawInput: { DurationSeconds: 60, Prompt: `tick-${i}` },
          },
          cb,
        )
        tracker.handleUpdate(
          {
            toolCallId: id,
            status: 'completed',
            rawOutput: i % 2 === 0 ? { output: 'Duration: 1m0s' } : { output: '' },
          },
          cb,
        )
        expect(latestTool(id)).toMatchObject({ status: 'succeeded' })
        expect(tracker.isTrackedBgTask(id)).toBe(false)
      }
      tracker.reconcileOnTurnFinished('completed', cb)
      applyChatStateEvent(state, { type: 'turn_state', state: 'idle' })
      expect(state.runningTools.size).toBe(0)
      expect(countRunningTasks(state.runningTools, state.turnState)).toEqual({
        runningSubagents: 0,
        runningBgTasks: 0,
      })
    } finally {
      tracker.dispose()
    }
  })

  it.each([
    [
      'run_command(IsDaemon: true) 无 exit_code 空输出完成（复现 n9qhkbdu6b16）',
      { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'pnpm dev', IsDaemon: true } },
      { output: '' },
    ],
    [
      'run_command(background: true) 无 exit_code 文本完成',
      { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'npm test', background: true } },
      { output: 'done' },
    ],
    [
      'run_workflow(WaitMsBeforeAsync: 0) 无后台标记完成',
      { name: 'run_workflow', kind: 'other', rawInput: { Description: 'audit', WaitMsBeforeAsync: 0 } },
      { output: 'workflow finished' },
    ],
    [
      '带显式终态 status: completed 的负向门控',
      { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'sleep 1' } },
      { status: 'completed', output: 'still running in the background' },
    ],
    [
      '带 exit_code 的负向门控',
      { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'sleep 1', IsDaemon: true } },
      { exit_code: 0, output: 'running in the background' },
    ],
  ])('T2：%s 直接结算为 succeeded 而不误吞为 running', (_label, spec, rawOutput) => {
    const { tracker, state, cb, latestTool } = makeHarness()
    try {
      tracker.handleUpdate({ toolCallId: 'tc_1', ...spec, status: 'in_progress' }, cb)
      tracker.handleUpdate({ toolCallId: 'tc_1', status: 'completed', rawOutput }, cb)
      expect(latestTool('tc_1')).toMatchObject({ status: 'succeeded' })
      expect(tracker.isTrackedBgTask('tc_1')).toBe(false)
      expect(countRunningTasks(state.runningTools, 'idle').runningBgTasks).toBe(0)
    } finally {
      tracker.dispose()
    }
  })

  it('T3：显式异步转后台原语仍合法纳管进 bgTasks，且不被 reconcileOnTurnFinished 误杀', () => {
    const { tracker, state, cb, latestTool } = makeHarness()
    try {
      const conv = '0e6239c5-6725-4999-8369-09544b62e515'
      const launches = [
        {
          id: 'cmd_bg',
          name: 'run_command',
          kind: 'execute',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true },
          rawOutput: { status: 'running', taskId: `${conv}/task-9`, output: 'Command is still running in the background' },
        },
        {
          id: 'wf_bg',
          name: 'run_workflow',
          kind: 'other',
          rawInput: { Description: 'nightly' },
          rawOutput: { status: 'running', taskId: `${conv}/task-11`, output: 'running in the background' },
        },
        {
          id: 'cron_bg',
          name: 'schedule',
          kind: 'other',
          rawInput: { CronExpression: '*/5 * * * *', Prompt: 'poll' },
          rawOutput: { status: 'running', taskId: `${conv}/task-10`, output: 'scheduled' },
        },
        {
          id: 'sw_bg',
          name: 'swarm',
          kind: 'other',
          rawInput: { action: 'add', name: 'worker-1', brief: 'audit' },
          rawOutput: { output: 'spawned worker-1' },
        },
      ]
      for (const item of launches) {
        tracker.handleUpdate(
          { toolCallId: item.id, name: item.name, kind: item.kind, status: 'in_progress', rawInput: item.rawInput },
          cb,
        )
        tracker.handleUpdate({ toolCallId: item.id, status: 'completed', rawOutput: item.rawOutput }, cb)
        expect(tracker.isTrackedBgTask(item.id)).toBe(true)
        expect(latestTool(item.id)).toMatchObject({ status: 'running' })
      }
      tracker.reconcileOnTurnFinished('completed', cb)
      applyChatStateEvent(state, { type: 'turn_state', state: 'idle' })
      for (const item of launches) expect(tracker.isTrackedBgTask(item.id)).toBe(true)
      expect(countRunningTasks(state.runningTools, state.turnState)).toEqual({
        runningSubagents: 0,
        runningBgTasks: 4,
      })
    } finally {
      tracker.dispose()
    }
  })

  it('T4：<convId>/task-<N> 提取与 manage_task(kill/status/list) 精确对账（含截断保护）', () => {
    let clock = 1_000
    const { tracker, cb, latestTool } = makeHarness({ now: () => clock })
    try {
      const conv = '0e6239c5-6725-4999-8369-09544b62e515'
      expect(extractAgyBgTaskId(undefined, `started task id: ${conv}/task-9 in bg`)).toBe(`${conv}/task-9`)
      expect(hasExplicitAgyTerminalEvidence(undefined, 'Duration: 1m0s')).toBe(true)

      const startBg = (id: string, taskId: string) => {
        tracker.handleUpdate(
          { toolCallId: id, name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: id } },
          cb,
        )
        tracker.handleUpdate(
          {
            toolCallId: id,
            status: 'completed',
            rawOutput: { output: `Command is still running in the background (task id: ${taskId})` },
          },
          cb,
        )
      }
      startBg('bg_1', `${conv}/task-1`)
      startBg('bg_2', `${conv}/task-2`)
      startBg('bg_3', `${conv}/task-3`)
      startBg('bg_4', `${conv}/task-4`)
      clock += 100

      // kill 收敛 bg_1
      tracker.handleUpdate(
        { toolCallId: 'ctrl_kill', name: 'manage_task', status: 'completed', rawInput: { Action: 'kill', TaskId: `${conv}/task-1` }, rawOutput: { output: 'killed' } },
        cb,
      )
      expect(latestTool('bg_1')).toMatchObject({ status: 'cancelled' })

      // status(not found) 收敛 bg_2
      tracker.handleUpdate(
        { toolCallId: 'ctrl_st', name: 'manage_task', status: 'completed', rawInput: { Action: 'status', TaskId: `${conv}/task-2` }, rawOutput: { output: 'Task not found' } },
        cb,
      )
      expect(latestTool('bg_2')).toMatchObject({ status: 'failed' })

      // 截断的 list 不误清
      tracker.handleUpdate(
        { toolCallId: 'ctrl_trunc', name: 'manage_task', status: 'completed', rawInput: { Action: 'list' }, rawOutput: { output: `task id: ${conv}/task-3 ... truncated` } },
        cb,
      )
      expect(tracker.isTrackedBgTask('bg_4')).toBe(true)

      // 完整 list 仅剩 task-3，差集收敛 bg_4，保留 bg_3
      tracker.handleUpdate(
        { toolCallId: 'ctrl_list', name: 'manage_task', status: 'completed', rawInput: { Action: 'list' }, rawOutput: { output: `Active tasks:\n- ${conv}/task-3 (running)` } },
        cb,
      )
      expect(tracker.isTrackedBgTask('bg_3')).toBe(true)
      expect(latestTool('bg_4')).toMatchObject({ status: 'succeeded' })

      // 空 list 收敛剩余 bg_3
      tracker.handleUpdate(
        { toolCallId: 'ctrl_empty', name: 'manage_task', status: 'completed', rawInput: { Action: 'list' }, rawOutput: { output: 'No running tasks' } },
        cb,
      )
      expect(latestTool('bg_3')).toMatchObject({ status: 'succeeded' })
    } finally {
      tracker.dispose()
    }
  })

  it('T5：合法跨 turn in_progress 原语保护 vs 普通同步工具丢终态包自愈', () => {
    const { tracker, state, cb, latestTool } = makeHarness()
    try {
      tracker.handleUpdate(
        { toolCallId: 'sch_live', name: 'schedule', kind: 'other', status: 'in_progress', rawInput: { DurationSeconds: 300, Prompt: 'later' } },
        cb,
      )
      tracker.handleUpdate(
        { toolCallId: 'dev_live', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'pnpm dev', IsDaemon: true } },
        cb,
      )
      tracker.handleUpdate(
        { toolCallId: 'read_lost', name: 'read_file', kind: 'read', status: 'in_progress', rawInput: { Path: '/repo/a.ts' } },
        cb,
      )

      tracker.reconcileOnTurnFinished('completed', cb)
      expect(latestTool('read_lost')).toMatchObject({ status: 'failed', output: '本轮已结束，未收到工具完成回执' })
      expect(latestTool('sch_live')).toMatchObject({ status: 'running' })
      expect(latestTool('dev_live')).toMatchObject({ status: 'running' })
      expect(countRunningTasks(state.runningTools, 'idle')).toEqual({
        runningSubagents: 0,
        runningBgTasks: 2,
      })

      // interrupted 轮次对残留同步工具记为 cancelled
      tracker.handleUpdate(
        { toolCallId: 'edit_lost', name: 'edit_file', kind: 'edit', status: 'in_progress', rawInput: { Path: '/repo/b.ts' } },
        cb,
      )
      tracker.reconcileOnTurnFinished('interrupted', cb)
      expect(latestTool('edit_lost')).toMatchObject({ status: 'cancelled' })
    } finally {
      tracker.dispose()
    }
  })

  it('T6：过期 one-shot timer 自动收敛为 succeeded，同场 CronExpression 与 IsDaemon 严格不受影响', async () => {
    let clock = 10_000
    let transcriptFired = false
    const { tracker, state, cb, latestTool } = makeHarness({
      now: () => clock,
      oneshotTimerGraceMs: 30_000,
      oneshotToolStaleGraceMs: 120_000,
      checkOneshotTranscriptFired: async () => transcriptFired,
    })
    try {
      // 1) bgTasks 中同时存在 oneshot_timer、cron、daemon
      tracker.handleUpdate(
        { toolCallId: 'oneshot_bg', name: 'schedule', status: 'in_progress', rawInput: { DurationSeconds: 60, Prompt: 'once' } },
        cb,
      )
      tracker.handleUpdate(
        { toolCallId: 'oneshot_bg', status: 'completed', rawOutput: { status: 'running', taskId: 'c/task-1', output: 'running in the background' } },
        cb,
      )
      tracker.handleUpdate(
        { toolCallId: 'cron_keep', name: 'schedule', status: 'in_progress', rawInput: { CronExpression: '*/5 * * * *', Prompt: 'loop' } },
        cb,
      )
      tracker.handleUpdate(
        { toolCallId: 'cron_keep', status: 'completed', rawOutput: { status: 'running', taskId: 'c/task-2', output: 'scheduled' } },
        cb,
      )
      tracker.handleUpdate(
        { toolCallId: 'daemon_keep', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'pnpm dev', IsDaemon: true } },
        cb,
      )
      tracker.handleUpdate(
        { toolCallId: 'daemon_keep', status: 'completed', rawOutput: { status: 'running', taskId: 'c/task-3', output: 'running in the background' } },
        cb,
      )
      // 2) this.tools 中存在跨 turn in_progress 的 oneshot_timer
      tracker.handleUpdate(
        { toolCallId: 'oneshot_tool', name: 'schedule', status: 'in_progress', rawInput: { DurationSeconds: 60, Prompt: 'once-tool' } },
        cb,
      )

      // 未超期时不收口
      clock = 10_000 + 89_000
      tracker.reconcileOnTurnFinished('completed', cb)
      expect(tracker.isTrackedBgTask('oneshot_bg')).toBe(true)

      // 超过 60s + 30s grace 后 oneshot_bg 收口，cron 与 daemon 保留
      clock = 10_000 + 91_000
      tracker.reconcileOnTurnFinished('completed', cb)
      expect(latestTool('oneshot_bg')).toMatchObject({ status: 'succeeded' })
      expect(tracker.isTrackedBgTask('oneshot_bg')).toBe(false)
      expect(tracker.isTrackedBgTask('cron_keep')).toBe(true)
      expect(tracker.isTrackedBgTask('daemon_keep')).toBe(true)

      // 超过 60s + 120s stale grace 且 transcript 证实已触发后 oneshot_tool 收口
      clock = 10_000 + 185_000
      transcriptFired = true
      tracker.reconcileOnTurnFinished('completed', cb)
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(latestTool('oneshot_tool')).toMatchObject({ status: 'succeeded' })
      expect(countRunningTasks(state.runningTools, 'idle')).toEqual({
        runningSubagents: 0,
        runningBgTasks: 2,
      })
    } finally {
      tracker.dispose()
    }
  })

  it('T8：进程异常退出 failAllRunning 与重启恢复 planRecoveryExpirations 均可彻底清零 runningTools', () => {
    const { tracker, state, cb, latestTool } = makeHarness()
    try {
      tracker.handleUpdate(
        { toolCallId: 'bg_crash', name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'pnpm dev', IsDaemon: true } },
        cb,
      )
      tracker.handleUpdate(
        { toolCallId: 'bg_crash', status: 'completed', rawOutput: { status: 'running', taskId: 'c/task-9', output: 'running in the background' } },
        cb,
      )
      expect(countRunningTasks(state.runningTools, 'idle').runningBgTasks).toBe(1)

      // 路径 A：进程异常退出
      const snapshotRunningTools = new Map(state.runningTools)
      tracker.failAllRunning(cb.redact, cb.redactDetail, cb.emit)
      expect(latestTool('bg_crash')).toMatchObject({ status: 'failed', output: '引擎已退出，任务未完成' })
      expect(countRunningTasks(state.runningTools, 'idle').runningBgTasks).toBe(0)

      // 路径 B：Broker 重启加载含遗留 runningTools 的快照，通过 planRecoveryExpirations 清零
      const recovered = createChatState()
      for (const [id, ev] of snapshotRunningTools) recovered.runningTools.set(id, ev)
      const plan = planRecoveryExpirations({
        startSeq: 10,
        pending: recovered.pending,
        pendingNativeConfirms: [],
        note: '服务重启，后台任务已中断',
        runningTools: recovered.runningTools,
        turnState: 'idle',
      })
      for (const entry of plan.entries) applyChatStateEvent(recovered, entry.event)
      expect(recovered.runningTools.size).toBe(0)
      expect(countRunningTasks(recovered.runningTools, recovered.turnState)).toEqual({
        runningSubagents: 0,
        runningBgTasks: 0,
      })
    } finally {
      tracker.dispose()
    }
  })

  it('helpers 导出兼容性：isAgyAsyncBgLaunch 对无证据空输出不误吞', () => {
    expect(
      isAgyAsyncBgLaunch(
        { name: 'schedule', kind: 'other', title: '', rawInput: { DurationSeconds: 60 }, path: undefined, startedAt: 0, reported: 'running' },
        { output: '' },
        '',
      ),
    ).toBe(false)
  })

  it('T9（分叉 1A）：无 descriptor 的 run_workflow 子会话自动归属活跃 workflow 卡片，唤醒收尾后自动对账收敛', async () => {
    const brainRoot = await mkdtemp(join(tmpdir(), 'agy-wf-test-'))
    const prevRoot = process.env.STARHIVE_AGY_BRAIN_ROOT
    process.env.STARHIVE_AGY_BRAIN_ROOT = brainRoot
    const wfChild = '7a112233-4455-4666-8777-8899aabbccdd'
    const orphanChild = '8b112233-4455-4666-8777-8899aabbccdd'
    let wfTranscriptOutcome: 'succeeded' | 'failed' | undefined
    const { tracker, emitted, state, cb, latestTool } = makeHarness({
      checkWorkflowTranscriptCompleted: async () => wfTranscriptOutcome,
    })
    try {
      const conv = '0e6239c5-6725-4999-8369-09544b62e515'
      // 1. 启动后台 run_workflow
      tracker.handleUpdate(
        { toolCallId: 'wf_main', name: 'run_workflow', kind: 'other', status: 'in_progress', rawInput: { Description: '全仓审计' } },
        cb,
      )
      tracker.handleUpdate(
        {
          toolCallId: 'wf_main',
          status: 'completed',
          rawOutput: { status: 'running', taskId: `${conv}/task-42`, output: 'running in the background' },
        },
        cb,
      )
      expect(tracker.isTrackedBgTask('wf_main')).toBe(true)

      // 2. workflow 派生的子会话（无 subagents/<id>.json）触发子工具：应挂载到 wf_main 下，绝不新建合成子代理卡片
      tracker.handleUpdate(
        { toolCallId: `${wfChild}:read_1`, name: 'read_file', kind: 'read', status: 'in_progress', rawInput: { Path: '/repo/a.ts' } },
        cb,
      )
      tracker.handleUpdate(
        { toolCallId: `${wfChild}:read_1`, name: 'read_file', kind: 'read', status: 'completed' },
        cb,
      )
      expect(emitted.some(e => e.type === 'tool_call' && e.id === `agy-subagent-${wfChild}`)).toBe(false)
      expect(latestTool(`${wfChild}:read_1`)).toMatchObject({ parentId: 'wf_main', status: 'succeeded' })

      // 3. Turn 1 结束但 workflow 未完成：保持 running
      tracker.reconcileOnTurnFinished('completed', cb)
      await new Promise(resolve => setTimeout(resolve, 15))
      expect(tracker.isTrackedBgTask('wf_main')).toBe(true)

      // 4. workflow 完成后唤醒主 Agent 汇报并结束 Turn：自动对账收敛为 succeeded，runningBgTasks 归零
      wfTranscriptOutcome = 'succeeded'
      tracker.reconcileOnTurnFinished('completed', cb)
      await new Promise(resolve => setTimeout(resolve, 15))
      expect(tracker.isTrackedBgTask('wf_main')).toBe(false)
      expect(latestTool('wf_main')).toMatchObject({ status: 'succeeded' })
      expect(countRunningTasks(state.runningTools, 'idle')).toEqual({
        runningSubagents: 0,
        runningBgTasks: 0,
      })

      // 5. workflow 已结算后的迟到子工具仍归属原 wf_main，绝不复活或新建幽灵卡
      tracker.handleUpdate(
        { toolCallId: `${wfChild}:late_finish`, name: 'finish', kind: 'other', status: 'completed' },
        cb,
      )
      expect(latestTool(`${wfChild}:late_finish`)).toMatchObject({ parentId: 'wf_main' })
      expect(emitted.some(e => e.type === 'tool_call' && e.id === `agy-subagent-${wfChild}`)).toBe(false)

      // 6. 无活跃 workflow 时的孤立 workflow agent：优雅降级为带首行 prompt 命名与 finish 终态收敛的独立卡片
      const orphanDir = join(brainRoot, orphanChild, '.system_generated', 'logs')
      await mkdir(orphanDir, { recursive: true })
      await writeFile(
        join(orphanDir, 'transcript.jsonl'),
        [
          { step_index: 1, type: 'USER_MESSAGE', content: '# 审计安全边界与权限矩阵\n详细说明...' },
          { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'finish', args: { summary: '安全审计通过' } }] },
          { step_index: 3, type: 'GENERIC', status: 'DONE' },
        ]
          .map(line => JSON.stringify(line))
          .join('\n') + '\n',
        'utf8',
      )
      tracker.handleUpdate(
        { toolCallId: `${orphanChild}:read_2`, name: 'read_file', kind: 'read', status: 'completed' },
        cb,
      )
      expect(latestTool(`agy-subagent-${orphanChild}`)).toMatchObject({
        summary: '审计安全边界与权限矩阵',
        status: 'running',
      })
      await tracker.pollSubagentsOnce()
      expect(latestTool(`agy-subagent-${orphanChild}`)).toMatchObject({
        status: 'succeeded',
        output: '安全审计通过',
      })
    } finally {
      tracker.dispose()
      if (prevRoot === undefined) delete process.env.STARHIVE_AGY_BRAIN_ROOT
      else process.env.STARHIVE_AGY_BRAIN_ROOT = prevRoot
      await rm(brainRoot, { recursive: true, force: true })
    }
  })
})
