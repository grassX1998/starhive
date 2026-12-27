import { describe, expect, it } from 'vitest'

import {
  TRANSIENT_TURN_CONTINUE_PROMPT,
  TransientTurnRetryBudget,
  formatTransientTurnRetryNotice,
  isRetryableTransientTurnError,
  selectTransientTurnRetryPrompt,
} from './transientTurnRetry.js'

describe('isRetryableTransientTurnError 分类矩阵（先黑名单后白名单）', () => {
  it.each([
    [
      '真实 agy 5 分钟流空闲超时',
      new Error(
        'agy JSON-RPC -32603: agent executor error: generating and executing: stream reading error: stream idle timeout (5m0s): context deadline exceeded',
      ),
      true,
    ],
    ['context deadline exceeded', new Error('context deadline exceeded'), true],
    ['gRPC DEADLINE_EXCEEDED', new Error('DEADLINE_EXCEEDED: upstream timeout'), true],
    ['unexpected EOF', new Error('read body: unexpected EOF'), true],
    ['ECONNRESET 文本', new Error('read tcp 10.0.0.1:443: connection reset by peer (ECONNRESET)'), true],
    ['error.code ECONNRESET', Object.assign(new Error('socket failed'), { code: 'ECONNRESET' }), true],
    [
      'error.cause.code UND_ERR_BODY_TIMEOUT',
      Object.assign(new Error('fetch error'), { cause: { code: 'UND_ERR_BODY_TIMEOUT' } }),
      true,
    ],
    ['HTTP 502 Bad Gateway', new Error('HTTP 502 Bad Gateway'), true],
    ['HTTP 503 UNAVAILABLE', new Error('UNAVAILABLE (code 503): Service unavailable'), true],
    ['HTTP 504 Gateway Timeout', new Error('status 504 gateway timeout'), true],
    ['HTTP 429 限流', new Error('HTTP 429 Too Many Requests'), true],
    ['rate limit', new Error('rate_limit_exceeded, please try again'), true],
    ['网络连接抖动', new Error('There was a network issue connecting to the server, please try again.'), true],
    // 黑名单优先（即便混杂瞬态词也一律拒绝）
    ['HTTP 401 Unauthorized', new Error('HTTP 401 Unauthorized'), false],
    ['401 混杂 stream idle timeout', new Error('HTTP 401 Unauthorized: stream idle timeout'), false],
    ['HTTP 403 Forbidden', new Error('HTTP 403 Forbidden'), false],
    ['Authentication required', new Error('agy JSON-RPC -32000: Authentication required'), false],
    ['配额耗尽 Individual quota', new Error('Individual quota reached. Resets in 1h.'), false],
    ['配额耗尽 insufficient_quota', new Error('HTTP 429 insufficient_quota'), false],
    ['HTTP 400 Bad Request', new Error('HTTP 400 Bad Request'), false],
    ['HTTP 404 Not Found', new Error('HTTP 404 Not Found'), false],
    ['HTTP 422 Unprocessable Entity', new Error('HTTP 422 Unprocessable Entity'), false],
    ['engine exited', new Error('agy engine exited'), false],
    ['dsh engine exited 混杂 ECONNRESET', new Error('dsh engine exited (code 1): ECONNRESET'), false],
    ['adapter is closed', new Error('agy adapter is closed'), false],
    ['AbortError', Object.assign(new Error('stream idle timeout'), { name: 'AbortError' }), false],
    ['冷启动 plan model not specified', new Error('failed to construct executor: plan model not specified'), false],
    ['上下文超限', new Error('context length exceeded'), false],
    ['未知普通错误（不在白名单）', new Error('unexpected syntax error in user code'), false],
    ['空错误文本', new Error('   '), false],
  ])('%s => %s', (_label, error, expected) => {
    expect(isRetryableTransientTurnError(error)).toBe(expected)
  })
})

describe('TransientTurnRetryBudget 会话级 15 分钟滑窗预算', () => {
  it('默认 15 分钟窗口内最多放行 4 次，滑出窗口后恢复额度', () => {
    let now = 1_000_000
    const budget = new TransientTurnRetryBudget({ now: () => now })
    expect(budget.remaining()).toBe(4)

    for (let i = 0; i < 4; i += 1) {
      expect(budget.consume()).toBe(true)
      now += 60_000 // 每次间隔 1 分钟
    }
    expect(budget.remaining()).toBe(0)
    expect(budget.consume()).toBe(false)

    // 推进到首次消耗的 15 分钟之后：释放 1 个名额
    now = 1_000_000 + 15 * 60 * 1_000 + 1
    expect(budget.remaining()).toBe(1)
    expect(budget.consume()).toBe(true)
    expect(budget.consume()).toBe(false)

    budget.reset()
    expect(budget.remaining()).toBe(4)
  })
})

describe('selectTransientTurnRetryPrompt 与 notice 格式化', () => {
  it('零副作用阶段原样重发 promptBlocks；有工具活动或已输出正文时改发带幂等约束续跑提示词', () => {
    const original = [{ type: 'text', text: '修复登录 bug' }]
    expect(
      selectTransientTurnRetryPrompt({
        hasToolActivity: false,
        hasEmittedAssistantMessage: false,
        originalPromptBlocks: original,
      }),
    ).toEqual({ mode: 'resend', prompt: original })

    const afterTool = selectTransientTurnRetryPrompt({
      hasToolActivity: true,
      hasEmittedAssistantMessage: false,
      originalPromptBlocks: original,
    })
    expect(afterTool.mode).toBe('continue')
    expect(afterTool.prompt).toEqual([{ type: 'text', text: TRANSIENT_TURN_CONTINUE_PROMPT }])
    expect(TRANSIENT_TURN_CONTINUE_PROMPT).toContain('核查')
    expect(TRANSIENT_TURN_CONTINUE_PROMPT).toContain('切勿重复')

    const afterText = selectTransientTurnRetryPrompt({
      hasToolActivity: false,
      hasEmittedAssistantMessage: true,
      originalPromptBlocks: original,
    })
    expect(afterText.mode).toBe('continue')
  })

  it('格式化单条 warn notice 文案', () => {
    const resendMsg = formatTransientTurnRetryNotice('stream idle timeout (5m0s)', {
      attempt: 1,
      maxRetries: 2,
      delayMs: 3_000,
      mode: 'resend',
    })
    expect(resendMsg).toContain('3s 后将自动重发本轮请求 (1/2)')

    const continueMsg = formatTransientTurnRetryNotice('⚠ ECONNRESET', {
      attempt: 2,
      maxRetries: 2,
      delayMs: 10_000,
      mode: 'continue',
    })
    expect(continueMsg).toContain('10s 后将自动续跑 (2/2)')
    expect(continueMsg).not.toContain('⚠')
  })
})
