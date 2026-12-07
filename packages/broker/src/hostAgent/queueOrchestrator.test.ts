import { describe, expect, it } from 'vitest'

import type { HostAgentQueueItem, HostAgentScope, HostAgentStreamEvent } from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import { HostAgentQueueOrchestrator } from './queueOrchestrator.js'
import { hostIdForScope } from './store.js'
import type { HostSteerSegment } from './types.js'

const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/demo' }

interface SetupOptions {
  failUserAppend?: (text: string) => boolean
  failAssistantAppend?: (segment: HostSteerSegment) => boolean
  failLaunch?: (text: string) => boolean
}

function setup(options: SetupOptions = {}) {
  const events: HostAgentStreamEvent[] = []
  const launched: string[] = []
  const appended: string[] = []
  const assistantSegments: HostSteerSegment[] = []
  const order: string[] = []
  const warnings: string[] = []
  let seq = 0
  let stopped = false
  const orch: HostAgentQueueOrchestrator = new HostAgentQueueOrchestrator({
    emit: (_hostId, _scope, event) => {
      events.push(event)
    },
    appendUserEntry: (_scope, text) => {
      if (options.failUserAppend?.(text) === true) throw new Error(`append user failed: ${text}`)
      appended.push(text)
      order.push(`user:${text}`)
      seq += 1
      return seq
    },
    appendAssistantSegment: (_scope, segment) => {
      if (options.failAssistantAppend?.(segment) === true) {
        throw new Error('append assistant failed')
      }
      assistantSegments.push(segment)
      order.push(`assistant:${segment.text}`)
    },
    // 模拟 runTurn 进入：在途计数 +1（活动 origin 由测试手动 turnEntered 模拟）。
    launchUserTurn: (launchScope, text) => {
      if (options.failLaunch?.(text) === true) throw new Error(`launch failed: ${text}`)
      launched.push(text)
      order.push(`launch:${text}`)
      orch.turnStarted(launchScope)
    },
    isStopped: () => stopped,
    logWarning: warning => warnings.push(warning),
  })
  return {
    orch,
    events,
    launched,
    appended,
    assistantSegments,
    order,
    warnings,
    stop: () => (stopped = true),
  }
}

function lastQueueItems(events: HostAgentStreamEvent[]): HostAgentQueueItem[] | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type === 'queue') return ev.items
  }
  return undefined
}

function expectBrokerError(fn: () => unknown, code: string, pattern?: RegExp): void {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(BrokerRequestError)
    expect((error as BrokerRequestError).code).toBe(code)
    if (pattern !== undefined) expect((error as Error).message).toMatch(pattern)
    return
  }
  throw new Error(`expected ${code} error`)
}

