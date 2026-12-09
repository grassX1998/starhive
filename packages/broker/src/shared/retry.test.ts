import { describe, expect, it, vi } from 'vitest'

import { abortableSleep, isTransientError, isTransientErrorMessage, retryWithBackoff } from './retry.js'

const instantSleep = (): Promise<void> => Promise.resolve()

describe('retryWithBackoff', () => {
  it('可重试错误：按退避序列重试直到成功，并依次回调 onRetry', async () => {
    const fn = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error('HTTP 503'))
      .mockRejectedValueOnce(new Error('HTTP 429'))
      .mockResolvedValue('ok')
    const sleep = vi.fn((_ms: number, _signal?: AbortSignal) => Promise.resolve())
    const onRetry = vi.fn()
    await expect(
      retryWithBackoff(fn, { delaysMs: [1_000, 3_000], isRetryable: () => true, sleep, onRetry }),
    ).resolves.toBe('ok')
    expect(fn.mock.calls.map(call => call[0])).toEqual([0, 1, 2])
    expect(sleep.mock.calls.map(call => call[0])).toEqual([1_000, 3_000])
    expect(onRetry.mock.calls.map(call => [call[0].attempt, call[0].maxRetries, call[0].delayMs])).toEqual([
      [1, 2, 1_000],
      [2, 2, 3_000],
    ])
  })

  it('超过最大重试次数：抛出最后一次原始错误，总调用次数有界', async () => {
    let calls = 0
    await expect(
      retryWithBackoff(
        async () => {
          calls += 1
          throw new Error(`boom-${calls}`)
        },
        { delaysMs: [1, 1], isRetryable: () => true, sleep: instantSleep },
      ),
    ).rejects.toThrow('boom-3')
    expect(calls).toBe(3)
  })

  it('不可重试错误：立即抛出，不进入退避', async () => {
    const sleep = vi.fn((_ms: number, _signal?: AbortSignal) => Promise.resolve())
    const fn = vi.fn(async () => {
      throw new Error('Authentication required')
    })
    await expect(retryWithBackoff(fn, { delaysMs: [1, 1], isRetryable: () => false, sleep })).rejects.toThrow(
      'Authentication required',
    )
    expect(fn).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('退避期间被中断：立即停止，不再发起后续尝试', async () => {
    const ctrl = new AbortController()
    const fn = vi.fn(async () => {
      throw new Error('HTTP 503')
    })
    const pending = retryWithBackoff(fn, {
      delaysMs: [60_000, 60_000],
      isRetryable: () => true,
      signal: ctrl.signal,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    const started = Date.now()
    ctrl.abort()
    await expect(pending).rejects.toThrow('HTTP 503')
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('shouldContinue 变为 false（如模型被切换）：不再重试', async () => {
    let current = true
    const fn = vi.fn(async () => {
      throw new Error('HTTP 503')
    })
    await expect(
      retryWithBackoff(fn, {
        delaysMs: [1, 1],
        isRetryable: () => true,
        shouldContinue: () => current,
        sleep: async () => {
          current = false
        },
      }),
    ).rejects.toThrow('HTTP 503')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('abortableSleep 已中断时立即返回', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    const started = Date.now()
    await abortableSleep(60_000, ctrl.signal)
    expect(Date.now() - started).toBeLessThan(100)
  })
})

describe('isTransientErrorMessage', () => {
  it.each([
    'HTTP 429: Too Many Requests',
    'HTTP 503: upstream unavailable',
    'HTTP 529: overloaded',
    'fetch failed (ECONNRESET)',
    'The operation was aborted due to timeout',
    'LLM 流提前中断：未收到 Anthropic 终结信号（message_stop/stop_reason）',
    'agy session/prompt 超时',
  ])('瞬时错误：%s', message => {
    expect(isTransientErrorMessage(message)).toBe(true)
  })

  it.each([
    'HTTP 401: invalid x-api-key',
    'HTTP 403: forbidden',
    'HTTP 400: invalid_request_error: messages: field required',
    '无效的 LLM 端点 URL',
    'LLM 工具调用参数非法：工具 "x" 的参数必须为 JSON 对象',
    'HTTP 429: insufficient_quota',
  ])('永久性错误：%s', message => {
    expect(isTransientErrorMessage(message)).toBe(false)
  })
})

describe('isTransientError', () => {
  it.each([
    ['Node.js HTTP 断流纯 aborted + ECONNRESET', Object.assign(new Error('aborted'), { code: 'ECONNRESET' }), true],
    ['Node.js HTTP 断流纯 aborted（无 code）', new Error('aborted'), true],
    ['error.code 命中 ECONNRESET', Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }), true],
    ['error.cause.code 命中 UND_ERR_SOCKET', Object.assign(new Error('request failed'), { cause: { code: 'UND_ERR_SOCKET' } }), true],
    ['主动中止 AbortError 不重试', Object.assign(new Error('aborted'), { name: 'AbortError' }), false],
    ['永久性错误即使带网络码也不重试', Object.assign(new Error('HTTP 401: unauthorized'), { code: 'ECONNRESET' }), false],
  ])('%s', (_label, error, expected) => {
    expect(isTransientError(error)).toBe(expected)
  })
})
