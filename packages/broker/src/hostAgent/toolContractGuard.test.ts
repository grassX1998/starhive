import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { BrokerEvtBody, HostAgentStreamEvent } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { HostLlmError, streamHostLlm } from './llmClient.js'
import { runHostAgentLoop } from './loop.js'
import { HostAgentManager } from './manager.js'
import { hostDirNameForId } from './store.js'
import { DEVICE_HOST_ID } from './storeHelpers.js'
import { detectMissingControlToolsDegradation } from './toolContractGuard.js'
import { isRetryableHostTurnError } from './turnRetry.js'
import type { HostToolDefinition, LlmStreamRequest, LlmStreamResponse } from './types.js'

const ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-key',
}

const SCOPE = { kind: 'project' as const, projectPath: '/workspace/app' }
const instantSleep = (): Promise<void> => Promise.resolve()

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function createSpyLogger(): { logger: Logger; warns: string[] } {
  const warns: string[] = []
  return {
    warns,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((msg: string) => {
        warns.push(msg)
      }),
      error: vi.fn(),
    },
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('detectMissingControlToolsDegradation', () => {
  it.each([
    [
      '中文自述未挂载 Starhive 控制面工具',
      {
        text: '当前会话未挂载 Starhive 控制面工具（缺少 `get_task_detail`、`set_task_confirmation_state`、`archive_task` 等接口），暂时无法查询或更新任务状态。',
        origin: 'event' as const,
      },
    ],
    [
      '中文自述缺少具体核心工具名且受阻',
      {
        text: '抱歉，目前缺少 `get_task_detail` 与 `list_tasks` 工具，无法查看任务详情。',
        origin: 'user' as const,
      },
    ],
    [
      '英文自述 tools are missing from the current environment declarations',
      {
        text: 'The required tools are missing from the current environment declarations, so I cannot inspect or update the task.',
        origin: 'event' as const,
      },
    ],
    [
      '英文自述 control-plane tools are unavailable',
      {
        text: 'Starhive control-plane tools are unavailable in this session, so I cannot execute archive_task.',
        origin: 'user' as const,
      },
    ],
    [
      '英文自述 cannot access control-plane tools',
      {
        text: "I don't have access to the Starhive control-plane tools right now.",
        origin: 'event' as const,
      },
    ],
    [
      'reasoning 中自述缺少控制面工具',
      {
        text: '暂时无法处理该事件，请稍后再试。',
        reasoning: '当前环境未挂载 Starhive 控制面工具，无法调用 get_task_detail 核实状态。',
        origin: 'event' as const,
      },
    ],
  ])('命中高置信度工具缺失自述：%s', (_label, sample) => {
    const hit = detectMissingControlToolsDegradation({
      sentToolsCount: 12,
      step: 1,
      returnedToolCallsCount: 0,
      text: sample.text,
      ...('reasoning' in sample && sample.reasoning !== undefined ? { reasoning: sample.reasoning } : {}),
      origin: sample.origin,
      sentToolNames: ['list_tasks', 'get_task_detail', 'archive_task'],
    })
    expect(hit).not.toBeNull()
  })

  it.each([
    ['普通纯文本回复', '已收到，当前所有任务均已归档，暂无待处理事项。', 'user' as const],
    ['事件轮正常汇报', '该 CI 失败事件已知悉，暂无需进一步操作。', 'event' as const],
    [
      '讨论排查丢失控制面工具 Bug 修复方案',
      '关于排查丢失控制面工具 Bug 的修复方案：当上游网关静默丢弃 tools 后，模型会自述「当前会话未挂载 Starhive 控制面工具（缺少 `get_task_detail`、`archive_task`）」，我们可以在 loop.ts 增加哨兵检测并触发退避重试。',
      'user' as const,
    ],
    [
      '英文讨论 sentinel 与单元测试样例',
      'We should add a unit test for `tools are missing from the current environment declarations` so the sentinel retries without false positives.',
      'user' as const,
    ],
    [
      '代码块中引用报错样例',
      '以下是常见的日志示例：\n```text\n当前会话未挂载 Starhive 控制面工具（缺少 get_task_detail）\n```\n请确认是否需要补充监控。',
      'user' as const,
    ],
    [
      '正常讨论代码中的工具名',
      '我检查了 tools.ts，`get_task_detail` 和 `archive_task` 的 schema 定义都是完整的。',
      'user' as const,
    ],
  ])('绝不误触发正常回复或技术讨论：%s', (_label, text, origin) => {
    const hit = detectMissingControlToolsDegradation({
      sentToolsCount: 12,
      step: 1,
      returnedToolCallsCount: 0,
      text,
      origin,
      sentToolNames: ['list_tasks', 'get_task_detail', 'archive_task'],
    })
    expect(hit).toBeNull()
  })

  it('不满足前置条件（sentToolsCount=0 / step>1 / returnedToolCallsCount>0）时不触发', () => {
    const blockedText =
      '当前会话未挂载 Starhive 控制面工具（缺少 `get_task_detail`），无法查看任务详情。'
    expect(
      detectMissingControlToolsDegradation({
        sentToolsCount: 0,
        step: 1,
        returnedToolCallsCount: 0,
        text: blockedText,
      }),
    ).toBeNull()
    expect(
      detectMissingControlToolsDegradation({
        sentToolsCount: 8,
        step: 2,
        returnedToolCallsCount: 0,
        text: blockedText,
      }),
    ).toBeNull()
    expect(
      detectMissingControlToolsDegradation({
        sentToolsCount: 8,
        step: 1,
        returnedToolCallsCount: 1,
        text: blockedText,
      }),
    ).toBeNull()
  })
})

describe('HostLlmError retryable 标记与工具契约观测', () => {
  it('isRetryableHostTurnError 尊重显式 retryable 标记', () => {
    expect(
      isRetryableHostTurnError(
        new HostLlmError('upstream_missing_tools', {
          retryable: true,
          code: 'upstream_missing_tools',
        }),
      ),
    ).toBe(true)
    expect(
      isRetryableHostTurnError(new HostLlmError('permanent error', { retryable: false })),
    ).toBe(false)
  })

  it('命中工具缺失自述时自动退避重试，恢复后正常执行 toolCalls 且不残留受阻文本', async () => {
    const { logger, warns } = createSpyLogger()
    let llmCalls = 0
    let toolRuns = 0
    const retryEvents: Array<{ attempt: number; discardChars: number }> = []
    const blockedReply =
      '当前会话未挂载 Starhive 控制面工具（缺少 `get_task_detail`、`set_task_confirmation_state`、`archive_task` 等接口），无法查询任务详情。'

    const tools: HostToolDefinition[] = [
      {
        name: 'get_task_detail',
        description: 'get task detail',
        inputSchema: { type: 'object' },
        allowInEventTurn: true,
        resultKind: 'detail',
        execute: async () => {
          toolRuns += 1
          return { text: '{"status":"ok"}' }
        },
      },
    ]

    const result = await runHostAgentLoop({
      hostId: DEVICE_HOST_ID,
      scope: SCOPE,
      origin: 'event',
      route: ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '[Event] task.done' }],
      tools,
      signal: new AbortController().signal,
      logger,
      streamImpl: async (_route, req) => {
        llmCalls += 1
        if (llmCalls === 1) {
          req.onTextDelta?.(blockedReply)
          return {
            text: blockedReply,
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 300, outputTokens: 40, cacheReadTokens: 0 },
          }
        }
        if (llmCalls === 2) {
          return {
            text: '',
            toolCalls: [{ callId: 'c1', name: 'get_task_detail', input: {}, rawInputJson: '{}' }],
            stopReason: 'tool_use',
            usage: { inputTokens: 320, outputTokens: 20, cacheReadTokens: 200 },
          }
        }
        return {
          text: '已核实任务详情并完成汇报。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 400, outputTokens: 25, cacheReadTokens: 300 },
        }
      },
      retry: {
        delaysMs: [5, 10],
        isRetryable: isRetryableHostTurnError,
        sleep: instantSleep,
        onRetry: info => retryEvents.push({ attempt: info.attempt, discardChars: info.discardChars }),
      },
    })

    expect(llmCalls).toBe(3)
    expect(toolRuns).toBe(1)
    expect(retryEvents).toEqual([{ attempt: 1, discardChars: blockedReply.length }])
    expect(result.text).toBe('已核实任务详情并完成汇报。')
    expect(result.text).not.toContain('未挂载')
    expect(
      warns.some(
        msg =>
          msg.includes('"reason":"upstream_missing_tools"') &&
          msg.includes('"providerId":"magpie"') &&
          msg.includes('"sentToolsCount":1') &&
          msg.includes('"returnedToolCallsCount":0'),
      ),
    ).toBe(true)
  })

  it('event 轮次 sentToolsCount > 0 && toolCalls === 0 && cacheReadTokens === 0 输出结构化诊断告警', async () => {
    const { logger, warns } = createSpyLogger()
    const tools: HostToolDefinition[] = [
      {
        name: 'list_tasks',
        description: 'list',
        inputSchema: { type: 'object' },
        allowInEventTurn: true,
        resultKind: 'snapshot',
        execute: async () => ({ text: '[]' }),
      },
    ]

    await runHostAgentLoop({
      hostId: DEVICE_HOST_ID,
      scope: SCOPE,
      origin: 'event',
      route: ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '[Event] task.done' }],
      tools,
      signal: new AbortController().signal,
      logger,
      streamImpl: async () => ({
        text: '已收到事件，暂无需调用工具。',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 200, outputTokens: 15, cacheReadTokens: 0 },
      }),
    })

    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('"providerId":"magpie"')
    expect(warns[0]).toContain('"model":"group/main"')
    expect(warns[0]).toContain('"protocol":"anthropic-messages"')
    expect(warns[0]).toContain('"origin":"event"')
    expect(warns[0]).toContain('"sentToolsCount":1')
    expect(warns[0]).toContain('"returnedToolCallsCount":0')
    expect(warns[0]).toContain('"cacheReadTokens":0')
    expect(warns[0]).toContain('"stopReason":"end_turn"')
  })

  it('streamHostLlm 在 HTTP 异常路径输出结构化工具契约诊断日志', async () => {
    const { logger, warns } = createSpyLogger()
    const fakeFetch = vi.fn(async () => new Response('bad gateway', { status: 502 }))

    await expect(
      streamHostLlm(
        ROUTE,
        {
          systemPrefix: 'SYS',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ name: 'list_tasks', description: 'list', inputSchema: { type: 'object' } }],
          origin: 'event',
          logger,
        },
        fakeFetch as unknown as typeof fetch,
      ),
    ).rejects.toThrow('HTTP 502')

    expect(
      warns.some(
        msg =>
          msg.includes('"reason":"llm_stream_error"') &&
          msg.includes('"providerId":"magpie"') &&
          msg.includes('"protocol":"anthropic-messages"') &&
          msg.includes('"sentToolsCount":1'),
      ),
    ).toBe(true)
  })
})

