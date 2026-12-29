import { DEFAULT_AGY_MODEL } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  currentModelFromOptions,
  extractTrailingAgyWarning,
  normalizeAgyModelId,
  parseAgySessionModels,
  resolveAgyTurnOutcome,
} from './protocol.js'
import {
  isAgyColdStartModelWarning,
  isAgyRetryableError,
  isAgyTransientTurnWarning,
  selectColdStartRetryModels,
  selectInitialAgyModel,
} from './retry.js'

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

describe('agy 尾部告警识别与分类', () => {
  it.each([
    ['⚠ NOT_FOUND (code 404): Requested entity was not found.', true],
    ['⚠ There was a network issue connecting to the server, please try again.', true],
    ['⚠ failed to construct executor: plan model not specified; you must specify a valid model', false],
    ['⚠ Individual quota reached. Resets in 1h.', false],
    ['⚠ Please sign in again', false],
    ['⚠ 注意：请勿删除配置文件', false],
  ])('isAgyTransientTurnWarning(%s) => %s', (text, expected) => {
    expect(isAgyTransientTurnWarning(text)).toBe(expected)
  })

  it.each([
    ['⚠ failed to construct executor: plan model not specified; you must specify a valid model', true],
    ['⚠ failed to construct executor: plan model not specified', true],
    ['failed to construct executor: plan model not specified; you must specify a valid model', true],
    ['agy JSON-RPC -32603: failed to construct executor: plan model not specified; you must specify a valid model', true],
    ['Note: failed to construct executor: plan model not specified', false],
    ['⚠ NOT_FOUND (code 404): Requested entity was not found.', false],
    ['⚠ Individual quota reached. Resets in 1h.', false],
  ])('isAgyColdStartModelWarning(%s) => %s', (text, expected) => {
    expect(isAgyColdStartModelWarning(text)).toBe(expected)
  })

  it.each([
    {
      name: '带 usage 的纯 404 告警',
      text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
      hasUsage: true,
      state: 'failed',
      errorKind: 'network',
      prefix: '',
    },
    {
      name: '带 usage 且正文后追加 404 告警',
      text: '正在等待类型检查完成。\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n',
      hasUsage: true,
      state: 'failed',
      errorKind: 'network',
      prefix: '正在等待类型检查完成。',
    },
    {
      name: '带 usage 的网络断连告警',
      text: '\n⚠ There was a network issue connecting to the server, please try again.\n',
      hasUsage: true,
      state: 'failed',
      errorKind: 'network',
      prefix: '',
    },
    {
      name: '带 usage 的配额告警',
      text: '已完成前半段\n⚠ Individual quota reached. Resets in 2h.',
      hasUsage: true,
      state: 'failed',
      errorKind: 'engine',
      prefix: '已完成前半段',
    },
    {
      name: '带 usage 的鉴权告警',
      text: '\n⚠ Token expired, please sign in again.',
      hasUsage: true,
      state: 'failed',
      errorKind: 'auth',
      prefix: '',
    },
    {
      name: '带 usage 的 503 告警',
      text: '\n⚠ UNAVAILABLE (code 503): Service unavailable',
      hasUsage: true,
      state: 'failed',
      errorKind: 'network',
      prefix: '',
    },
    {
      name: '冷启动 plan model not specified 归类为 engine error',
      text: '⚠ failed to construct executor: plan model not specified; you must specify a valid model',
      hasUsage: false,
      state: 'failed',
      errorKind: 'engine',
      prefix: '',
    },
    {
      name: '带 usage 但正文末尾是助手普通 ⚠ 提示时不误判',
      text: '已完成修改。\n⚠ 注意：请勿提交本地 .env 文件。',
      hasUsage: true,
      state: 'completed',
      errorKind: undefined,
      prefix: undefined,
    },
  ])('resolveAgyTurnOutcome: $name', ({ text, hasUsage, state, errorKind, prefix }) => {
    const trailing = extractTrailingAgyWarning(text, hasUsage)
    expect(trailing?.prefix).toBe(prefix)
    const outcome = resolveAgyTurnOutcome({
      text,
      stopReason: 'end_turn',
      hasUsage,
      error: undefined,
      interruptingForSend: false,
      redact: v => v,
    })
    expect(outcome.state).toBe(state)
    const err = outcome.events.find(e => e.type === 'error')
    expect(err?.kind).toBe(errorKind)
  })
})

