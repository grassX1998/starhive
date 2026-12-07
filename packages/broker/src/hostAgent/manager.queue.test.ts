import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HostAgentScope } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { HostAgentManager } from './manager.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-host-queue-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-magpie',
}

const PROJECT: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-a' }
const USAGE = { inputTokens: 10, outputTokens: 5 }

function endTurn(text: string): LlmStreamResponse {
  return { text, toolCalls: [], stopReason: 'end_turn', usage: USAGE }
}

function toolTurn(name: string): LlmStreamResponse {
  return {
    text: '',
    toolCalls: [{ callId: 'c1', name, input: {}, rawInputJson: '{}' }],
    stopReason: 'tool_use',
    usage: USAGE,
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(r => {
    resolve = r
  })
  return { promise, resolve }
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时')
    await new Promise(r => setTimeout(r, 5))
  }
}

function makeManager(
  streamImpl: (req: LlmStreamRequest) => Promise<LlmStreamResponse>,
  eventCoalesceWindowMs?: number,
): HostAgentManager {
  return new HostAgentManager({
    brokerRoot: makeRoot(),
    getChat: () => null,
    listManagedProjects: () => ['/workspace/app-a'],
    listLlmModels: () => [],
    resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
    publishEvent: () => true,
    ...(eventCoalesceWindowMs !== undefined ? { eventCoalesceWindowMs } : {}),
    streamImpl: async (_route, req) => streamImpl(req),
  })
}

