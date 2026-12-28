import type { TaskDeliveryState, TaskRemoteStatus } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  computeUnknownMergeBackoffMs,
  consumeTransientMergeRetry,
  isBrokerFallbackMergeReady,
  isMergeConflictError,
  isPrMergeabilityUnknown,
  isTransientMergeError,
  shouldResetFixPhaseToWatching,
} from './autopilotPolicy.js'
import { ScmError } from './errors.js'

function makeBaseState(overrides: Partial<TaskDeliveryState> = {}): TaskDeliveryState {
  return {
    phase: 'watching',
    policy: {
      autoMerge: true,
      autoMergeMode: 'broker_fallback',
      mergeMethod: 'squash',
      autoFixCi: true,
      autoResolveConflict: true,
      conflictStrategy: 'merge',
      maxCiFixRounds: 6,
      maxConflictRounds: 5,
    },
    ciFixRounds: 0,
    conflictRounds: 0,
    updatedAt: '2026-12-04T08:00:00.000Z',
    ...overrides,
  }
}

function makeStatus(pr: NonNullable<TaskRemoteStatus['pr']>): TaskRemoteStatus {
  return {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'org/repo',
    branch: 'feat/test',
    baseBranch: 'main',
    headSha: 'sha-1',
    pr,
    ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
    mergedIntoBase: false,
    syncedAt: '2026-12-04T08:00:00.000Z',
  }
}

