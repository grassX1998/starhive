import { describe, expect, it } from 'vitest'

import type { TaskTriggerAction, TaskTriggerRecord } from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import { HostRemoteCluster, type HostRemotePeerPool } from './remoteCluster.js'
import {
  DEFAULT_TRANSIENT_RETRY_DELAYS_SECONDS,
  canRetryTriggerAction,
  classifyTriggerActionError,
  computeTransientRetryPlan,
  formatFinalFailureError,
  formatTransientRetryError,
} from './triggerRetry.js'

const BASE_ISO = '2026-12-30T00:00:00.000Z'
const BASE_MS = Date.parse(BASE_ISO)

function makeTrigger(overrides?: Partial<TaskTriggerRecord>): TaskTriggerRecord {
  return {
    id: 'trg_retry_1',
    name: '测试触发器',
    status: 'firing',
    when: {
      kind: 'timer',
      fireAt: BASE_ISO,
      misfirePolicy: 'fire_if_within_grace',
      graceSeconds: 300,
    },
    then: {
      kind: 'create_task',
      deviceId: 'dev-a',
      projectPath: '/repo/app',
      title: '自动建单',
      prompt: '执行任务',
      includeSourceContext: true,
    },
    createdAt: BASE_ISO,
    updatedAt: BASE_ISO,
    onExpire: 'wake_bot',
    chainId: 'chn_1',
    chainDepth: 0,
    createdOrigin: 'user',
    ...overrides,
  }
}

