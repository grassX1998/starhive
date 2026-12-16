import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { BrokerEvtBody, HostAgentScope } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { ChatManager } from '../chat/manager.js'
import { silentLogger } from '../log.js'
import { HostAgentManager } from './manager.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, hostDirNameForId } from './store.js'
import {
  MOCK_HOST_ROUTE as MOCK_ROUTE,
  createDeferred,
  makeFakeHostChat as makeFakeChat,
  useTempRoots,
} from './testFixtures.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

const makeRoot = useTempRoots('starhive-host-recovery-')
const PROJECT_SCOPE: HostAgentScope = { kind: 'project', projectPath: '/workspace/demo' }

function createManager(
  root: string,
  streamImpl: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>,
  opts: {
    events?: BrokerEvtBody<'hostAgent.event'>[]
    chat?: ChatManager
    coalesceWindowMs?: number
  } = {},
): HostAgentManager {
  return new HostAgentManager({
    brokerRoot: root,
    hostname: 'test-box',
    getChat: () => opts.chat ?? makeFakeChat(),
    listManagedProjects: () => ['/workspace/demo'],
    listLlmModels: () => [
      {
        providerId: 'magpie',
        providerName: 'magpie',
        model: 'group/main',
        protocol: 'anthropic-messages',
      },
    ],
    resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
    publishEvent: body => {
      opts.events?.push(body)
      return true
    },
    eventCoalesceWindowMs: opts.coalesceWindowMs ?? 30,
    logger: silentLogger,
    streamImpl,
  })
}

