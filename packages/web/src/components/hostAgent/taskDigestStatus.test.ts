import type { HostAgentTaskDigest } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  compareTaskUrgency,
  hasActivePrCiFailure,
  isTaskAutoMerging,
  matchesTaskFilter,
  primaryBadgeLabel,
  secondaryCiBadgeOf,
  taskPrimaryStatus,
} from './taskDigestStatus'

function makeTask(patch: Partial<HostAgentTaskDigest> = {}): HostAgentTaskDigest {
  return {
    chatId: 't-default',
    title: '默认任务',
    engine: 'claude',
    projectPath: '/workspace/starhive',
    turnState: 'idle',
    updatedAt: '2026-12-04T06:00:00.000Z',
    ...patch,
  }
}

describe('taskDigestStatus', () => {
  it('按执行/介入态优先级判定主徽章：待决策 > 运行中 > 子任务运行中 > 自动合并中 > 待验收 > 已合并 > 空闲', () => {
    const blockedAndRunning = makeTask({
      turnState: 'running',
      blockedKind: 'question',
      runningSubagents: 2,
      prNumber: 10,
      prState: 'open',
      ciState: 'failed',
      autoMerge: true,
    })
    expect(taskPrimaryStatus(blockedAndRunning, true)).toBe('blocked')
    expect(primaryBadgeLabel(blockedAndRunning, 'blocked')).toBe('待作答')

    const runningWithFailedCiAndConf = makeTask({
      turnState: 'running',
      runningSubagents: 1,
      prNumber: 11,
      prState: 'open',
      ciState: 'failed',
    })
    expect(taskPrimaryStatus(runningWithFailedCiAndConf, true)).toBe('running')
    expect(primaryBadgeLabel(runningWithFailedCiAndConf, 'running')).toBe('运行中')
    expect(secondaryCiBadgeOf(runningWithFailedCiAndConf)).toEqual({ label: 'CI 失败', tone: 'err' })

    const subrunningTask = makeTask({
      turnState: 'idle',
      runningSubagents: 2,
      runningBgTasks: 1,
      prNumber: 12,
      prState: 'open',
      autoMerge: true,
      deliveryPhase: 'watching',
    })
    expect(taskPrimaryStatus(subrunningTask, true)).toBe('subrunning')
    expect(primaryBadgeLabel(subrunningTask, 'subrunning')).toBe('子任务运行中 (3)')

    const autoMergeTask = makeTask({
      turnState: 'idle',
      prNumber: 13,
      prState: 'open',
      autoMerge: true,
      deliveryPhase: 'watching',
      ciState: 'running',
    })
    expect(taskPrimaryStatus(autoMergeTask, true)).toBe('auto_merging')
    expect(primaryBadgeLabel(autoMergeTask, 'auto_merging')).toBe('自动合并中')

    const unconfirmedTask = makeTask({ turnState: 'idle' })
    expect(taskPrimaryStatus(unconfirmedTask, true)).toBe('unconfirmed')

    const mergedTask = makeTask({ turnState: 'idle', prNumber: 14, prState: 'merged' })
    expect(taskPrimaryStatus(mergedTask, false)).toBe('merged')

    const idleTask = makeTask({ turnState: 'idle' })
    expect(taskPrimaryStatus(idleTask, false)).toBe('idle')
  })

  it('精确区分「自动合并中」与 Draft PR / 仅自动修 CI watching / 暂停 / CI 失败', () => {
    expect(
      isTaskAutoMerging(
        makeTask({
          prNumber: 20,
          prState: 'open',
          autoMerge: true,
          deliveryPhase: 'watching',
          ciState: 'pending',
        }),
      ),
    ).toBe(true)

    expect(
      isTaskAutoMerging(
        makeTask({
          prNumber: 20,
          prState: 'open',
          autoMerge: true,
          deliveryPhase: 'merging',
          ciState: 'passed',
        }),
      ),
    ).toBe(true)

    // Draft PR 不视为自动合并中
    expect(
      isTaskAutoMerging(
        makeTask({
          prNumber: 21,
          prState: 'open',
          prDraft: true,
          autoMerge: true,
          deliveryPhase: 'watching',
        }),
      ),
    ).toBe(false)

    // 仅开启 autoFixCi 的 watching（autoMerge 未开启）不视为自动合并中
    expect(
      isTaskAutoMerging(
        makeTask({
          prNumber: 22,
          prState: 'open',
          deliveryPhase: 'watching',
          ciState: 'running',
        }),
      ),
    ).toBe(false)

    // 托管暂停或 CI 已失败时不视为自动合并中
    expect(
      isTaskAutoMerging(
        makeTask({
          prNumber: 23,
          prState: 'open',
          autoMerge: true,
          deliveryPhase: 'paused',
        }),
      ),
    ).toBe(false)
    expect(
      isTaskAutoMerging(
        makeTask({
          prNumber: 24,
          prState: 'open',
          autoMerge: true,
          deliveryPhase: 'watching',
          ciState: 'failed',
        }),
      ),
    ).toBe(false)
  })

  it('无 PR 时不误报基线历史 CI 失败，且不提升紧迫度排序', () => {
    const noPrCiFail = makeTask({
      chatId: 't-nopr',
      ciState: 'failed',
      updatedAt: '2026-12-04T05:00:00.000Z',
    })
    const openPrCiFail = makeTask({
      chatId: 't-pr-fail',
      prNumber: 30,
      prState: 'open',
      ciState: 'failed',
      updatedAt: '2026-12-04T04:00:00.000Z',
    })
    const runningTask = makeTask({
      chatId: 't-run',
      turnState: 'running',
      updatedAt: '2026-12-04T03:00:00.000Z',
    })
    const newerIdle = makeTask({
      chatId: 't-idle-new',
      updatedAt: '2026-12-04T06:00:00.000Z',
    })

    expect(hasActivePrCiFailure(noPrCiFail)).toBe(false)
    expect(secondaryCiBadgeOf(noPrCiFail)).toBeNull()
    expect(hasActivePrCiFailure(openPrCiFail)).toBe(true)
    expect(secondaryCiBadgeOf(openPrCiFail)).toEqual({ label: 'CI 失败', tone: 'err' })

    const sorted = [noPrCiFail, newerIdle, openPrCiFail, runningTask].sort((a, b) =>
      compareTaskUrgency(a, false, b, false),
    )
    expect(sorted.map(t => t.chatId)).toEqual(['t-run', 't-pr-fail', 't-idle-new', 't-nopr'])
  })

  it('KPI 运行筛选包含运行中、子任务运行中与自动合并中', () => {
    expect(matchesTaskFilter('running', 'running')).toBe(true)
    expect(matchesTaskFilter('subrunning', 'running')).toBe(true)
    expect(matchesTaskFilter('auto_merging', 'running')).toBe(true)
    expect(matchesTaskFilter('idle', 'running')).toBe(false)
    expect(matchesTaskFilter('blocked', 'attention')).toBe(true)
    expect(matchesTaskFilter('unconfirmed', 'attention')).toBe(true)
    expect(matchesTaskFilter('merged', 'merged')).toBe(true)
  })
})
