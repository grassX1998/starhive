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
import { buildLayer0SystemPrefix } from './stateProjection.js'
import { hostDirNameForId } from './store.js'
import { DEVICE_HOST_ID } from './storeHelpers.js'
import {
  MISSING_TOOLS_SENTINEL,
  classifySentinelStreamPrefix,
  detectMissingControlToolsDegradation,
  resolveErrorWireFallback,
} from './toolContractGuard.js'
import { isRetryableHostTurnError } from './turnRetry.js'
import type { HostToolDefinition, LlmStreamRequest, LlmStreamResponse } from './types.js'

const ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/bot-agent',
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

describe('Layer 0 哨兵协议与流式前缀分类', () => {
  it('Layer 0 CORE_RULES_PROMPT 包含 [STARHIVE_NO_TOOLS] 契约指令', () => {
    const prefix = buildLayer0SystemPrefix({ scope: { kind: 'device' } })
    expect(prefix).toContain(MISSING_TOOLS_SENTINEL)
    expect(prefix).toContain('正文首行仅输出')
  })

  it.each([
    ['空串仍可能匹配', '', 'possible'],
    ['前导换行+部分哨兵', '\n[STARHIVE_', 'possible'],
    ['精确 19 字符待边界确认', MISSING_TOOLS_SENTINEL, 'possible'],
    ['首行哨兵+换行立即命中', `${MISSING_TOOLS_SENTINEL}\n解释`, 'matched'],
    ['前导空白+首行哨兵+空格立即命中', `  ${MISSING_TOOLS_SENTINEL} `, 'matched'],
    ['紧跟非空白字符判定失配', `${MISSING_TOOLS_SENTINEL}是哨兵`, 'miss'],
    ['任务标题方括号立即失配', '[方案] 告警', 'miss'],
    ['超长前导空白判定失配', '      [STARHIVE_NO_TOOLS]', 'miss'],
    ['普通中文首字立即失配', '已收到', 'miss'],
  ] as const)('classifySentinelStreamPrefix：%s', (_label, prefix, expected) => {
    expect(classifySentinelStreamPrefix(prefix)).toBe(expected)
  })
})