describe('HostAgent graceful drain, checkpointing, and restart recovery', () => {
  it('waits for active turn to finish naturally during drain and reports progress', async () => {
    const root = makeRoot()
    const streamStarted = createDeferred<void>()
    const allowFinish = createDeferred<void>()
    const progressDetails: string[] = []

    const manager = createManager(root, async (_route, req) => {
      streamStarted.resolve()
      req.onTextDelta?.('正在整理状态…')
      await allowFinish.promise
      return {
        text: '全部任务状态正常。',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 120, outputTokens: 20 },
      }
    })

    const sendRes = await manager.sendUserMessage(PROJECT_SCOPE, '汇报项目状态')
    await streamStarted.promise
    expect(manager.activeTurnCount()).toBe(1)

    const drainPromise = manager.drainAndStop({
      timeoutMs: 3_000,
      pollMs: 20,
      reason: 'broker_updating',
      onProgress: detail => progressDetails.push(detail),
    })

    await new Promise(r => setTimeout(r, 40))
    expect(progressDetails.some(d => d.includes('waiting for 1 active Host Agent turn'))).toBe(true)

    allowFinish.resolve()
    await drainPromise

    expect(manager.activeTurnCount()).toBe(0)
    const hostId = DEVICE_HOST_ID
    expect(manager.checkpoints.read(hostId)).toBeNull()
    const entries = manager.store.readAllTranscript(hostId)
    expect(entries.map(e => e.kind)).toEqual(['user', 'assistant'])
    expect(entries[0]?.seq).toBe(sendRes.acceptedSeq)
    expect(entries[1]?.kind === 'assistant' ? entries[1].text : '').toBe('全部任务状态正常。')
  })

  it('persists new user messages and EventBus events during drain and executes them after restart', async () => {
    const root = makeRoot()
    const streamStarted = createDeferred<void>()
    const allowFinish = createDeferred<void>()

    const mgr1 = createManager(
      root,
      async () => {
        streamStarted.resolve()
        await allowFinish.promise
        return {
          text: '旧进程第一轮完成',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 80, outputTokens: 15 },
        }
      },
      { coalesceWindowMs: 5_000 },
    )

    await mgr1.sendUserMessage(PROJECT_SCOPE, '第一条消息')
    await streamStarted.promise

    const drainPromise = mgr1.drainAndStop({
      timeoutMs: 2_000,
      pollMs: 20,
      reason: 'broker_updating',
    })

    // 排空期间新到用户消息与后台聚合事件应被持久化延后，不在旧进程启动
    const deferredSend = await mgr1.sendUserMessage(PROJECT_SCOPE, '排空期间发送的第二条消息')
    expect(deferredSend.acceptedSeq).toBe(2)

    mgr1.publishControlEvent({
      scope: PROJECT_SCOPE,
      source: 'task.completed',
      summary: '任务 task-99 已完成',
      dedupeKey: 'end:task-99:1',
      at: new Date().toISOString(),
    })

    allowFinish.resolve()
    await drainPromise

    const hostId = DEVICE_HOST_ID
    const saved = mgr1.checkpoints.read(hostId)
    expect(saved).not.toBeNull()
    expect(saved?.interruptedTurn).toBeUndefined()
    expect(saved?.pendingTurns.map(p => p.payloadText)).toEqual(['排空期间发送的第二条消息'])
    expect(saved?.pendingEvents).toHaveLength(1)

    // 模拟新 Broker 启动并自动恢复
    const receivedPrompts: string[] = []
    const mgr2 = createManager(
      root,
      async (_route, req) => {
        const tail = req.messages[req.messages.length - 1]
        if (tail?.role === 'user') receivedPrompts.push(tail.content)
        return {
          text: `新进程回复 #${receivedPrompts.length}`,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 15 },
        }
      },
      { coalesceWindowMs: 20 },
    )

    const recovered = await mgr2.recoverPending()
    expect(recovered).toBe(1)

    // 等待重放进 EventBus 的后台事件经过 20ms 防抖窗口并执行完
    await vi.waitFor(() => {
      expect(receivedPrompts.length).toBe(2)
    })
    expect(receivedPrompts[0]).toContain('排空期间发送的第二条消息')
    expect(receivedPrompts[1]).toContain('任务 task-99 已完成')
    expect(mgr2.checkpoints.read(hostId)).toBeNull()
    mgr2.stop()
  })

  it('checkpoints an interrupted turn after drain timeout and auto-resumes on restart without duplicate mutation', async () => {
    const root = makeRoot()
    const dispatchedOps: Array<{ op: string; body: unknown }> = []
    const fakeChat = makeFakeChat(dispatchedOps)
    const step2Entered = createDeferred<void>()
    let step = 0

    const mgr1 = createManager(
      root,
      async (_route, req) => {
        step += 1
        if (step === 1) {
          req.onTextDelta?.('马上为你创建隔离任务。')
          return {
            text: '马上为你创建隔离任务。',
            toolCalls: [
              {
                callId: 'call_create_1',
                name: 'create_task',
                input: { projectPath: '/workspace/demo', title: '修复重连抖动', prompt: '补充防抖与单测', engine: 'claude' },
                rawInputJson: '{"projectPath":"/workspace/demo","title":"修复重连抖动","prompt":"补充防抖与单测","engine":"claude"}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 200, outputTokens: 40 },
          }
        }
        // 第 2 步挂起，触发排空超时中断
        step2Entered.resolve()
        req.onTextDelta?.('任务已创建，正在汇总')
        return await new Promise<LlmStreamResponse>((_res, rej) => {
          req.signal?.addEventListener('abort', () => {
            const err = new Error('aborted by drain timeout')
            err.name = 'AbortError'
            rej(err)
          })
        })
      },
      { chat: fakeChat },
    )

    await mgr1.sendUserMessage(PROJECT_SCOPE, '帮我新建一个修复重连抖动的任务')
    await step2Entered.promise

    await mgr1.drainAndStop({
      timeoutMs: 60,
      abortGraceMs: 500,
      pollMs: 15,
      reason: 'broker_restarting',
    })

    // create_task 在旧进程已实际执行 1 次
    expect(dispatchedOps.filter(o => o.op === 'task.create')).toHaveLength(1)

    const hostId = DEVICE_HOST_ID
    const saved = mgr1.checkpoints.read(hostId)
    expect(saved?.interruptedTurn).toBeDefined()
    expect(saved?.interruptedTurn?.hasExecutedMutation).toBe(true)
    expect(saved?.interruptedTurn?.toolCalls.map(t => t.name)).toEqual(['create_task'])
    expect(saved?.interruptedTurn?.partialText).toContain('马上为你创建隔离任务')
    // 不应写入虚假的（已中止）回复
    expect(mgr1.store.readAllTranscript(hostId).map(e => e.kind)).toEqual(['user'])

    // 重启新实例：即使 LLM 在续跑中试图再次调用 create_task，也必须被物理拦截
    let resumedToolSchemas: string[] = []
    let resumedTail = ''
    let resumeCall = 0
    const mgr2 = createManager(
      root,
      async (_route, req) => {
        resumeCall += 1
        if (resumeCall === 1) {
          resumedToolSchemas = req.tools.map(t => t.name)
          const tail = req.messages[req.messages.length - 1]
          resumedTail = tail?.role === 'user' ? tail.content : ''
          return {
            text: '',
            toolCalls: [
              {
                callId: 'call_dup_create',
                name: 'create_task',
                input: { projectPath: '/workspace/demo', title: '重复任务', prompt: '不应执行' },
                rawInputJson: '{"projectPath":"/workspace/demo","title":"重复任务","prompt":"不应执行"}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 150, outputTokens: 20 },
          }
        }
        return {
          text: '已恢复：任务 task-1 已在重启前创建完毕，目前正常运行中。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 180, outputTokens: 30 },
        }
      },
      { chat: fakeChat },
    )

    await mgr2.recoverPending()

    // 1) 工具列表本身不再暴露 mutation 工具
    expect(resumedToolSchemas).not.toContain('create_task')
    expect(resumedToolSchemas).toContain('get_state_snapshot')
    expect(resumedTail).toContain('系统恢复通知')
    expect(resumedTail).toContain('create_task')
    // 2) 即使 LLM 强行发出 create_task，task.create 仍严格只执行过 1 次
    expect(dispatchedOps.filter(o => o.op === 'task.create')).toHaveLength(1)
    // 3) 最终落盘一条完整 assistant 回复且保留中断前已完成工具记录
    const finalEntries = mgr2.store.readAllTranscript(hostId)
    expect(finalEntries.map(e => e.kind)).toEqual(['user', 'assistant'])
    const assistant = finalEntries[1]!
    expect(assistant.kind).toBe('assistant')
    if (assistant.kind === 'assistant') {
      expect(assistant.text).toContain('task-1')
      expect(assistant.toolCalls?.some(c => c.name === 'create_task' && !c.isError)).toBe(true)
    }
    expect(mgr2.checkpoints.read(hostId)).toBeNull()
    mgr2.stop()
  })

  it('writes friendly exhausted summary when max resume attempts reached and never loops infinitely', async () => {
    const root = makeRoot()
    const hostId = DEVICE_HOST_ID
    const mgr = createManager(root, async () => {
      throw new Error('should not call LLM when resume attempts exhausted')
    })

    const meta = mgr.store.ensureMeta(DEVICE_HOST_SCOPE, '2026-05-01T00:00:00.000Z')
    const userEntry = mgr.store.appendTranscriptEntry(meta, {
      at: '2026-05-01T00:00:01.000Z',
      kind: 'user',
      text: '持续重启的任务',
    })
    mgr.checkpoints.setInterruptedTurn(
      {
        hostId,
        scope: DEVICE_HOST_SCOPE,
        origin: 'user',
        currentSeq: userEntry.seq,
        payloadText: '持续重启的任务',
        startedAt: '2026-05-01T00:00:01.000Z',
        interruptedAt: '2026-05-01T00:00:05.000Z',
        reason: 'broker_restarting',
        stepsCompleted: 1,
        partialText: '已分析一半的内容',
        toolCalls: [],
        hasExecutedMutation: false,
        resumeAttempt: 2,
      },
      new Date().toISOString(),
    )

    await mgr.recoverPending()
    const entries = mgr.store.readAllTranscript(hostId)
    expect(entries.map(e => e.kind)).toEqual(['user', 'assistant'])
    expect(entries[1]?.kind === 'assistant' ? entries[1].text : '').toContain('已达自动续跑上限')
    expect(entries[1]?.kind === 'assistant' ? entries[1].text : '').toContain('已分析一半的内容')
    expect(mgr.checkpoints.read(hostId)).toBeNull()
    mgr.stop()
  })

  it('does not auto-resume user-aborted turns and safely ignores corrupt recovery files', async () => {
    const root = makeRoot()
    const started = createDeferred<void>()
    const mgr1 = createManager(root, async (_route, req) => {
      started.resolve()
      return await new Promise<LlmStreamResponse>((_res, rej) => {
        req.signal?.addEventListener('abort', () => {
          const err = new Error('user cancelled')
          err.name = 'AbortError'
          rej(err)
        })
      })
    })

    const turnPromise = mgr1.sendUserMessageAndWait(PROJECT_SCOPE, '用户主动停止')
    await started.promise
    mgr1.abortTurn(PROJECT_SCOPE)
    const res = await turnPromise
    expect(res.ok).toBe(false)

    const hostId = DEVICE_HOST_ID
    expect(mgr1.checkpoints.read(hostId)).toBeNull()
    mgr1.stop()

    // 写入损坏 recovery.json，启动应自愈隔离且不报错
    const hostDir = join(root, 'state', 'host-agents', hostDirNameForId(hostId))
    mkdirSync(hostDir, { recursive: true })
    writeFileSync(join(hostDir, 'recovery.json'), '{broken-json', 'utf8')

    const llmSpy = vi.fn()
    const mgr2 = createManager(root, llmSpy)
    const recovered = await mgr2.recoverPending()
    expect(recovered).toBe(0)
    expect(llmSpy).not.toHaveBeenCalled()
    expect(existsSync(join(hostDir, 'recovery.json'))).toBe(false)
    mgr2.stop()
  })

  it('defers startup recovery while agentConfig secrets are pending sync, then resumes on onAgentConfigApplied()', async () => {
    const root = makeRoot()
    const hostId = DEVICE_HOST_ID
    let pendingSync = true
    const prompts: string[] = []

    const mgr = new HostAgentManager({
      brokerRoot: root,
      hostname: 'test-box',
      getChat: () => makeFakeChat(),
      listManagedProjects: () => ['/workspace/demo'],
      listLlmModels: () => [],
      resolveLlmRoute: () =>
        pendingSync
          ? { ok: false, reason: '未下发 Agent 模型配置' }
          : { ok: true, route: MOCK_ROUTE },
      isLlmConfigPendingSync: () => pendingSync,
      publishEvent: () => true,
      logger: silentLogger,
      streamImpl: async (_route, req) => {
        const tail = req.messages[req.messages.length - 1]
        if (tail?.role === 'user') prompts.push(tail.content)
        return {
          text: '配置同步后已自动续跑完成',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 80, outputTokens: 16 },
        }
      },
    })

    const meta = mgr.store.ensureMeta(DEVICE_HOST_SCOPE, '2026-05-01T00:00:00.000Z')
    const userEntry = mgr.store.appendTranscriptEntry(meta, {
      at: '2026-05-01T00:00:01.000Z',
      kind: 'user',
      text: '等配置同步后恢复执行',
    })
    mgr.checkpoints.setInterruptedTurn(
      {
        hostId,
        scope: DEVICE_HOST_SCOPE,
        origin: 'user',
        currentSeq: userEntry.seq,
        payloadText: '等配置同步后恢复执行',
        startedAt: '2026-05-01T00:00:01.000Z',
        interruptedAt: '2026-05-01T00:00:04.000Z',
        reason: 'broker_restarting',
        stepsCompleted: 1,
        partialText: '',
        toolCalls: [],
        hasExecutedMutation: false,
        resumeAttempt: 0,
      },
      new Date().toISOString(),
    )

    // 首次启动时密钥尚未同步：延迟恢复且保留磁盘 Checkpoint、不写 error
    expect(await mgr.recoverPending()).toBe(0)
    expect(prompts).toHaveLength(0)
    expect(mgr.checkpoints.read(hostId)).not.toBeNull()
    expect(mgr.store.readAllTranscript(hostId).map(e => e.kind)).toEqual(['user'])

    // 模拟 agentConfig 同步完成并通知 HostAgentManager
    pendingSync = false
    mgr.onAgentConfigApplied()

    await vi.waitFor(() => {
      expect(prompts).toHaveLength(1)
    })
    expect(prompts[0]).toContain('等配置同步后恢复执行')
    await vi.waitFor(() => {
      expect(mgr.checkpoints.read(hostId)).toBeNull()
    })
    const finalEntries = mgr.store.readAllTranscript(hostId)
    expect(finalEntries.map(e => e.kind)).toEqual(['user', 'assistant'])
    mgr.stop()
  })

  it('persists unconsumed queued/steer messages from HostAgentQueueOrchestrator during drain and executes them after restart', async () => {
    const root = makeRoot()
    const streamStarted = createDeferred<void>()
    const allowFinish = createDeferred<void>()

    const mgr1 = createManager(root, async () => {
      streamStarted.resolve()
      await allowFinish.promise
      return {
        text: '首轮回复完成',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 60, outputTokens: 12 },
      }
    })

    const first = await mgr1.sendUserMessageWithDelivery(PROJECT_SCOPE, {
      text: '第一条任务',
      delivery: 'queue',
    })
    expect(first.outcome).toBe('started')
    await streamStarted.promise

    // 运行中先排队一条消息（未消费），随后进入热更新排空
    const queued = await mgr1.sendUserMessageWithDelivery(PROJECT_SCOPE, {
      text: '排空前入队的第二条消息',
      delivery: 'queue',
    })
    expect(queued.outcome).toBe('queued')

    const drainPromise = mgr1.drainAndStop({
      timeoutMs: 2_000,
      pollMs: 15,
      reason: 'broker_updating',
    })

    allowFinish.resolve()
    await drainPromise

    // 旧进程排空期间不得偷跑第二条，且应已将其落盘并写入 recovery.json
    const saved = mgr1.checkpoints.read(DEVICE_HOST_ID)
    expect(saved?.interruptedTurn).toBeUndefined()
    expect(saved?.pendingTurns.map(p => p.payloadText)).toEqual(['排空前入队的第二条消息'])

    // 重启后新实例应自动执行该排队消息
    const prompts: string[] = []
    const mgr2 = createManager(root, async (_route, req) => {
      const tail = req.messages[req.messages.length - 1]
      if (tail?.role === 'user') prompts.push(tail.content)
      return {
        text: '重启后已续跑排队消息',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 70, outputTokens: 14 },
      }
    })

    const recovered = await mgr2.recoverPending()
    expect(recovered).toBe(1)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('排空前入队的第二条消息')
    expect(mgr2.checkpoints.read(DEVICE_HOST_ID)).toBeNull()
    mgr2.stop()
  })

  it('queues steer messages during mutation-locked recovery and restores full write tools for user turns', async () => {
    const root = makeRoot()
    const hostId = DEVICE_HOST_ID
    const recoveryStarted = createDeferred<void>()
    const allowRecoveryFinish = createDeferred<void>()
    const seenToolsByTurn: string[][] = []
    const seenPayloads: string[] = []

    const mgr = createManager(root, async (_route, req) => {
      seenToolsByTurn.push(req.tools.map(t => t.name))
      const tail = req.messages[req.messages.length - 1]
      seenPayloads.push(tail?.role === 'user' ? tail.content : '')
      if (seenToolsByTurn.length === 1) {
        recoveryStarted.resolve()
        await allowRecoveryFinish.promise
        return {
          text: '重启前的任务已创建完毕。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20 },
        }
      }
      return {
        text: '已收到，可以立即触发定时任务或派发新任务。',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 110, outputTokens: 20 },
      }
    })

    const meta = mgr.store.ensureMeta(DEVICE_HOST_SCOPE, '2026-05-01T00:00:00.000Z')
    const userEntry = mgr.store.appendTranscriptEntry(meta, {
      at: '2026-05-01T00:00:01.000Z',
      kind: 'user',
      text: '帮我新建任务',
    })
    mgr.checkpoints.setInterruptedTurn(
      {
        hostId,
        scope: DEVICE_HOST_SCOPE,
        origin: 'user',
        currentSeq: userEntry.seq,
        payloadText: '帮我新建任务',
        startedAt: '2026-05-01T00:00:01.000Z',
        interruptedAt: '2026-05-01T00:00:04.000Z',
        reason: 'unexpected_exit',
        stepsCompleted: 1,
        partialText: '',
        toolCalls: [
          {
            callId: 'call_prev_1',
            name: 'create_task',
            inputJson: '{"projectPath":"/workspace/demo","title":"t","prompt":"p"}',
            outputText: '{"chatId":"task-1"}',
          },
        ],
        hasExecutedMutation: true,
        resumeAttempt: 0,
      },
      new Date().toISOString(),
    )

    const recoveryPromise = mgr.recoverPending()
    await recoveryStarted.promise

    // 恢复续跑锁定只读期间，用户发送 steer 指令必须降级排队，避免被注入只读循环
    const sentDuringRecovery = await mgr.sendUserMessageWithDelivery(PROJECT_SCOPE, {
      text: '帮我立刻触发巡检定时任务',
      delivery: 'steer',
      clientMessageId: 'steer-during-recovery',
    })
    expect(sentDuringRecovery.outcome).toBe('queued')
    await expect(
      mgr.dispatch('hostAgent.queueEdit', {
        scope: PROJECT_SCOPE,
        clientMessageId: 'steer-during-recovery',
        version: 1,
        op: 'steer',
      }),
    ).rejects.toThrow(/重启恢复收尾中暂不支持插话/)

    allowRecoveryFinish.resolve()
    await recoveryPromise

    // 恢复轮结束后，排队的用户消息自动出队执行，且恢复完整读写工具集
    await vi.waitFor(() => {
      expect(seenToolsByTurn).toHaveLength(2)
    })
    expect(seenToolsByTurn[0]).not.toContain('create_task')
    expect(seenToolsByTurn[0]).not.toContain('register_project')
    expect(seenToolsByTurn[0]).toContain('get_state_snapshot')

    expect(seenPayloads[1]).toContain('帮我立刻触发巡检定时任务')
    expect(seenToolsByTurn[1]).toContain('create_task')
    expect(seenToolsByTurn[1]).toContain('register_project')
    expect(seenToolsByTurn[1]).not.toContain('run_flow_now')

    // 恢复完成后的后续正常用户指令同样挂载完整写操作工具
    const nextRes = await mgr.sendUserMessageAndWait(PROJECT_SCOPE, '再帮我派发一个修复任务')
    expect(nextRes.ok).toBe(true)
    expect(seenToolsByTurn).toHaveLength(3)
    expect(seenToolsByTurn[2]).toContain('create_task')
    expect(seenToolsByTurn[2]).toContain('approve_proposal')
    mgr.stop()
  })

  it('drains a just-submitted turn before KeyedLock resolves and queues delivery sends during drain', async () => {
    const root = makeRoot()
    const streamEntered = createDeferred<void>()
    const allowFinish = createDeferred<void>()
    let completed = false

    const mgr1 = createManager(root, async () => {
      streamEntered.resolve()
      await allowFinish.promise
      completed = true
      return {
        text: '刚提交的轮次完整回复',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 40, outputTokens: 10 },
      }
    })

    // 发送后立刻（不等待 streamEntered / KeyedLock 微任务）触发排空
    const sent = await mgr1.sendUserMessageWithDelivery(PROJECT_SCOPE, {
      text: '竞态边界消息',
      delivery: 'queue',
      clientMessageId: 'race-msg-1',
    })
    expect(sent.outcome).toBe('started')
    expect(mgr1.isBusy()).toBe(true)
    expect(mgr1.activeTurnCount()).toBeGreaterThanOrEqual(1)

    const drainPromise = mgr1.drainAndStop({
      timeoutMs: 2_000,
      pollMs: 10,
      reason: 'broker_updating',
    })

    // 排空期间再发一条 steer 请求：不得插话，应安全排队并落盘待重启续跑
    const duringDrain = await mgr1.sendUserMessageWithDelivery(PROJECT_SCOPE, {
      text: '排空期间到达的插话',
      delivery: 'steer',
      clientMessageId: 'race-msg-2',
    })
    expect(duringDrain.outcome).toBe('queued')

    await streamEntered.promise
    allowFinish.resolve()
    await drainPromise

    expect(completed).toBe(true)
    const saved = mgr1.checkpoints.read(DEVICE_HOST_ID)
    expect(saved?.interruptedTurn).toBeUndefined()
    expect(saved?.pendingTurns.map(p => p.payloadText)).toEqual(['排空期间到达的插话'])
  })
})
