import { describe, expect, it } from 'vitest'

import { isAgyRetryableError } from './retry.js'

describe('isAgyRetryableError', () => {
  it('set_model 的 Unknown model ID / HTTP 400 抖动可重试；普通 HTTP 400 / 外层 -32603 包裹的永久原因不重试', () => {
    const flaky = new Error('agy JSON-RPC -32603: session/set_model failed: Unknown model ID x (HTTP 400)')
    expect(isAgyRetryableError(flaky, 'session/set_model')).toBe(true)
    expect(isAgyRetryableError(new Error('agy JSON-RPC -32602: HTTP 400 bad'), 'session/set_mode')).toBe(false)
    for (const message of [
      'agy JSON-RPC -32603: HTTP 403 Forbidden',
      'agy JSON-RPC -32603: insufficient_quota',
      'agy JSON-RPC -32602: HTTP 400 invalid params',
      'agy JSON-RPC -32603: HTTP 401 Unauthorized: Unknown model ID x',
    ]) {
      expect(isAgyRetryableError(new Error(message), 'session/set_model')).toBe(false)
    }
  })

  it('引擎退出/通道断开/鉴权失败一律不可重试', () => {
    for (const message of [
      'agy engine exited',
      'agy engine is not running (session/set_model)',
      'agy session/set_model 写入失败',
      'agy JSON-RPC -32000: Authentication required',
    ]) {
      expect(isAgyRetryableError(new Error(message), 'session/set_model')).toBe(false)
    }
  })

  it('瞬时 5xx / 429 / 超时可重试', () => {
    expect(isAgyRetryableError(new Error('agy JSON-RPC -32603: HTTP 503'), 'session/set_mode')).toBe(true)
    expect(isAgyRetryableError(new Error('agy JSON-RPC -32603: upstream 502 bad gateway'), 'session/set_model')).toBe(true)
    // 单次 RPC 已等满超时：不再叠加重试拖慢启动。
    expect(isAgyRetryableError(new Error('agy session/set_model 超时'), 'session/set_model')).toBe(false)
    expect(isAgyRetryableError(new Error('agy session/set_model 超时：stderr tail'), 'session/set_model')).toBe(false)
  })
})