describe('detectMissingControlToolsDegradation', () => {
  it.each([
    [
      'Priority 0 精确首行哨兵（不受正文业务词或自指标识符豁免）',
      {
        text: `${MISSING_TOOLS_SENTINEL}\n关于 upstream_missing_tools 与修复方案`,
        origin: 'event' as const,
        expectedPattern: 'sentinel_first_line',
      },
    ],
    [
      'glu-research 现场第 1 轮正文（含任务标题「修复方案」+ 本轮会话未挂载控制面工具）',
      {
        text: '关于任务「[方案] 告警状态恢复后即时自动消除机制梳理与修复方案」，本轮会话未挂载 Starhive 控制面工具（缺少 `get_task_detail`、`set_task_confirmation_state`、`archive_task` 等接口），无法直接归档或更新状态。',
        origin: 'user' as const,
      },
    ],
    [
      'glu-research 现场英文 reasoning 名词短语：Absence of control-plane tools within the active environment',
      {
        text: '暂时无法完成归档操作。',
        reasoning: 'Absence of control-plane tools within the active environment prevents task archival.',
        origin: 'user' as const,
      },
    ],
    [
      'glu-research 现场英文 reasoning 名词短语：expected management functions are entirely absent from the active toolset',
      {
        text: '当前无法直接归档该任务。',
        reasoning: 'The expected management functions are entirely absent from the active toolset.',
        origin: 'event' as const,
      },
    ],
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
      '任务标题含哨兵自指标识符但正文真实丢工具（词法隔离后仍命中）',
      {
        text: '关于任务「修复 upstream_missing_tools 误报」，本轮会话未挂载 Starhive 控制面工具，无法直接归档。',
        origin: 'user' as const,
      },
    ],
    [
      '局部豁免不全局短路：前句提自指标识符，后句真实自述无工具仍命中',
      {
        text: '已记录 upstream_missing_tools 告警。本轮会话未挂载 Starhive 控制面工具，无法查询任务详情。',
        origin: 'event' as const,
      },
    ],
    [
      'step >= 2 解除盲区且支持冷缓存异常背书',
      {
        text: 'Control-plane tools are absent.',
        origin: 'user' as const,
        step: 2,
        cacheReadTokens: 0,
      },
    ],
  ])('命中工具缺失：%s', (_label, sample) => {
    const hit = detectMissingControlToolsDegradation({
      sentToolsCount: 58,
      step: 'step' in sample && sample.step !== undefined ? sample.step : 1,
      returnedToolCallsCount: 0,
      text: sample.text,
      ...('reasoning' in sample && sample.reasoning !== undefined ? { reasoning: sample.reasoning } : {}),
      ...('cacheReadTokens' in sample && sample.cacheReadTokens !== undefined
        ? { cacheReadTokens: sample.cacheReadTokens }
        : {}),
      origin: sample.origin,
      sentToolNames: ['list_tasks', 'get_task_detail', 'archive_task'],
    })
    expect(hit).not.toBeNull()
    if ('expectedPattern' in sample && sample.expectedPattern !== undefined) {
      expect(hit?.pattern).toBe(sample.expectedPattern)
    }
  })

  it.each([
    ['普通纯文本回复', '已收到，当前所有任务均已归档，暂无待处理事项。', 'user' as const],
    ['事件轮正常汇报', '该 CI 失败事件已知悉，暂无需进一步操作。', 'event' as const],
    [
      '讨论排查丢失控制面工具 Bug 修复方案（引用「...」已隔离）',
      '关于排查丢失控制面工具 Bug 的修复方案：当上游网关静默丢弃 tools 后，模型会自述「当前会话未挂载 Starhive 控制面工具（缺少 `get_task_detail`、`archive_task`）」，我们可以在 loop.ts 增加哨兵检测并触发退避重试。',
      'user' as const,
    ],
    [
      '引用引号『...』/“...”/‘...’/Markdown 引用行内示例',
      '日志中曾出现『本轮会话未挂载 Starhive 控制面工具，无法归档』与“current environment tools are unavailable”，以及：\n> 当前环境未挂载 Starhive 控制面工具，无法查询任务。',
      'user' as const,
    ],
    [
      '英文讨论 sentinel 与行内代码样例',
      'We should add a unit test for `tools are missing from the current environment declarations` so the sentinel retries without false positives.',
      'user' as const,
    ],
    [
      '代码块中引用报错样例与哨兵字面量',
      '以下是常见的日志示例：\n```text\n[STARHIVE_NO_TOOLS]\n当前会话未挂载 Starhive 控制面工具（缺少 get_task_detail）\n```\n请确认是否需要补充监控。',
      'user' as const,
    ],
    [
      '单句讨论 upstream_missing_tools / STARHIVE_NO_TOOLS 触发条件',
      '当触发 `upstream_missing_tools` 时，当前环境未挂载控制面工具并输出 `[STARHIVE_NO_TOOLS]` 会触发自动重试。',
      'user' as const,
    ],
    [
      '正常讨论代码中的工具名与字段缺失',
      '我检查了 tools.ts，`get_task_detail` 缺少某个返回字段，当前无法解析该响应。',
      'user' as const,
    ],
  ])('绝不误触发正常回复或技术讨论：%s', (_label, text, origin) => {
    const hit = detectMissingControlToolsDegradation({
      sentToolsCount: 58,
      step: 1,
      returnedToolCallsCount: 0,
      text,
      origin,
      sentToolNames: ['list_tasks', 'get_task_detail', 'archive_task'],
    })
    expect(hit).toBeNull()
  })

  it('不满足前置条件（sentToolsCount=0 / returnedToolCallsCount>0）时不触发，step>=2 可触发', () => {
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
        step: 1,
        returnedToolCallsCount: 1,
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
    ).not.toBeNull()
  })
})