describe('HostAgentManager queue & steer (hostAgent.queue.v1)', () => {
  it('运行中 queue 入队、不落 transcript，正常结束后自动出队执行；subscribe 返回队列快照', async () => {
    const gate = deferred()
    const calls: string[] = []
    const manager = makeManager(async req => {
      calls.push(JSON.stringify(req.messages))
      if (calls.length === 1) {
        await gate.promise
        return endTurn('第一轮完成')
      }
      return endTurn('第二轮完成')
    })

    const first = await manager.dispatch('hostAgent.send', {
      scope: PROJECT,
      text: '第一条',
      delivery: 'queue',
      clientMessageId: 'm1',
    })
    expect(first).toMatchObject({ outcome: 'started' })
    await waitFor(() => calls.length === 1)

    const second = await manager.dispatch('hostAgent.send', {
      scope: PROJECT,
      text: '第二条',
      delivery: 'queue',
      clientMessageId: 'm2',
    })
    expect(second).toMatchObject({ outcome: 'queued', clientMessageId: 'm2' })
    expect((second as { acceptedSeq?: number }).acceptedSeq).toBeUndefined()

    const sub = await manager.subscribeAgent(PROJECT)
    expect(sub.queue?.map(i => i.clientMessageId)).toEqual(['m2'])
    const before = await manager.getHistory(PROJECT)
    expect(before.entries.some(e => e.kind === 'user' && e.text === '第二条')).toBe(false)

    gate.resolve()
    await waitFor(() => calls.length === 2)
    expect(calls[1]).toContain('第二条')
    const after = await manager.getHistory(PROJECT)
    expect(after.entries.some(e => e.kind === 'user' && e.text === '第二条')).toBe(true)
    manager.stop()
  })

  it('运行中 steer 注入同一轮下一次模型调用，并把原文落入 transcript', async () => {
    const gate = deferred()
    const calls: string[] = []
    const manager = makeManager(async req => {
      calls.push(JSON.stringify(req.messages))
      if (calls.length === 1) {
        await gate.promise
        return toolTurn('noop_tool')
      }
      return endTurn('已处理插话')
    })

    await manager.dispatch('hostAgent.send', {
      scope: PROJECT,
      text: '开始任务',
      delivery: 'queue',
      clientMessageId: 'm1',
    })
    await waitFor(() => calls.length === 1)

    const steer = await manager.dispatch('hostAgent.send', {
      scope: PROJECT,
      text: '补充：只改 README',
      delivery: 'steer',
      clientMessageId: 's1',
    })
    expect(steer).toMatchObject({ outcome: 'steered' })

    gate.resolve()
    await waitFor(() => calls.length === 2)
    expect(calls[1]).toContain('【用户插话】补充：只改 README')
    const hist = await manager.getHistory(PROJECT)
    expect(hist.entries.some(e => e.kind === 'user' && e.text === '补充：只改 README')).toBe(true)
    // 插话前已产生的助手输出先落一条分段条目，再落插话 user 条目，最后落尾段。
    expect(
      hist.entries.map(e =>
        e.kind === 'user' ? `user:${e.text}` : e.kind === 'assistant' ? `assistant:${e.text}` : e.kind,
      ),
    ).toEqual([
      'user:开始任务',
      'assistant:',
      'user:补充：只改 README',
      'assistant:已处理插话',
    ])
    manager.stop()
  })

  it('后台事件轮运行中 steer 自动转为排队，事件轮结束后作为用户轮执行', async () => {
    const gate = deferred()
    const calls: string[] = []
    const manager = makeManager(async req => {
      calls.push(JSON.stringify(req.messages))
      if (calls.length === 1) {
        await gate.promise
        return endTurn('事件汇报')
      }
      return endTurn('用户轮完成')
    }, 20)

    manager.publishControlEvent({
      scope: PROJECT,
      source: 'task.ci_failed',
      summary: 'CI 失败 #1',
      dedupeKey: 'ci:1',
      at: '2026-12-02T03:00:00.000Z',
    })
    await waitFor(() => calls.length === 1)

    const res = await manager.dispatch('hostAgent.send', {
      scope: PROJECT,
      text: '插话内容',
      delivery: 'steer',
      clientMessageId: 's1',
    })
    expect(res).toMatchObject({ outcome: 'queued' })

    gate.resolve()
    await waitFor(() => calls.length === 2)
    expect(calls[1]).toContain('插话内容')
    expect(calls[1]).not.toContain('【用户插话】')
    manager.stop()
  })

  it('用户轮中止后暂停自动消费；下一轮正常结束后恢复并出队', async () => {
    const calls: string[] = []
    const manager = makeManager(req => {
      calls.push(JSON.stringify(req.messages))
      if (calls.length === 1) {
        return new Promise<LlmStreamResponse>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted by test')))
        })
      }
      return Promise.resolve(endTurn(`第${calls.length}轮`))
    })

    await manager.dispatch('hostAgent.send', {
      scope: PROJECT,
      text: '排队前的轮次',
      delivery: 'queue',
      clientMessageId: 'm-a',
    })
    await waitFor(() => calls.length === 1)
    await manager.dispatch('hostAgent.send', {
      scope: PROJECT,
      text: '排队B',
      delivery: 'queue',
      clientMessageId: 'm-b',
    })
    manager.abortTurn(PROJECT)
    await new Promise(r => setTimeout(r, 80))
    expect(calls).toHaveLength(1)
    expect((await manager.subscribeAgent(PROJECT)).queue?.map(i => i.clientMessageId)).toEqual(['m-b'])

    await manager.dispatch('hostAgent.send', { scope: PROJECT, text: '普通发送' })
    await waitFor(() => calls.length === 3)
    expect(calls[2]).toContain('排队B')
    expect((await manager.subscribeAgent(PROJECT)).queue).toEqual([])
    manager.stop()
  })

  it('send 仅带 clientMessageId 不带 delivery 时返回 BAD_REQUEST', async () => {
    const manager = makeManager(async () => endTurn('不应执行'))
    await expect(
      manager.dispatch('hostAgent.send', {
        scope: PROJECT,
        text: '缺少 delivery',
        clientMessageId: 'c1',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    manager.stop()
  })

  it('锁交接后 activeOrigin 不被上一轮清掉：等待中的用户轮运行时可 steer', async () => {
    const firstGate = deferred()
    const secondGate = deferred()
    const calls: string[] = []
    const manager = makeManager(async req => {
      calls.push(JSON.stringify(req.messages))
      if (calls.length === 1) {
        await firstGate.promise
        return endTurn('第一轮完成')
      }
      if (calls.length === 2) {
        await secondGate.promise
        return endTurn('第二轮完成')
      }
      return endTurn(`第${calls.length}轮`)
    })

    await manager.dispatch('hostAgent.send', {
      scope: PROJECT,
      text: '第一轮',
      delivery: 'queue',
      clientMessageId: 'a1',
    })
    await waitFor(() => calls.length === 1)

    const waiting = manager.sendUserMessageAndWait(PROJECT, '等待锁的第二轮')
    await new Promise(r => setTimeout(r, 10))

    firstGate.resolve()
    await waitFor(() => calls.length === 2)
    // 让上一轮在锁外的收尾（turnFinished）先执行完。
    await new Promise(r => setTimeout(r, 20))

    const steer = await manager.dispatch('hostAgent.send', {
      scope: PROJECT,
      text: '第二轮运行中的插话',
      delivery: 'steer',
      clientMessageId: 's1',
    })
    expect(steer).toMatchObject({ outcome: 'steered', clientMessageId: 's1' })

    secondGate.resolve()
    await waiting
    manager.stop()
  })

  it('loop 返回后信号已中止时统一按中止收尾（ok=false）', async () => {
    const manager = makeManager(async () => {
      manager.abortTurn(PROJECT)
      return endTurn('这一轮随后被中止')
    })
    const res = await manager.sendUserMessageAndWait(PROJECT, '中止测试')
    expect(res.ok).toBe(false)
    manager.stop()
  })
})