describe('agy 模型占位值过滤与冷启动绑定策略', () => {
  it.each([
    ['', undefined],
    ['   ', undefined],
    ['None', undefined],
    ['none', undefined],
    ['  UNSPECIFIED ', undefined],
    ['null', undefined],
    ['undefined', undefined],
    [' gemini-4-neon-medium ', 'gemini-4-neon-medium'],
  ])('normalizeAgyModelId(%j) => %j', (raw, expected) => {
    expect(normalizeAgyModelId(raw)).toBe(expected)
  })

  it('parseAgySessionModels 过滤占位值，currentModelFromOptions 兼容空目录异步更新', () => {
    const parsed = parseAgySessionModels({
      models: {
        availableModels: [
          { modelId: 'None', name: 'None' },
          { modelId: 'unspecified', name: 'Unspecified' },
          { modelId: ' m-high ', name: 'M High' },
        ],
        currentModelId: 'None',
      },
    })
    expect(parsed).toEqual({
      models: [{ id: 'm-high', label: 'M High' }],
      currentModel: undefined,
    })

    expect(
      currentModelFromOptions(
        [
          { id: 'model', currentValue: 'None' },
          { id: 'thought_level', currentValue: 'high' },
        ],
        [],
      ),
    ).toBeUndefined()
    expect(
      currentModelFromOptions(
        [
          { id: 'model', currentValue: 'gemini-4-neon' },
          { id: 'thought_level', currentValue: 'medium' },
        ],
        [],
      ),
    ).toBe('gemini-4-neon-medium')
    expect(
      currentModelFromOptions(
        [
          { id: 'model', currentValue: 'flash' },
          { id: 'thought_level', currentValue: 'none' },
        ],
        [],
      ),
    ).toBe('flash')
  })

  it.each([
    ['gemini-pro-orchestrator', 'medium', 'gemini-pro-orchestrator'],
    ['gemini-pro-orchestrator-neon', 'high', 'gemini-pro-orchestrator-neon'],
    ['gemini-pro-orchestrator-carbon', 'low', 'gemini-pro-orchestrator-carbon'],
    ['gemini-4-neon-high', 'high', 'gemini-4-neon-high'],
    ['gemini-4-neon', 'medium', 'gemini-4-neon-medium'],
  ])('冷启动空目录 currentModelFromOptions(%s, %s) => %s', (model, thoughtLevel, expected) => {
    expect(
      currentModelFromOptions(
        [
          { id: 'model', currentValue: model },
          { id: 'thought_level', currentValue: thoughtLevel },
        ],
        [],
      ),
    ).toBe(expected)
  })

  it('selectInitialAgyModel 与 selectColdStartRetryModels 按约定选择目标与回退模型', () => {
    expect(
      selectInitialAgyModel({
        requestedModel: undefined,
        isNewSession: true,
        models: [{ id: 'm-high' }, { id: 'm-low' }],
        currentModel: undefined,
      }),
    ).toBe('m-high')
    expect(
      selectInitialAgyModel({
        requestedModel: undefined,
        isNewSession: false,
        models: [{ id: 'm-high' }, { id: DEFAULT_AGY_MODEL }],
        currentModel: undefined,
      }),
    ).toBe(DEFAULT_AGY_MODEL)
    expect(
      selectInitialAgyModel({
        requestedModel: undefined,
        isNewSession: false,
        models: [{ id: 'm-high' }, { id: DEFAULT_AGY_MODEL }],
        currentModel: 'm-high',
      }),
    ).toBeUndefined()

    expect(
      selectColdStartRetryModels({
        requestedModel: undefined,
        currentModel: undefined,
        models: [],
        attempt: 1,
      }),
    ).toEqual([])
    expect(
      selectColdStartRetryModels({
        requestedModel: undefined,
        currentModel: undefined,
        models: [],
        attempt: 2,
      }),
    ).toEqual([DEFAULT_AGY_MODEL])
    expect(
      selectColdStartRetryModels({
        requestedModel: undefined,
        currentModel: undefined,
        models: [{ id: 'm-high' }],
        attempt: 2,
      }),
    ).toEqual([DEFAULT_AGY_MODEL, 'm-high'])
    expect(
      selectColdStartRetryModels({
        requestedModel: 'custom-model',
        currentModel: undefined,
        models: [],
        attempt: 1,
      }),
    ).toEqual(['custom-model'])
  })
})
