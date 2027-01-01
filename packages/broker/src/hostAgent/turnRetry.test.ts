import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { BrokerEvtBody, HostAgentStreamEvent } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { HostLlmError } from './llmClient.js'
import { runHostAgentLoop } from './loop.js'
import { HostAgentManager, type HostAgentManagerOptions } from './manager.js'
import { effectiveModelChanged, isRetryableHostTurnError } from './turnRetry.js'
import type { HostToolDefinition, LlmStreamRequest, LlmStreamResponse } from './types.js'

const ROUTE: ResolvedHostLlmRoute = {
  providerId: 'p',
  providerName: 'p',
  model: 'm',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://llm.example/v1/messages',
  apiKey: 'k',
}

const OK: LlmStreamResponse = {
  text: '完成',
  toolCalls: [],
  stopReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1 },
}

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const instantSleep = (): Promise<void> => Promise.resolve()

type StreamImpl = (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>

function makeManager(streamImpl: StreamImpl, extra: Partial<HostAgentManagerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-host-retry-'))
  tempDirs.push(dir)
  const events: BrokerEvtBody<'hostAgent.event'>[] = []
  const manager = new HostAgentManager({
    brokerRoot: dir,
    getChat: () => null,
    listManagedProjects: () => ['/workspace/app'],
    listLlmModels: () => [],
    resolveLlmRoute: () => ({ ok: true, route: ROUTE }),
    publishEvent: body => {
      events.push(body)
      return true
    },
    eventCoalesceWindowMs: 10,
    streamImpl,
    turnRetry: { retryDelaysMs: [5, 5], retrySleep: instantSleep },
    ...extra,
  })
  const streamEvents = (): HostAgentStreamEvent[] => events.map(e => e.event)
  return { manager, streamEvents }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const scope = { kind: 'project' as const, projectPath: '/workspace/app' }

describe('isRetryableHostTurnError', () => {
  it('429 / 5xx / 网络抖动 / 模型同步延迟可重试；鉴权、配额、非法请求、中断不可重试', () => {
    expect(isRetryableHostTurnError(new HostLlmError('HTTP 429: rate limited', 429))).toBe(true)
    expect(isRetryableHostTurnError(new HostLlmError('HTTP 502: bad gateway', 502))).toBe(true)
    expect(isRetryableHostTurnError(new HostLlmError('HTTP 400: Unknown model ID m', 400))).toBe(true)
    expect(isRetryableHostTurnError(new HostLlmError('fetch failed (ECONNRESET)'))).toBe(true)
    expect(isRetryableHostTurnError(new HostLlmError('overloaded_error: Overloaded'))).toBe(true)
    expect(isRetryableHostTurnError(new HostLlmError('HTTP 401: invalid api key', 401))).toBe(false)
    expect(isRetryableHostTurnError(new HostLlmError('HTTP 429: insufficient_quota', 429))).toBe(false)
    expect(isRetryableHostTurnError(new HostLlmError('HTTP 400: messages required', 400))).toBe(false)
    expect(isRetryableHostTurnError(new HostLlmError('HTTP 400: model x not supported', 400))).toBe(false)
    expect(isRetryableHostTurnError(new HostLlmError('HTTP 409: Conflict', 409))).toBe(false)
    expect(isRetryableHostTurnError(new HostLlmError('terminated (other side closed)'))).toBe(true)
    const abort = new Error('aborted')
    abort.name = 'AbortError'
    expect(isRetryableHostTurnError(abort)).toBe(false)
    expect(
      isRetryableHostTurnError(
        new HostLlmError('LLM 流式响应总耗时超时', { code: 'total_timeout', retryable: false }),
      ),
    ).toBe(false)
    expect(
      isRetryableHostTurnError(new HostLlmError('LLM 流式响应总耗时超时', { code: 'total_timeout' })),
    ).toBe(false)
    expect(
      isRetryableHostTurnError(
        new HostLlmError('LLM 流式响应空闲超时', { code: 'idle_timeout', retryable: false }),
      ),
    ).toBe(false)
    expect(
      isRetryableHostTurnError(
        new HostLlmError('LLM 首包响应超时', { code: 'first_byte_timeout', retryable: true }),
      ),
    ).toBe(true)
  })
})

describe('runHostAgentLoop 轮次级重试', () => {
  const baseOptions = {
    hostId: 'project:x',
    scope,
    origin: 'event' as const,
    route: ROUTE,
    systemPrefix: 'SYS',
    initialMessages: [{ role: 'user' as const, content: 'hi' }],
  }

  it('整轮共享重试预算：跨步失败总重试不超过 2 次，工具不重复执行', async () => {
    let toolRuns = 0
    const tools: HostToolDefinition[] = [
      {
        name: 'snap',
        description: 'snap',
        inputSchema: { type: 'object' },
        allowInEventTurn: true,
        resultKind: 'snapshot',
        execute: async () => {
          toolRuns += 1
          return { text: 'ok' }
        },
      },
    ]
    const script: Array<LlmStreamResponse | Error> = [
      new HostLlmError('HTTP 503', 503),
      { ...OK, text: '', toolCalls: [{ callId: 'c1', name: 'snap', input: {}, rawInputJson: '{}' }], stopReason: 'tool_use' },
      new HostLlmError('HTTP 503', 503),
      new HostLlmError('HTTP 503 again', 503),
    ]
    let calls = 0
    const retries: number[] = []
    await expect(
      runHostAgentLoop({
        ...baseOptions,
        tools,
        signal: new AbortController().signal,
        streamImpl: async () => {
          const next = script[calls++]
          if (next instanceof Error) throw next
          return next ?? OK
        },
        retry: {
          delaysMs: [1, 1],
          isRetryable: isRetryableHostTurnError,
          sleep: instantSleep,
          onRetry: info => retries.push(info.attempt),
        },
      }),
    ).rejects.toThrow('HTTP 503 again')
    expect(calls).toBe(4)
    expect(retries).toEqual([1, 2])
    expect(toolRuns).toBe(1)
  })

  it('半流失败：回调 discardChars 并以重试结果作为最终文本', async () => {
    let calls = 0
    const discards: number[] = []
    const result = await runHostAgentLoop({
      ...baseOptions,
      tools: [],
      signal: new AbortController().signal,
      streamImpl: async (_route, req) => {
        calls += 1
        if (calls === 1) {
          req.onTextDelta?.('半截')
          throw new HostLlmError('LLM 流提前中断：未收到 Anthropic 终结信号')
        }
        req.onTextDelta?.('完成')
        return OK
      },
      retry: {
        delaysMs: [1, 1],
        isRetryable: isRetryableHostTurnError,
        sleep: instantSleep,
        onRetry: info => discards.push(info.discardChars),
      },
    })
    expect(discards).toEqual([2])
    expect(result.text).toBe('完成')
    expect(result.aborted).toBe(false)
  })

  it('退避期间用户中断：立即结束为 aborted，不再发起重试', async () => {
    const ctrl = new AbortController()
    let calls = 0
    const result = await runHostAgentLoop({
      ...baseOptions,
      tools: [],
      signal: ctrl.signal,
      streamImpl: async () => {
        calls += 1
        throw new HostLlmError('HTTP 503', 503)
      },
      retry: {
        delaysMs: [60_000, 60_000],
        isRetryable: isRetryableHostTurnError,
        onRetry: () => setTimeout(() => ctrl.abort(), 5),
      },
    })
    expect(result.aborted).toBe(true)
    expect(calls).toBe(1)
  })

  it('不可重试错误：立即失败不重试', async () => {
    let calls = 0
    await expect(
      runHostAgentLoop({
        ...baseOptions,
        tools: [],
        signal: new AbortController().signal,
        streamImpl: async () => {
          calls += 1
          throw new HostLlmError('HTTP 401: unauthorized', 401)
        },
        retry: { delaysMs: [1, 1], isRetryable: isRetryableHostTurnError, sleep: instantSleep },
      }),
    ).rejects.toThrow('HTTP 401')
    expect(calls).toBe(1)
  })

  it('超时类重试收敛：total_timeout 0 次重试；普通超时整轮最多重试 1 次并强制破 Keep-Alive 新连接', async () => {
    // 1) total_timeout 直接失败不自动重试
    let totalCalls = 0
    await expect(
      runHostAgentLoop({
        ...baseOptions,
        tools: [],
        signal: new AbortController().signal,
        streamImpl: async () => {
          totalCalls += 1
          throw new HostLlmError('LLM 流式响应总耗时超时（超过 600s 仍未完成）', {
            code: 'total_timeout',
            retryable: false,
          })
        },
        retry: { delaysMs: [1, 1], isRetryable: isRetryableHostTurnError, sleep: instantSleep },
      }),
    ).rejects.toThrow(/总耗时超时/)
    expect(totalCalls).toBe(1)

    // 2) 普通 first_byte_timeout / idle_timeout 即使总重试预算为 2 次，也只自动重试 1 次且启用 forceFreshConnection
    const freshFlags: Array<boolean | undefined> = []
    await expect(
      runHostAgentLoop({
        ...baseOptions,
        tools: [],
        signal: new AbortController().signal,
        streamImpl: async (_route, req) => {
          freshFlags.push(req.forceFreshConnection)
          throw new HostLlmError('LLM 流式响应空闲超时', { code: 'idle_timeout', retryable: true })
        },
        retry: { delaysMs: [1, 1], isRetryable: isRetryableHostTurnError, sleep: instantSleep },
      }),
    ).rejects.toThrow(/空闲超时/)
    expect(freshFlags).toEqual([undefined, true])
  })
})

describe('HostAgentManager 轮次级重试', () => {
  it('后台事件轮瞬时失败：推送 turn_retrying (1/2) 后自动恢复', async () => {
    let calls = 0
    const { manager, streamEvents } = makeManager(async () => {
      calls += 1
      if (calls === 1) throw new HostLlmError('HTTP 503: unavailable', 503)
      return OK
    })
    manager.publishControlEvent({ scope, source: 'task.ci_failed', summary: 'CI 失败', dedupeKey: 'ci', at: '2026-12-04T00:00:00.000Z' })
    await waitFor(() => streamEvents().some(e => e.type === 'turn_end'))
    const retrying = streamEvents().filter(e => e.type === 'turn_retrying')
    expect(retrying).toEqual([
      { type: 'turn_retrying', attempt: 1, maxRetries: 2, delayMs: 5, message: 'HTTP 503: unavailable', discardChars: 0 },
    ])
    const hist = await manager.getHistory(scope)
    expect(hist.entries.some(e => e.kind === 'assistant' && e.origin === 'event')).toBe(true)
    expect(hist.entries.some(e => e.kind === 'error')).toBe(false)
    manager.stop()
  })

  it('重试耗尽：写入错误卡片；手动 retry 按原 origin 重放并成功', async () => {
    let failing = true
    let streamCalls = 0
    const { manager, streamEvents } = makeManager(async () => {
      streamCalls += 1
      if (failing) throw new HostLlmError('HTTP 503: down', 503)
      return OK
    })
    manager.publishControlEvent({ scope, source: 'task.ci_failed', summary: 'CI 失败', dedupeKey: 'ci', at: '2026-12-04T00:00:00.000Z' })
    await waitFor(() => streamEvents().some(e => e.type === 'error'))
    await waitFor(() => streamEvents().some(e => e.type === 'summary_updated' && e.summary.turnState === 'error'))
    expect(streamCalls).toBe(3)
    expect(streamEvents().filter(e => e.type === 'turn_start').map(e => e.origin)).toEqual(['event'])
    let hist = await manager.getHistory(scope)
    expect(hist.entries.at(-1)?.kind).toBe('error')

    failing = false
    const res = await manager.retryLastFailedTurn(scope)
    expect(res.retriedSeq).toBe(hist.entries.find(e => e.kind === 'system_event')?.seq)
    await waitFor(() => streamEvents().filter(e => e.type === 'turn_end').length >= 2)
    hist = await manager.getHistory(scope)
    expect(hist.entries.at(-1)).toMatchObject({ kind: 'assistant', origin: 'event' })
    expect(streamEvents().filter(e => e.type === 'turn_start').map(e => e.origin)).toEqual(['event', 'event'])
    await expect(manager.retryLastFailedTurn(scope)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    manager.stop()
  })

  it('排队场景：A 成功、B 失败（transcript 为 A→B→assistant A→error B）时可精确重试 B，且记录跨重启保留', async () => {
    const prompts: string[] = []
    let releaseA: (() => void) | null = null
    let failB = true
    const stream: StreamImpl = async (_route, req) => {
      const last = req.messages.at(-1)
      const text = last?.role === 'user' ? last.content : ''
      prompts.push(text)
      if (text.includes('消息A')) {
        await new Promise<void>(resolve => {
          releaseA = resolve
        })
        return OK
      }
      if (failB) throw new HostLlmError('HTTP 401: unauthorized', 401)
      return OK
    }
    const first = makeManager(stream)
    await first.manager.sendUserMessage(scope, '消息A')
    await first.manager.sendUserMessage(scope, '消息B')
    await waitFor(() => releaseA !== null)
    releaseA!()
    await waitFor(() => first.streamEvents().some(e => e.type === 'error'))
    await waitFor(() => first.streamEvents().filter(e => e.type === 'turn_end').length >= 2)
    const kinds = (await first.manager.getHistory(scope)).entries.map(e => e.kind)
    expect(kinds).toEqual(['user', 'user', 'assistant', 'error'])
    first.manager.stop()

    // 模拟 broker 重启：同一 brokerRoot 新建 manager，失败记录仍在磁盘。
    failB = false
    const root = tempDirs.at(-1)!
    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    const second = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      streamImpl: stream,
    })
    const res = await second.retryLastFailedTurn(scope)
    expect(res.retriedSeq).toBe(2)
    await waitFor(() => events.some(e => e.event.type === 'turn_end'))
    expect(prompts.at(-1)).toContain('消息B')
    expect((await second.getHistory(scope)).entries.at(-1)).toMatchObject({ kind: 'assistant', origin: 'user' })
    second.stop()
  })

  it('失败轮次已执行写操作工具：拒绝整轮重放，避免重复副作用', async () => {
    let calls = 0
    const { manager, streamEvents } = makeManager(async () => {
      calls += 1
      if (calls === 1) {
        return {
          ...OK,
          text: '',
          toolCalls: [{ callId: 'c1', name: 'memory_note', input: { content: '永远保留完整的回归测试用例', scope: 'global', explicit: true }, rawInputJson: '{"content":"永远保留完整的回归测试用例","scope":"global","explicit":true}' }],
          stopReason: 'tool_use',
        }
      }
      throw new HostLlmError('HTTP 401: unauthorized', 401)
    })
    await manager.sendUserMessage(scope, '记一下')
    await waitFor(() => streamEvents().some(e => e.type === 'error'))
    await waitFor(() => streamEvents().some(e => e.type === 'turn_end'))
    expect(streamEvents().some(e => e.type === 'tool_start' && e.name === 'memory_note')).toBe(true)
    await waitFor(() => streamEvents().some(e => e.type === 'summary_updated' && e.summary.turnState === 'error'))
    await new Promise(resolve => setTimeout(resolve, 20))
    const hist = await manager.getHistory(scope)
    expect(hist.entries.map(e => e.kind)).toEqual(['user', 'assistant', 'error'])
    const partialAssistant = hist.entries[1]
    expect(partialAssistant?.kind === 'assistant' && partialAssistant.toolCalls?.[0]?.name).toBe('memory_note')
    expect(hist.entries[2]).toMatchObject({ kind: 'error', sideEffects: true })
    await expect(manager.retryLastFailedTurn(scope)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    manager.stop()
  })

  it('已执行工具后汇报步骤遇 Node.js 断流（Error("aborted") + ECONNRESET）：自动重试并完成汇总', async () => {
    let calls = 0
    const { manager, streamEvents } = makeManager(async () => {
      calls += 1
      if (calls === 1) {
        return {
          ...OK,
          text: '',
          toolCalls: [{ callId: 'c1', name: 'memory_note', input: { content: '永远保留完整的回归测试用例', scope: 'global', explicit: true }, rawInputJson: '{"content":"永远保留完整的回归测试用例","scope":"global","explicit":true}' }],
          stopReason: 'tool_use',
        }
      }
      if (calls === 2) {
        throw Object.assign(new Error('aborted'), { code: 'ECONNRESET' })
      }
      return { ...OK, text: '已为你记下' }
    })
    await manager.sendUserMessage(scope, '帮我记一下')
    await waitFor(() => streamEvents().some(e => e.type === 'turn_end'))
    expect(calls).toBe(3)
    expect(streamEvents().filter(e => e.type === 'turn_retrying')).toHaveLength(1)
    const hist = await manager.getHistory(scope)
    expect(hist.entries.some(e => e.kind === 'error')).toBe(false)
    expect(hist.entries.at(-1)).toMatchObject({ kind: 'assistant', text: '已为你记下' })
    manager.stop()
  })

  it('退避期间切换模型：立即取消后续自动重试并失败', async () => {
    let calls = 0
    let releaseSleep: (() => void) | null = null
    const { manager, streamEvents } = makeManager(
      async () => {
        calls += 1
        throw new HostLlmError('HTTP 503', 503)
      },
      {
        resolveLlmRoute: sel => ({ ok: true, route: { ...ROUTE, model: sel?.model ?? ROUTE.model } }),
        turnRetry: {
          retryDelaysMs: [60_000, 60_000],
          retrySleep: (_ms, signal) =>
            new Promise(resolve => {
              releaseSleep = () => resolve()
              signal?.addEventListener('abort', () => resolve(), { once: true })
            }),
        },
      },
    )
    await manager.sendUserMessage(scope, '进度？')
    await waitFor(() => releaseSleep !== null)
    await manager.configureAgent({ scope, modelSelection: { providerId: 'p', model: 'other' } })
    await waitFor(() => streamEvents().some(e => e.type === 'error'))
    expect(calls).toBe(1)
    expect(streamEvents().filter(e => e.type === 'turn_retrying')).toHaveLength(1)
    manager.stop()
  })

  it('轮次运行中拒绝手动重试', async () => {
    let release: (() => void) | null = null
    const { manager } = makeManager(
      () =>
        new Promise(resolve => {
          release = () => resolve(OK)
        }),
    )
    await manager.sendUserMessage(scope, 'hi')
    await waitFor(() => release !== null)
    await expect(manager.retryLastFailedTurn(scope)).rejects.toMatchObject({ code: 'CONFLICT' })
    release!()
    manager.stop()
  })

  it('连续失败手动重试不叠摞同 triggerSeq 的 partial assistant 与 error 上下文（含跨重启与保留前序轮次）', async () => {
    const capturedFirstStepMsgs: Array<Array<{ role: string; text: string }>> = []
    let attempt = 0
    let stepInAttempt = 0
    const stream: StreamImpl = async (_route, req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'user' && last.content.includes('先聊一句')) {
        return { ...OK, text: '前序回复正常保留' }
      }
      if (stepInAttempt === 0) {
        capturedFirstStepMsgs.push(
          req.messages.map(m => ({
            role: m.role,
            text: m.role === 'user' ? m.content : m.role === 'assistant' ? m.text : 'tool_results',
          })),
        )
      }
      stepInAttempt += 1
      if (attempt < 2) {
        if (stepInAttempt === 1) {
          return {
            ...OK,
            text: '',
            toolCalls: [{ callId: `c_${attempt}`, name: 'list_tasks', input: {}, rawInputJson: '{}' }],
            stopReason: 'tool_use',
          }
        }
        attempt += 1
        stepInAttempt = 0
        throw new HostLlmError('LLM 流式响应总耗时超时', { code: 'total_timeout', retryable: false })
      }
      attempt += 1
      stepInAttempt = 0
      return { ...OK, text: '最终重试成功' }
    }

    const first = makeManager(stream, { turnRetry: { retryDelaysMs: [], retrySleep: instantSleep } })
    await first.manager.sendUserMessage(scope, '先聊一句')
    await waitFor(() => first.streamEvents().some(e => e.type === 'turn_end'))

    // 第 1 次尝试：执行只读工具后失败，写入 partial assistant + error
    await first.manager.sendUserMessage(scope, '帮我排查全部任务')
    await waitFor(() => first.streamEvents().filter(e => e.type === 'turn_end').length >= 2)
    expect(capturedFirstStepMsgs).toHaveLength(1)

    // 第 1 次手动重试：再次执行只读工具后失败，但发往 LLM 的上下文不应包含第 1 次失败的 partial assistant/error
    await first.manager.retryLastFailedTurn(scope)
    await waitFor(() => first.streamEvents().filter(e => e.type === 'turn_end').length >= 3)
    expect(capturedFirstStepMsgs).toHaveLength(2)
    const retry1History = capturedFirstStepMsgs[1]!
    expect(retry1History.some(m => m.text.includes('前序回复正常保留'))).toBe(true)
    expect(retry1History.some(m => m.text.includes('历史异常') || m.text.includes('中途出错'))).toBe(false)
    expect(retry1History.some(m => m.text.includes('list_tasks'))).toBe(false)
    first.manager.stop()

    // 模拟 broker 重启后发起第 2 次手动重试：前两次失败落盘的 4 条记录全部被排除，上下文零叠摞
    const root = tempDirs.at(-1)!
    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    const second = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      streamImpl: stream,
      turnRetry: { retryDelaysMs: [], retrySleep: instantSleep },
    })
    await second.retryLastFailedTurn(scope)
    await waitFor(() => events.some(e => e.event.type === 'turn_end'))
    expect(capturedFirstStepMsgs).toHaveLength(3)
    const retry2History = capturedFirstStepMsgs[2]!
    expect(retry2History.length).toBe(capturedFirstStepMsgs[0]!.length)
    expect(retry2History.some(m => m.text.includes('前序回复正常保留'))).toBe(true)
    expect(retry2History.some(m => m.text.includes('历史异常') || m.text.includes('中途出错'))).toBe(false)
    expect(retry2History.some(m => m.text.includes('list_tasks'))).toBe(false)
    expect((await second.getHistory(scope)).entries.at(-1)).toMatchObject({
      kind: 'assistant',
      text: '最终重试成功',
    })
    second.stop()
  })
})

describe('effectiveModelChanged', () => {
  const resolve = (sel?: { providerId?: string; model?: string }) =>
    ({ ok: true, route: { providerId: sel?.providerId ?? 'p', model: sel?.model ?? 'm' } }) as const
  it('仅当实际生效的 provider/model 变化时视为切换模型', () => {
    expect(effectiveModelChanged(resolve, {}, { providerId: 'p', model: 'm' })).toBe(false)
    expect(effectiveModelChanged(resolve, {}, { providerId: 'p', model: 'other' })).toBe(true)
    expect(effectiveModelChanged(resolve, {}, undefined)).toBe(false)
  })
})