describe('autopilotPolicy', () => {
  it('isMergeConflictError 准确区分合并冲突、瞬时错误与权限/规则阻塞错误', () => {
    expect(
      isMergeConflictError(
        new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Pull Request has merge conflicts', 405),
      ),
    ).toBe(true)
    expect(isMergeConflictError(new Error('Pull Request is not mergeable'))).toBe(true)
    expect(
      isMergeConflictError(new ScmError('CONFLICT', 'GitHub 请求冲突或校验失败：Merge conflict', 409)),
    ).toBe(true)
    expect(
      isMergeConflictError(
        new ScmError('BAD_REQUEST', '合并 GitLab Merge Request 失败：Branch cannot be merged', 406),
      ),
    ).toBe(true)
    expect(
      isMergeConflictError(new ScmError('CONFLICT', 'GitHub 请求冲突或校验失败：HTTP 409', 409)),
    ).toBe(true)
    expect(
      isMergeConflictError(new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：HTTP 405', 405)),
    ).toBe(true)

    // 权限、规则、非冲突错误不得误判为合并冲突
    expect(
      isMergeConflictError(
        new ScmError('UNAUTHORIZED', 'GitHub 鉴权或权限不足：Resource not accessible by integration', 403),
      ),
    ).toBe(false)
    expect(
      isMergeConflictError(
        new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Required status check "ci" is expected.', 405),
      ),
    ).toBe(false)
    expect(
      isMergeConflictError(
        new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：At least 1 approving review is required', 405),
      ),
    ).toBe(false)
    expect(
      isMergeConflictError(
        new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Squash merges are not allowed on this repository', 405),
      ),
    ).toBe(false)
    expect(
      isMergeConflictError(
        new ScmError(
          'BAD_REQUEST',
          '合并 GitLab Merge Request 失败：Branch cannot be merged because pipeline must succeed',
          405,
        ),
      ),
    ).toBe(false)
    expect(isMergeConflictError(new ScmError('NOT_FOUND', 'PR not found', 404))).toBe(false)

    // 瞬时合并错误归入 transient
    expect(
      isTransientMergeError('Base branch was modified. Review and try the merge again.'),
    ).toBe(true)
    expect(isTransientMergeError('SHA does not match HEAD of source branch')).toBe(true)
    expect(
      isMergeConflictError(
        new ScmError(
          'CONFLICT',
          'GitHub 请求冲突或校验失败：Base branch was modified. Review and try the merge again.',
          409,
        ),
      ),
    ).toBe(false)
  })

  it('mergeState=unknown 与缺省可合并字段不视为立即就绪，且退避计算与阶段重置符合预期', () => {
    const unknownPr = {
      number: 42,
      title: 'PR',
      url: 'https://github.com/org/repo/pull/42',
      state: 'open' as const,
      draft: false,
      mergeState: 'unknown' as const,
    }
    expect(isPrMergeabilityUnknown(unknownPr)).toBe(true)
    expect(isBrokerFallbackMergeReady(makeBaseState(), makeStatus(unknownPr), unknownPr)).toBe(false)

    const missingFieldsPr = {
      number: 42,
      title: 'PR',
      url: 'https://github.com/org/repo/pull/42',
      state: 'open' as const,
      draft: false,
    }
    expect(isPrMergeabilityUnknown(missingFieldsPr)).toBe(true)
    expect(
      isBrokerFallbackMergeReady(makeBaseState(), makeStatus(missingFieldsPr), missingFieldsPr),
    ).toBe(false)

    const cleanPr = {
      ...missingFieldsPr,
      mergeable: true,
      hasConflicts: false,
      mergeState: 'clean' as const,
    }
    expect(isPrMergeabilityUnknown(cleanPr)).toBe(false)
    expect(isBrokerFallbackMergeReady(makeBaseState(), makeStatus(cleanPr), cleanPr)).toBe(true)

    expect(computeUnknownMergeBackoffMs(1)).toBe(3_000)
    expect(computeUnknownMergeBackoffMs(2)).toBe(6_000)
    expect(computeUnknownMergeBackoffMs(3)).toBe(12_000)
    expect(computeUnknownMergeBackoffMs(9)).toBe(12_000)

    const resolvingState = makeBaseState({
      phase: 'resolving_conflict',
      lastHandledConflictKey: 'sha-1:base-1',
    })
    expect(shouldResetFixPhaseToWatching(resolvingState, 'sha-1')).toBe(false)
    expect(shouldResetFixPhaseToWatching(resolvingState, 'sha-2')).toBe(true)
    expect(shouldResetFixPhaseToWatching(resolvingState, undefined)).toBe(false)
  })

  it.each<{
    label: string
    state: TaskDeliveryState
    incoming: Pick<TaskRemoteStatus, 'ci' | 'pr'>
    expected: boolean
  }>([
    {
      label: 'fixing_ci 下 headSha 未变但远端 CI 已 passed -> 切回 watching',
      state: makeBaseState({ phase: 'fixing_ci', lastHandledCiSha: 'sha-1' }),
      incoming: {
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        pr: { number: 42, title: 'PR', url: 'https://github.com/org/repo/pull/42', state: 'open', draft: false },
      },
      expected: true,
    },
    {
      label: 'fixing_ci 下 headSha 未变且 CI 仍 failed -> 保持 fixing_ci',
      state: makeBaseState({ phase: 'fixing_ci', lastHandledCiSha: 'sha-1' }),
      incoming: {
        ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
        pr: { number: 42, title: 'PR', url: 'https://github.com/org/repo/pull/42', state: 'open', draft: false },
      },
      expected: false,
    },
    {
      label: 'resolving_conflict 下 headSha 未变但冲突已解除且可合并 -> 切回 watching',
      state: makeBaseState({ phase: 'resolving_conflict', lastHandledConflictKey: 'sha-1:base-1' }),
      incoming: {
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        pr: {
          number: 42,
          title: 'PR',
          url: 'https://github.com/org/repo/pull/42',
          state: 'open',
          draft: false,
          hasConflicts: false,
          mergeable: true,
        },
      },
      expected: true,
    },
    {
      label: 'resolving_conflict 由 merge_api 触发且 headSha 未变时，不因陈旧 PR 元数据误切回 watching',
      state: makeBaseState({
        phase: 'resolving_conflict',
        lastHandledConflictKey: 'sha-1:base-1:merge_api',
      }),
      incoming: {
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        pr: {
          number: 42,
          title: 'PR',
          url: 'https://github.com/org/repo/pull/42',
          state: 'open',
          draft: false,
          hasConflicts: false,
          mergeable: true,
        },
      },
      expected: false,
    },
    {
      label: 'resolving_conflict 下 headSha 未变且仍有冲突或不可合并 -> 保持 resolving_conflict',
      state: makeBaseState({ phase: 'resolving_conflict', lastHandledConflictKey: 'sha-1:base-1' }),
      incoming: {
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        pr: {
          number: 42,
          title: 'PR',
          url: 'https://github.com/org/repo/pull/42',
          state: 'open',
          draft: false,
          hasConflicts: true,
          mergeable: false,
        },
      },
      expected: false,
    },
  ])('shouldResetFixPhaseToWatching 远端自愈判定：$label', ({ state, incoming, expected }) => {
    expect(shouldResetFixPhaseToWatching(state, 'sha-1', incoming)).toBe(expected)
  })

  it.each<{ label: string; error: unknown; expected: boolean }>([
    {
      label: 'SERVICE_UNAVAILABLE HTTP timeout',
      error: new ScmError('SERVICE_UNAVAILABLE', 'HTTP request timed out after 30000ms'),
      expected: true,
    },
    {
      label: 'SERVICE_UNAVAILABLE 502',
      error: new ScmError('SERVICE_UNAVAILABLE', 'GitHub 服务暂时不可用：Bad Gateway', 502),
      expected: true,
    },
    {
      label: 'SERVICE_UNAVAILABLE 429',
      error: new ScmError('SERVICE_UNAVAILABLE', 'GitHub 服务暂时不可用：Too Many Requests', 429),
      expected: true,
    },
    {
      label: '409 concurrent base modified',
      error: new ScmError(
        'CONFLICT',
        'GitHub 请求冲突或校验失败：Base branch was modified. Review and try the merge again.',
        409,
      ),
      expected: true,
    },
    {
      label: 'plain network disconnect error',
      error: new Error('HTTP response closed prematurely'),
      expected: true,
    },
    {
      label: 'string concurrent message (backward compat)',
      error: 'Head branch was modified. Review and try the merge again.',
      expected: true,
    },
    {
      label: 'local proxy missing http_proxy config',
      error: new ScmError(
        'SERVICE_UNAVAILABLE',
        '代理模式已设置为强制走代理，但设备上未配置 http_proxy / https_proxy',
      ),
      expected: false,
    },
    {
      label: 'local invalid proxy URL',
      error: new ScmError('SERVICE_UNAVAILABLE', 'invalid HTTP proxy URL: http://bad'),
      expected: false,
    },
    {
      label: 'local unsupported proxy protocol',
      error: new ScmError('SERVICE_UNAVAILABLE', 'unsupported proxy protocol: ftp:'),
      expected: false,
    },
    {
      label: '401 unauthorized',
      error: new ScmError('UNAUTHORIZED', 'Bad credentials', 401),
      expected: false,
    },
    {
      label: '403 forbidden',
      error: new ScmError('UNAUTHORIZED', 'Resource not accessible by integration', 403),
      expected: false,
    },
    {
      label: '404 not found',
      error: new ScmError('NOT_FOUND', 'PR not found', 404),
      expected: false,
    },
    {
      label: '405 not mergeable',
      error: new ScmError('BAD_REQUEST', 'Pull Request is not mergeable', 405),
      expected: false,
    },
    {
      label: '406 not acceptable',
      error: new ScmError('BAD_REQUEST', 'Branch cannot be merged', 406),
      expected: false,
    },
    {
      label: '422 unprocessable entity',
      error: new ScmError('CONFLICT', 'Validation Failed', 422),
      expected: false,
    },
    {
      label: '409 non-concurrent conflict',
      error: new ScmError('CONFLICT', 'GitHub 请求冲突或校验失败：Merge conflict', 409),
      expected: false,
    },
  ])('isTransientMergeError 边界判定：$label -> $expected', ({ error, expected }) => {
    expect(isTransientMergeError(error)).toBe(expected)
  })

  it('consumeTransientMergeRetry 默认最多重试 3 次（总计 4 次尝试）', () => {
    const retries = new Map<string, { key: string; count: number }>()
    expect(consumeTransientMergeRetry(retries, 'c1', '42:sha1')).toEqual({
      canRetry: true,
      count: 1,
    })
    expect(consumeTransientMergeRetry(retries, 'c1', '42:sha1')).toEqual({
      canRetry: true,
      count: 2,
    })
    expect(consumeTransientMergeRetry(retries, 'c1', '42:sha1')).toEqual({
      canRetry: true,
      count: 3,
    })
    expect(consumeTransientMergeRetry(retries, 'c1', '42:sha1')).toEqual({
      canRetry: false,
      count: 4,
    })
    expect(retries.has('c1')).toBe(false)
  })
})