describe('triggerRetry', () => {
  it.each([
    ['BROKER_DISCONNECTED 协议错误', new BrokerRequestError('BROKER_DISCONNECTED', 'peer dev-a disconnected'), 'disconnected'],
    ['Node ECONNRESET', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 'disconnected'],
    ['Node ECONNREFUSED', Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }), 'disconnected'],
    ['Node ETIMEDOUT', Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' }), 'disconnected'],
    ['Node EPIPE', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }), 'disconnected'],
    ['Node ENETUNREACH', Object.assign(new Error('net unreachable'), { code: 'ENETUNREACH' }), 'disconnected'],
    ['Node EHOSTUNREACH', Object.assign(new Error('host unreachable'), { code: 'EHOSTUNREACH' }), 'disconnected'],
    ['Node EAI_AGAIN', Object.assign(new Error('dns temp fail'), { code: 'EAI_AGAIN' }), 'disconnected'],
    ['消息 peer disconnected', new Error('peer dev-x disconnected'), 'disconnected'],
    ['消息 peer is not connected', new Error('peer dev-x is not connected'), 'disconnected'],
    ['消息 peer pool closing', new Error('peer pool closing'), 'disconnected'],
    ['消息 peer session is closed', new Error('peer session is closed'), 'disconnected'],
    ['消息 当前离线或不可达', new Error('目标设备 "mac" (dev-x) 当前离线或不可达'), 'disconnected'],
    ['消息 跨设备连接池未就绪', new Error('跨设备连接池未就绪，无法访问目标设备 dev-x'), 'disconnected'],
    ['消息 device is not online', new Error('device dev-x is not online'), 'disconnected'],
    ['TIMEOUT 协议错误', new BrokerRequestError('TIMEOUT', 'peer hostAgent.remote.taskCreate timed out'), 'timeout'],
    ['UNAUTHORIZED 非瞬态', new BrokerRequestError('UNAUTHORIZED', 'denied'), 'non_retryable'],
    ['FORBIDDEN 非瞬态', Object.assign(new Error('forbidden'), { code: 'FORBIDDEN' }), 'non_retryable'],
    ['NOT_FOUND 非瞬态', new BrokerRequestError('NOT_FOUND', 'missing task'), 'non_retryable'],
    ['BAD_REQUEST 非瞬态', new BrokerRequestError('BAD_REQUEST', 'invalid'), 'non_retryable'],
    ['UNSUPPORTED_BY_DEVICE 非瞬态', new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'old broker'), 'non_retryable'],
    ['CONFLICT 非瞬态（即使含词）', new BrokerRequestError('CONFLICT', 'peer dev-a disconnected'), 'non_retryable'],
    ['dirty_workspace 阻断', new Error('工作区晋升被阻断（dirty_workspace）'), 'non_retryable'],
    ['未知业务错误', new Error('unexpected business failure'), 'non_retryable'],
    ['null / undefined', null, 'non_retryable'],
  ] as const)('classifyTriggerActionError: %s', (_label, error, expected) => {
    expect(classifyTriggerActionError(error)).toBe(expected)
  })

  it('classifyTriggerActionError 递归检查 error.cause 至深度 3 并防御循环引用', () => {
    const rootTimeout = new BrokerRequestError('TIMEOUT', 'rpc timed out')
    const depth1 = new Error('wrap 1', { cause: rootTimeout })
    const depth2 = new Error('wrap 2', { cause: depth1 })
    const depth3 = new Error('wrap 3', { cause: depth2 })
    const depth4 = new Error('wrap 4', { cause: depth3 })

    expect(classifyTriggerActionError(depth1)).toBe('timeout')
    expect(classifyTriggerActionError(depth2)).toBe('timeout')
    expect(classifyTriggerActionError(depth3)).toBe('timeout')
    expect(classifyTriggerActionError(depth4)).toBe('non_retryable')

    const cyclic: { message: string; cause?: unknown } = { message: 'loop' }
    cyclic.cause = cyclic
    expect(classifyTriggerActionError(cyclic)).toBe('non_retryable')
  })

  it.each([
    ['create_task', true, true],
    ['stop_task', true, true],
    ['archive_task', true, true],
    ['promote_task', true, true],
    ['send_to_task', true, false],
    ['restart_task', true, false],
    ['apply_copy', true, false],
    ['wake_mission', true, false],
    ['wake_bot', false, false],
    ['wake_orchestrator', false, false],
  ] as ReadonlyArray<readonly [TaskTriggerAction['kind'], boolean, boolean]>)(
    'canRetryTriggerAction(%s): disconnected=%s, timeout=%s',
    (kind, allowDisconnected, allowTimeout) => {
      expect(canRetryTriggerAction(kind, 'disconnected')).toBe(allowDisconnected)
      expect(canRetryTriggerAction(kind, 'timeout')).toBe(allowTimeout)
      expect(canRetryTriggerAction(kind, 'non_retryable')).toBe(false)
    },
  )

  it('默认退避序列 [15, 30, 60, 90] 与重试耗尽/文案格式化', () => {
    expect(DEFAULT_TRANSIENT_RETRY_DELAYS_SECONDS).toEqual([15, 30, 60, 90])
    const disconnected = new BrokerRequestError('BROKER_DISCONNECTED', 'peer dev-a disconnected')

    for (let i = 0; i < 4; i += 1) {
      const plan = computeTransientRetryPlan({
        trigger: makeTrigger({ retryCount: i }),
        error: disconnected,
        nowMs: BASE_MS,
        tickIntervalMs: 15_000,
      })
      expect(plan).toMatchObject({
        shouldRetry: true,
        category: 'disconnected',
        nextRetryCount: i + 1,
        maxRetries: 4,
        delaySeconds: DEFAULT_TRANSIENT_RETRY_DELAYS_SECONDS[i],
      })
      if (plan.shouldRetry) {
        expect(formatTransientRetryError(plan, disconnected.message)).toContain(
          `[瞬断重试 ${i + 1}/4，${DEFAULT_TRANSIENT_RETRY_DELAYS_SECONDS[i]}s 后重试]`,
        )
      }
    }

    const exhausted = computeTransientRetryPlan({
      trigger: makeTrigger({ retryCount: 4 }),
      error: disconnected,
      nowMs: BASE_MS,
      tickIntervalMs: 15_000,
    })
    expect(exhausted).toEqual({
      shouldRetry: false,
      category: 'disconnected',
      exhaustedAttempts: 4,
    })
    if (!exhausted.shouldRetry) {
      expect(formatFinalFailureError(exhausted, disconnected.message)).toBe(
        '瞬态故障重试 4 次后仍失败：peer dev-a disconnected',
      )
    }
  })

  it.each([
    {
      name: 'expiresAt 充足放行',
      trigger: makeTrigger({
        when: { kind: 'task_event', target: { chatId: 't-1' }, on: ['completed'] },
        expiresAt: new Date(BASE_MS + 20_000).toISOString(),
      }),
      nowOffsetSec: 0,
      shouldRetry: true,
    },
    {
      name: 'expiresAt 不足拒重试保留原错',
      trigger: makeTrigger({
        when: { kind: 'task_event', target: { chatId: 't-1' }, on: ['completed'] },
        expiresAt: new Date(BASE_MS + 15_000).toISOString(),
      }),
      nowOffsetSec: 0,
      shouldRetry: false,
      boundaryFragment: '剩余有效期不足以继续重试',
    },
    {
      name: 'timer fire_immediately 超出 graceSeconds 仍允许完整退避',
      trigger: makeTrigger({
        when: { kind: 'timer', fireAt: BASE_ISO, misfirePolicy: 'fire_immediately', graceSeconds: 10 },
      }),
      nowOffsetSec: 600,
      shouldRetry: true,
    },
    {
      name: 'timer fire_if_within_grace 超出宽限窗停止重试',
      trigger: makeTrigger({
        when: { kind: 'timer', fireAt: BASE_ISO, misfirePolicy: 'fire_if_within_grace', graceSeconds: 20 },
      }),
      nowOffsetSec: 10,
      shouldRetry: false,
      boundaryFragment: '超出定时宽限窗口',
    },
    {
      name: 'timer skip_and_notify 在窗口 max(grace, 2*tick) 内放行',
      trigger: makeTrigger({
        when: { kind: 'timer', fireAt: BASE_ISO, misfirePolicy: 'skip_and_notify', graceSeconds: 10 },
      }),
      nowOffsetSec: 15,
      shouldRetry: true,
    },
    {
      name: 'timer skip_and_notify 超出窗口停止重试',
      trigger: makeTrigger({
        when: { kind: 'timer', fireAt: BASE_ISO, misfirePolicy: 'skip_and_notify', graceSeconds: 10 },
      }),
      nowOffsetSec: 20,
      shouldRetry: false,
      boundaryFragment: 'skip_and_notify',
    },
  ])('边界校验：$name', tc => {
    const plan = computeTransientRetryPlan({
      trigger: tc.trigger,
      error: new BrokerRequestError('BROKER_DISCONNECTED', 'peer dev-a disconnected'),
      nowMs: BASE_MS + tc.nowOffsetSec * 1000,
      tickIntervalMs: 15_000,
    })
    expect(plan.shouldRetry).toBe(tc.shouldRetry)
    if (!plan.shouldRetry && tc.boundaryFragment !== undefined) {
      expect(plan.boundaryReason).toContain(tc.boundaryFragment)
    }
  })

  it('HostRemoteCluster.requirePeer 在连接池未就绪或设备离线时抛出 BrokerRequestError(BROKER_DISCONNECTED)', async () => {
    const makeCluster = (pool: HostRemotePeerPool | null) =>
      new HostRemoteCluster({
        selfDeviceId: 'dev-self',
        getSelfHostname: () => 'self-host',
        getPeerPool: () => pool,
        getLocalDeviceBoard: async () => ({
          scope: { kind: 'device' },
          generatedAt: BASE_ISO,
          activeTasks: [],
          pendingDecisions: [],
          recentCompleted: [],
          enabledCronsCount: 0,
        }),
        listLocalManagedProjects: () => [],
      })

    const noPoolCluster = makeCluster(null)
    await expect(noPoolCluster.getRemoteTaskDetail('dev-b', 't-1')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BrokerRequestError)
      expect((err as BrokerRequestError).code).toBe('BROKER_DISCONNECTED')
      expect((err as Error).message).toBe('跨设备连接池未就绪，无法访问目标设备 dev-b')
      return true
    })

    const offlineSummary = {
      deviceId: 'dev-b',
      hostname: 'mac-mini',
      status: 'offline' as const,
      version: '1.0.0',
      os: 'darwin',
      arch: 'arm64',
      lastSeenAt: null,
    }
    const offlinePool: HostRemotePeerPool = {
      listSummaries: () => [offlineSummary],
      getSummary: id => (id === 'dev-b' ? offlineSummary : undefined),
      isOnline: () => false,
      hasFeature: () => true,
      ensureConnected: async () => false,
      request: async () => {
        throw new Error('should not send')
      },
    }
    const offlineCluster = makeCluster(offlinePool)
    await expect(offlineCluster.getRemoteTaskDetail('dev-b', 't-1')).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BrokerRequestError)
      expect((err as BrokerRequestError).code).toBe('BROKER_DISCONNECTED')
      expect((err as Error).message).toBe('目标设备 "mac-mini" (dev-b) 当前离线或不可达')
      return true
    })
  })
})