describe('HostAgentManager 重试耗尽落盘与防污染', () => {
  it('重试耗尽仍命中工具缺失特征时写入 error 与 failed-turn.json，不污染正常 assistant 历史', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-missing-tools-'))
    tempDirs.push(dir)
    const { logger, warns } = createSpyLogger()
    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    let calls = 0

    const streamImpl = async (
      _route: ResolvedHostLlmRoute,
      req: LlmStreamRequest,
    ): Promise<LlmStreamResponse> => {
      calls += 1
      const blocked =
        '当前会话未挂载 Starhive 控制面工具（缺少 `get_task_detail`、`archive_task`），无法处理该后台事件。'
      req.onTextDelta?.(blocked)
      return {
        text: blocked,
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 0 },
      }
    }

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
      logger,
    })

    const streamEvents = (): HostAgentStreamEvent[] => events.map(e => e.event)
    manager.publishControlEvent({
      scope: SCOPE,
      source: 'task.ci_failed',
      summary: 'CI 失败',
      dedupeKey: 'ci-missing-tools',
      at: '2026-12-15T00:00:00.000Z',
    })

    await waitFor(() =>
      streamEvents().some(e => e.type === 'summary_updated' && e.summary.turnState === 'error'),
    )

    // 首次 + 2 次退避重试 = 3 次调用
    expect(calls).toBe(3)
    expect(streamEvents().filter(e => e.type === 'turn_retrying')).toHaveLength(2)

    const hist = await manager.getHistory(SCOPE)
    expect(hist.entries.some(e => e.kind === 'assistant')).toBe(false)
    const lastEntry = hist.entries.at(-1)
    expect(lastEntry?.kind).toBe('error')
    if (lastEntry?.kind === 'error') {
      expect(lastEntry.message).toContain('upstream_missing_tools')
    }

    const failedTurnPath = join(
      dir,
      'state',
      'host-agents',
      hostDirNameForId(DEVICE_HOST_ID),
      'failed-turn.json',
    )
    expect(existsSync(failedTurnPath)).toBe(true)
    const failedTurn = JSON.parse(readFileSync(failedTurnPath, 'utf8')) as {
      origin: string
      sideEffects: boolean
    }
    expect(failedTurn.origin).toBe('event')
    expect(failedTurn.sideEffects).toBe(false)
    expect(warns.some(msg => msg.includes('"reason":"upstream_missing_tools"'))).toBe(true)

    manager.stop()
  })
})