describe('Priority 0 流式快断、step>=2 重试与全 origin 冷缓存诊断', () => {
  it('isRetryableHostTurnError 尊重显式 retryable 标记，resolveErrorWireFallback 拦截误文残余', () => {
    const missingErr = new HostLlmError('upstream_missing_tools', {
      retryable: true,
      code: 'upstream_missing_tools',
    })
    expect(isRetryableHostTurnError(missingErr)).toBe(true)
    expect(
      isRetryableHostTurnError(new HostLlmError('permanent error', { retryable: false })),
    ).toBe(false)
    expect(resolveErrorWireFallback(missingErr, MISSING_TOOLS_SENTINEL)).toBe('（本轮执行异常中断）')
    expect(
      resolveErrorWireFallback(missingErr, '本轮会话未挂载 Starhive 控制面工具，无法归档。'),
    ).toBe('（本轮执行异常中断）')
    expect(resolveErrorWireFallback(missingErr, '我先查询了任务列表')).toBe('我先查询了任务列表')
  })

  it('Priority 0 [STARHIVE_NO_TOOLS] 流式首行快断：即时 abort 子信号、0 字符透出给用户、重试一次恢复', async () => {
    const { logger, warns } = createSpyLogger()
    let llmCalls = 0
    let firstAttemptChildSignalAborted = false
    const emittedDeltas: string[] = []
    const retryEvents: Array<{ attempt: number; discardChars: number }> = []
    const tools: HostToolDefinition[] = [
      {
        name: 'archive_task',
        description: 'archive task',
        inputSchema: { type: 'object' },
        allowInEventTurn: false,
        resultKind: 'mutation',
        execute: async () => ({ text: '{"archived":true}' }),
      },
    ]

    const result = await runHostAgentLoop({
      hostId: DEVICE_HOST_ID,
      scope: SCOPE,
      origin: 'user',
      route: ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '归档已完成方案任务' }],
      tools,
      signal: new AbortController().signal,
      logger,
      hooks: { onTextDelta: delta => emittedDeltas.push(delta) },
      streamImpl: async (_route, req) => {
        llmCalls += 1
        if (llmCalls === 1) {
          req.onTextDelta?.('[STARHIVE_')
          req.onTextDelta?.('NO_TOOLS]')
          req.onTextDelta?.('\n本轮未挂载控制面工具，后续长篇解释...')
          firstAttemptChildSignalAborted = req.signal?.aborted === true
          if (firstAttemptChildSignalAborted) {
            const abortErr = new Error('aborted by sentinel')
            abortErr.name = 'AbortError'
            throw abortErr
          }
          return {
            text: `${MISSING_TOOLS_SENTINEL}\n本轮未挂载控制面工具`,
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 300, outputTokens: 20, cacheReadTokens: 0 },
          }
        }
        if (llmCalls === 2) {
          return {
            text: '',
            toolCalls: [{ callId: 'c1', name: 'archive_task', input: {}, rawInputJson: '{}' }],
            stopReason: 'tool_use',
            usage: { inputTokens: 300, outputTokens: 15, cacheReadTokens: 250 },
          }
        }
        req.onTextDelta?.('[方案] 已归档完成。')
        return {
          text: '[方案] 已归档完成。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 360, outputTokens: 18, cacheReadTokens: 300 },
        }
      },
      retry: {
        delaysMs: [5, 10],
        isRetryable: isRetryableHostTurnError,
        sleep: instantSleep,
        onRetry: info => retryEvents.push({ attempt: info.attempt, discardChars: info.discardChars }),
      },
    })

    expect(firstAttemptChildSignalAborted).toBe(true)
    expect(llmCalls).toBe(3)
    expect(retryEvents).toEqual([{ attempt: 1, discardChars: 0 }])
    expect(emittedDeltas.join('')).toBe('[方案] 已归档完成。')
    expect(emittedDeltas.join('')).not.toContain('STARHIVE_NO_TOOLS')
    expect(result.text).toBe('[方案] 已归档完成。')
    expect(
      warns.some(
        msg =>
          msg.includes('"reason":"upstream_missing_tools"') &&
          msg.includes('"matchedPattern":"sentinel_first_line"'),
      ),
    ).toBe(true)
  })

  it('step >= 2 丢工具检出并自动重试，不重放 step 1 已执行的工具调用', async () => {
    const { logger, warns } = createSpyLogger()
    let llmCalls = 0
    let toolRuns = 0
    const tools: HostToolDefinition[] = [
      {
        name: 'get_task_detail',
        description: 'get task detail',
        inputSchema: { type: 'object' },
        allowInEventTurn: true,
        resultKind: 'detail',
        execute: async () => {
          toolRuns += 1
          return { text: '{"status":"ready"}' }
        },
      },
    ]

    const result = await runHostAgentLoop({
      hostId: DEVICE_HOST_ID,
      scope: SCOPE,
      origin: 'user',
      route: ROUTE,
      systemPrefix: 'SYS',
      initialMessages: [{ role: 'user', content: '查完详情后归档' }],
      tools,
      signal: new AbortController().signal,
      logger,
      streamImpl: async (_route, req) => {
        llmCalls += 1
        if (llmCalls === 1) {
          return {
            text: '',
            toolCalls: [{ callId: 'c1', name: 'get_task_detail', input: {}, rawInputJson: '{}' }],
            stopReason: 'tool_use',
            usage: { inputTokens: 300, outputTokens: 15, cacheReadTokens: 200 },
          }
        }
        if (llmCalls === 2) {
          // step 2 偶发丢工具（精确 19 字符哨兵直接收流）
          req.onTextDelta?.(MISSING_TOOLS_SENTINEL)
          return {
            text: MISSING_TOOLS_SENTINEL,
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 420, outputTokens: 8, cacheReadTokens: 0 },
          }
        }
        return {
          text: '已确认任务详情并完成处理。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 420, outputTokens: 20, cacheReadTokens: 350 },
        }
      },
      retry: {
        delaysMs: [5, 10],
        isRetryable: isRetryableHostTurnError,
        sleep: instantSleep,
      },
    })

    expect(llmCalls).toBe(3)
    expect(toolRuns).toBe(1)
    expect(result.text).toBe('已确认任务详情并完成处理。')
    expect(
      warns.some(
        msg =>
          msg.includes('"reason":"upstream_missing_tools"') &&
          msg.includes('"step":2') &&
          msg.includes('"hadPriorWarmCache":true'),
      ),
    ).toBe(true)
  })

  it.each([
    ['event', 'event_turn_zero_tools_cold_cache'],
    ['user', 'user_turn_zero_tools_cold_cache'],
  ] as const)(
    'origin === %s 且 sentToolsCount > 0 && toolCalls === 0 && cacheReadTokens === 0 输出结构化冷缓存告警',
    async (origin, expectedReason) => {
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
        origin,
        route: ROUTE,
        systemPrefix: 'SYS',
        initialMessages: [{ role: 'user', content: '确认状态' }],
        tools,
        signal: new AbortController().signal,
        logger,
        streamImpl: async () => ({
          text: '已收到，当前无需调用工具。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 1_200, outputTokens: 15, cacheReadTokens: 0 },
        }),
      })

      expect(warns).toHaveLength(1)
      expect(warns[0]).toContain(`"origin":"${origin}"`)
      expect(warns[0]).toContain(`"reason":"${expectedReason}"`)
      expect(warns[0]).toContain('"sentToolsCount":1')
      expect(warns[0]).toContain('"returnedToolCallsCount":0')
      expect(warns[0]).toContain('"cacheReadTokens":0')
      expect(warns[0]).toContain('"inputTokens":1200')
    },
  )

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