describe('HostAgentQueueOrchestrator', () => {
  it('空闲时 send 立即开始并返回 acceptedSeq', () => {
    const { orch, launched, appended } = setup()
    const res = orch.submit(scope, { text: '你好', delivery: 'queue', clientMessageId: 'c1' })
    expect(res).toMatchObject({ clientMessageId: 'c1', outcome: 'started', acceptedSeq: 1 })
    expect(launched).toEqual(['你好'])
    expect(appended).toEqual(['你好'])
  })

  it('运行中 queue 入队，不落 transcript，事件携带 queued 项', () => {
    const { orch, events, appended } = setup()
    orch.submit(scope, { text: '第一条', delivery: 'queue' })
    const res = orch.submit(scope, { text: '第二条', delivery: 'queue', clientMessageId: 'c2' })
    expect(res.outcome).toBe('queued')
    expect(res.acceptedSeq).toBeUndefined()
    expect(appended).toEqual(['第一条'])
    expect(lastQueueItems(events)).toEqual([
      { clientMessageId: 'c2', preview: '第二条', delivery: 'queue', state: 'queued', version: 1, actions: ['cancel', 'steer', 'replace'] },
    ])
  })

  it('活动 turn 为用户轮时 steer 挂起为插话（steered）', () => {
    const { orch, events } = setup()
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.turnEntered(scope, 'user')
    const res = orch.submit(scope, { text: '补充', delivery: 'steer', clientMessageId: 's1' })
    expect(res.outcome).toBe('steered')
    expect(lastQueueItems(events)?.[0]).toMatchObject({ delivery: 'steer', actions: ['cancel', 'replace'] })
  })

  it('活动 turn 为事件轮时 steer 自动转为排队，且 actions 不含 steer', () => {
    const { orch } = setup()
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.turnEntered(scope, 'event')
    const res = orch.submit(scope, { text: '插话', delivery: 'steer', clientMessageId: 's1' })
    expect(res.outcome).toBe('queued')
    expect(orch.snapshot(scope)[0]).toMatchObject({ delivery: 'queue', actions: ['cancel', 'replace'] })
  })

  it('尚未获得 turnLock（等待中）时 steer 自动转为排队', () => {
    const { orch } = setup()
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    const res = orch.submit(scope, { text: '插话', delivery: 'steer', clientMessageId: 's1' })
    expect(res.outcome).toBe('queued')
  })

  it('重复 clientMessageId 幂等返回已有项，不重复入队', () => {
    const { orch } = setup()
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.submit(scope, { text: '排队', delivery: 'queue', clientMessageId: 'dup' })
    const again = orch.submit(scope, { text: '排队', delivery: 'queue', clientMessageId: 'dup' })
    expect(again).toMatchObject({ clientMessageId: 'dup', outcome: 'queued' })
    expect(orch.snapshot(scope)).toHaveLength(1)
  })

  it('已 started 的 clientMessageId 重复提交仍返回首次结果且不执行第二次', () => {
    const { orch, launched, appended } = setup()
    const first = orch.submit(scope, { text: 'A', delivery: 'queue', clientMessageId: 'c1' })
    orch.turnFinished(scope, 'user', true)
    const again = orch.submit(scope, { text: 'B', delivery: 'queue', clientMessageId: 'c1' })
    expect(again).toMatchObject({ outcome: 'started', acceptedSeq: first.acceptedSeq })
    expect(launched).toEqual(['A'])
    expect(appended).toEqual(['A'])
  })

  it('已出队 / 已注入的 clientMessageId 重复提交仍返回首次结果', () => {
    const { orch, launched, appended, assistantSegments } = setup()
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.submit(scope, { text: '排队', delivery: 'queue', clientMessageId: 'q1' })
    orch.turnFinished(scope, 'user', true)
    expect(launched).toEqual(['开始', '排队'])
    const queuedAgain = orch.submit(scope, { text: '排队2', delivery: 'queue', clientMessageId: 'q1' })
    expect(queuedAgain).toMatchObject({ outcome: 'queued' })

    orch.turnEntered(scope, 'user')
    orch.submit(scope, { text: '插话', delivery: 'steer', clientMessageId: 's1' })
    const drained = orch.drainSteer(hostIdForScope(scope), { text: '段', toolCalls: [] })
    expect(drained.texts).toEqual(['【用户插话】插话'])
    const steeredAgain = orch.submit(scope, { text: '插话2', delivery: 'steer', clientMessageId: 's1' })
    expect(steeredAgain).toMatchObject({ outcome: 'steered' })
    expect(appended).toEqual(['开始', '排队', '插话'])
    expect(assistantSegments).toEqual([{ text: '段', toolCalls: [] }])
    expect(orch.snapshot(scope)).toEqual([])
  })

  it('已受理记录保持有界（128 条），最旧记录被淘汰后可重新执行', () => {
    const { orch, appended } = setup()
    for (let i = 0; i < 129; i += 1) {
      orch.submit(scope, { text: `t${i}`, delivery: 'queue', clientMessageId: `m${i}` })
      orch.turnFinished(scope, 'user', true)
    }
    expect(appended).toHaveLength(129)
    const again = orch.submit(scope, { text: 't0-again', delivery: 'queue', clientMessageId: 'm0' })
    expect(again).toMatchObject({ outcome: 'started', acceptedSeq: 130 })
    expect(appended).toHaveLength(130)
  })

  it('drainSteer 取出全部插话、落 transcript 并返回带前缀文本，排队项保留', () => {
    const { orch, appended, launched } = setup()
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.turnEntered(scope, 'user')
    orch.submit(scope, { text: 'A', delivery: 'steer', clientMessageId: 's1' })
    orch.submit(scope, { text: 'B', delivery: 'steer', clientMessageId: 's2' })
    orch.submit(scope, { text: 'C', delivery: 'queue', clientMessageId: 'q' })
    const hostId = hostIdForScope(scope)
    expect(orch.drainSteer(hostId).texts).toEqual(['【用户插话】A', '【用户插话】B'])
    expect(appended).toEqual(['开始', 'A', 'B'])
    expect(orch.snapshot(scope).map(i => i.clientMessageId)).toEqual(['q'])
    expect(launched).toEqual(['开始'])
  })

  it('drainSteer 先落当前分段 assistant 条目，再落插话 user 条目', () => {
    const { orch, assistantSegments, order } = setup()
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.turnEntered(scope, 'user')
    orch.submit(scope, { text: 'A', delivery: 'steer', clientMessageId: 's1' })
    const res = orch.drainSteer(hostIdForScope(scope), { text: '已生成', toolCalls: [] })
    expect(res).toEqual({ texts: ['【用户插话】A'], segmented: true })
    expect(assistantSegments).toEqual([{ text: '已生成', toolCalls: [] }])
    expect(order).toEqual(['user:开始', 'launch:开始', 'assistant:已生成', 'user:A'])
  })

  it('drainSteer 单次注入受字符预算限制，超出部分保留在队列', () => {
    const { orch } = setup()
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.turnEntered(scope, 'user')
    const big = 'x'.repeat(30_000)
    orch.submit(scope, { text: big, delivery: 'steer', clientMessageId: 's1' })
    orch.submit(scope, { text: big, delivery: 'steer', clientMessageId: 's2' })
    const res = orch.drainSteer(hostIdForScope(scope))
    expect(res.texts).toHaveLength(1)
    expect(orch.snapshot(scope).map(i => i.clientMessageId)).toEqual(['s2'])
  })

  it('drainSteer 落盘失败时保留该项与其后各项并暂停队列', () => {
    const { orch, assistantSegments, warnings, launched } = setup({
      failUserAppend: text => text === 'A',
    })
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.turnEntered(scope, 'user')
    orch.submit(scope, { text: 'A', delivery: 'steer', clientMessageId: 's1' })
    orch.submit(scope, { text: 'B', delivery: 'steer', clientMessageId: 's2' })
    const res = orch.drainSteer(hostIdForScope(scope), { text: '段', toolCalls: [] })
    expect(res).toEqual({ texts: [], segmented: true })
    expect(assistantSegments).toHaveLength(1)
    expect(orch.snapshot(scope).map(i => i.clientMessageId)).toEqual(['s1', 's2'])
    expect(warnings.some(w => w.includes('steer persist failed'))).toBe(true)

    // 轮次正常结束不应吞掉失败项：自动出队再次失败并保持暂停。
    orch.turnFinished(scope, 'user', true)
    expect(launched).toEqual(['开始'])
    expect(orch.snapshot(scope).map(i => i.clientMessageId)).toEqual(['s1', 's2'])
    expect(warnings.length).toBeGreaterThanOrEqual(2)
  })

  it('自动出队持久化失败时保留项并暂停，turnFinished 不抛错', () => {
    const { orch, appended, warnings } = setup({ failUserAppend: text => text === 'Q' })
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.submit(scope, { text: 'Q', delivery: 'queue', clientMessageId: 'q1' })
    expect(() => orch.turnFinished(scope, 'user', true)).not.toThrow()
    expect(appended).toEqual(['开始'])
    expect(orch.snapshot(scope).map(i => i.clientMessageId)).toEqual(['q1'])
    expect(warnings.some(w => w.includes('queue persist failed'))).toBe(true)
  })

  it('自动出队启动失败时把该项放回队首并暂停', () => {
    const { orch, launched, warnings } = setup({ failLaunch: text => text === 'Q' })
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.submit(scope, { text: 'Q', delivery: 'queue', clientMessageId: 'q1' })
    expect(() => orch.turnFinished(scope, 'user', true)).not.toThrow()
    expect(launched).toEqual(['开始'])
    expect(orch.snapshot(scope).map(i => i.clientMessageId)).toEqual(['q1'])
    expect(warnings.some(w => w.includes('queue launch failed'))).toBe(true)
  })

  it('turn 结束时未消费插话降级并移到队首，随后自动出队执行', () => {
    const { orch, launched } = setup()
    orch.submit(scope, { text: '开始', delivery: 'queue' })
    orch.turnEntered(scope, 'user')
    orch.submit(scope, { text: 'S', delivery: 'steer', clientMessageId: 's1' })
    orch.submit(scope, { text: 'Q', delivery: 'queue', clientMessageId: 'q1' })
    orch.turnFinished(scope, 'user', true)
    expect(launched).toEqual(['开始', 'S'])
    expect(orch.snapshot(scope).map(i => i.clientMessageId)).toEqual(['q1'])
  })

  it('用户轮中止（ok=false）后暂停自动消费，下一轮正常结束后恢复', () => {
    const { orch, launched } = setup()
    orch.submit(scope, { text: 'a', delivery: 'queue' })
    orch.turnEntered(scope, 'user')
    orch.submit(scope, { text: 'Q', delivery: 'queue', clientMessageId: 'q1' })
    orch.turnFinished(scope, 'user', false)
    expect(launched).toEqual(['a'])
    expect(orch.snapshot(scope)).toHaveLength(1)

    orch.turnStarted(scope)
    orch.turnEntered(scope, 'user')
    orch.turnFinished(scope, 'user', true)
    expect(launched).toEqual(['a', 'Q'])
    expect(orch.snapshot(scope)).toHaveLength(0)
  })

  it('事件轮结束（无论 ok）会取消暂停并出队', () => {
    const { orch, launched } = setup()
    orch.submit(scope, { text: 'a', delivery: 'queue' })
    orch.turnEntered(scope, 'user')
    orch.submit(scope, { text: 'Q', delivery: 'queue', clientMessageId: 'q1' })
    orch.turnFinished(scope, 'user', false)
    orch.turnStarted(scope)
    orch.turnEntered(scope, 'event')
    orch.turnFinished(scope, 'event', false)
    expect(launched).toEqual(['a', 'Q'])
  })

  it('活动 origin 出入轮次时重新 emit 队列快照，事件轮 actions 不含 steer', () => {
    const { orch, events } = setup()
    orch.submit(scope, { text: 'a', delivery: 'queue' })
    orch.submit(scope, { text: 'Q', delivery: 'queue', clientMessageId: 'q1' })
    const token = orch.turnEntered(scope, 'event')
    expect(lastQueueItems(events)?.[0]?.actions).toEqual(['cancel', 'replace'])
    const eventCount = events.filter(e => e.type === 'queue').length
    expect(eventCount).toBeGreaterThanOrEqual(1)
    orch.turnExited(scope, token)
    expect(lastQueueItems(events)?.[0]?.actions).toEqual(['cancel', 'steer', 'replace'])
  })

  it('旧轮 turnExited 的令牌不匹配时不会清掉新轮 activeOrigin', () => {
    const { orch } = setup()
    orch.submit(scope, { text: 'A', delivery: 'queue' })
    const tokenA = orch.turnEntered(scope, 'user')
    const tokenB = orch.turnEntered(scope, 'user')
    orch.turnExited(scope, tokenA)
    const res = orch.submit(scope, { text: 'S', delivery: 'steer', clientMessageId: 's1' })
    expect(res.outcome).toBe('steered')
    orch.turnExited(scope, tokenB)
  })

  it('queueEdit：版本冲突 CONFLICT、未知项 NOT_FOUND、text 校验 BAD_REQUEST，cancel 与 replace 生效', () => {
    const { orch } = setup()
    orch.submit(scope, { text: 'a', delivery: 'queue' })
    orch.submit(scope, { text: 'x', delivery: 'queue', clientMessageId: 'q1' })
    orch.submit(scope, { text: 'y', delivery: 'queue', clientMessageId: 'q2' })
    expectBrokerError(() => orch.queueEdit(scope, { clientMessageId: 'q1', version: 9, op: 'cancel' }), 'CONFLICT')
    expectBrokerError(() => orch.queueEdit(scope, { clientMessageId: 'zz', version: 1, op: 'cancel' }), 'NOT_FOUND')
    expectBrokerError(() => orch.queueEdit(scope, { clientMessageId: 'q1', version: 1, op: 'replace' }), 'BAD_REQUEST')
    expectBrokerError(() => orch.queueEdit(scope, { clientMessageId: 'q1', version: 1, op: 'cancel', text: 'x' }), 'BAD_REQUEST')

    const cancelled = orch.queueEdit(scope, { clientMessageId: 'q1', version: 1, op: 'cancel' })
    expect(cancelled.items.map(i => i.clientMessageId)).toEqual(['q2'])
    const replaced = orch.queueEdit(scope, { clientMessageId: 'q2', version: 1, op: 'replace', text: 'yy' })
    expect(replaced).toEqual({
      hostId: expect.any(String),
      items: [expect.objectContaining({ clientMessageId: 'q2', preview: 'yy', version: 2 })],
    })
    const long = orch.queueEdit(scope, { clientMessageId: 'q2', version: 2, op: 'replace', text: 'z'.repeat(600) })
    expect(long.items[0]?.actions).toEqual(['cancel', 'steer'])
  })

  it('queueEdit steer：空闲时出队立即开始新一轮并解除暂停；用户轮中改为插话；事件轮中报错', () => {
    const { orch, launched } = setup()
    orch.submit(scope, { text: 'a', delivery: 'queue' })
    orch.submit(scope, { text: 'Q', delivery: 'queue', clientMessageId: 'q1' })
    orch.turnEntered(scope, 'user')
    const steered = orch.queueEdit(scope, { clientMessageId: 'q1', version: 1, op: 'steer' })
    expect(steered.items[0]).toMatchObject({ clientMessageId: 'q1', delivery: 'steer', version: 2, actions: ['cancel', 'replace'] })

    orch.turnFinished(scope, 'user', false)
    expect(launched).toEqual(['a'])
    // turn 结束时 steer 被降级为排队项（version 再 +1）
    const resumed = orch.queueEdit(scope, { clientMessageId: 'q1', version: 3, op: 'steer' })
    expect(resumed.items).toEqual([])
    expect(launched).toEqual(['a', 'Q'])

    orch.submit(scope, { text: 'W', delivery: 'queue', clientMessageId: 'w1' })
    orch.turnEntered(scope, 'event')
    expectBrokerError(
      () => orch.queueEdit(scope, { clientMessageId: 'w1', version: 1, op: 'steer' }),
      'CONFLICT',
      /后台事件轮运行中暂不支持插话/,
    )
  })

  it('排队项上限 64：第 65 项以 CONFLICT 拒绝', () => {
    const { orch } = setup()
    orch.submit(scope, { text: 'a', delivery: 'queue' })
    for (let i = 0; i < 64; i += 1) {
      orch.submit(scope, { text: `t${i}`, delivery: 'queue', clientMessageId: `m${i}` })
    }
    expectBrokerError(
      () => orch.submit(scope, { text: 'overflow', delivery: 'queue', clientMessageId: 'overflow' }),
      'CONFLICT',
    )
  })

  it('clearAll 清空全部队列', () => {
    const { orch } = setup()
    orch.submit(scope, { text: 'a', delivery: 'queue' })
    orch.submit(scope, { text: 'Q', delivery: 'queue', clientMessageId: 'q1' })
    orch.clearAll()
    expect(orch.snapshot(scope)).toEqual([])
  })
})