describe('HostAgentManager 重试耗尽落盘与 wireJournal 防污染', () => {
  it('重试耗尽仍命中工具缺失特征时写入 error 与 failed-turn.json，且不污染 assistant 历史与 wireJournal', async () => {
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
        '关于任务「[方案] 告警状态恢复后即时自动消除机制梳理与修复方案」，本轮会话未挂载 Starhive 控制面工具（缺少 `get_task_detail`、`archive_task`），无法处理该后台事件。'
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

    const hostDir = join(dir, 'state', 'host-agents', hostDirNameForId(DEVICE_HOST_ID))
    const failedTurnPath = join(hostDir, 'failed-turn.json')
    expect(existsSync(failedTurnPath)).toBe(true)
    const failedTurn = JSON.parse(readFileSync(failedTurnPath, 'utf8')) as {
      origin: string
      sideEffects: boolean
    }
    expect(failedTurn.origin).toBe('event')
    expect(failedTurn.sideEffects).toBe(false)

    const wireJournalPath = join(hostDir, 'wire-journal.jsonl')
    if (existsSync(wireJournalPath)) {
      const wireRaw = readFileSync(wireJournalPath, 'utf8')
      expect(wireRaw).not.toContain('未挂载 Starhive 控制面工具')
      expect(wireRaw).not.toContain(MISSING_TOOLS_SENTINEL)
    }

    expect(warns.some(msg => msg.includes('"reason":"upstream_missing_tools"'))).toBe(true)
    manager.stop()
  })
})
