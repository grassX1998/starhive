import type { HostAgentTaskConfirmation, HostAgentTaskDigest } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  formatMissionStagesToggleLabel,
  hasMissionStagesExpandable,
} from './missionInlineStages'
import {
  compareTaskUrgency,
  countHostTasks,
  groupMissionTasks,
  hasActivePrCiFailure,
  isTaskAutoMerging,
  isTaskDelivered,
  isTaskRunning,
  matchesTaskFilter,
  partitionHostTasks,
  primaryBadgeLabel,
  secondaryCiBadgeOf,
  secondaryConfirmationBadgeOf,
  taskNeedsAttention,
  taskPrimaryStatus,
  workspaceModeBadgeLabel,
} from './taskDigestStatus'

function makeConf(
  chatId: string,
  patch: Partial<HostAgentTaskConfirmation> = {},
): HostAgentTaskConfirmation {
  return {
    id: `conf:${chatId}`,
    taskRef: { chatId, title: '默认任务', projectPath: '/workspace/starhive' },
    category: 'pr_merge',
    state: 'pending',
    summary: '自动交付暂停：存在合并冲突',
    createdAt: '2026-12-04T06:00:00.000Z',
    updatedAt: '2026-12-04T06:00:00.000Z',
    ...patch,
  }
}

function makeTask(patch: Partial<HostAgentTaskDigest> = {}): HostAgentTaskDigest {
  return {
    chatId: 't-default',
    title: '默认任务',
    engine: 'agy',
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

  it('双维独立计数与筛选：运行中且挂待确认同时计入「运行」与「待确认」，已合并挂待回收同时计入「回收」与「待确认」', () => {
    const runningWithConf = makeTask({ chatId: 't-run-conf', turnState: 'running' })
    const subrunningWithConf = makeTask({ chatId: 't-sub-conf', runningSubagents: 2 })
    const autoMergeTask = makeTask({
      chatId: 't-auto',
      prNumber: 40,
      prState: 'open',
      autoMerge: true,
      deliveryPhase: 'watching',
    })
    const blockedRunning = makeTask({
      chatId: 't-blocked',
      turnState: 'running',
      blockedKind: 'question',
    })
    const mergedWithConf = makeTask({ chatId: 't-merged', prNumber: 41, prState: 'merged' })
    const idleTask = makeTask({ chatId: 't-idle' })

    const pendingIds = new Set(['t-run-conf', 't-sub-conf', 't-merged'])
    const counts = countHostTasks(
      [runningWithConf, subrunningWithConf, autoMergeTask, blockedRunning, mergedWithConf, idleTask],
      id => pendingIds.has(id),
    )
    expect(counts).toEqual({
      attention: 4, // t-run-conf + t-sub-conf + t-blocked + t-merged
      running: 3, // t-run-conf + t-sub-conf + t-auto（blockedRunning 不算 running）
      merged: 1, // t-merged
      total: 6,
    })

    expect(matchesTaskFilter(runningWithConf, true, 'running')).toBe(true)
    expect(matchesTaskFilter(runningWithConf, true, 'attention')).toBe(true)
    expect(matchesTaskFilter(subrunningWithConf, true, 'running')).toBe(true)
    expect(matchesTaskFilter(subrunningWithConf, true, 'attention')).toBe(true)
    expect(matchesTaskFilter(autoMergeTask, false, 'running')).toBe(true)
    expect(matchesTaskFilter(blockedRunning, false, 'running')).toBe(false)
    expect(matchesTaskFilter(blockedRunning, false, 'attention')).toBe(true)
    expect(matchesTaskFilter(mergedWithConf, true, 'merged')).toBe(true)
    expect(matchesTaskFilter(mergedWithConf, true, 'attention')).toBe(true)
    expect(matchesTaskFilter(idleTask, false, 'running')).toBe(false)
  })

  it('运行态并列待确认返回次级徽标，且同为运行中时挂待确认的任务排序优先', () => {
    const prConf = makeConf('t-1', { category: 'pr_merge', state: 'pending' })
    const reviewConf = makeConf('t-2', { category: 'review_result', state: 'pending' })
    const repliedConf = makeConf('t-3', { category: 'pr_merge', state: 'replied' })

    expect(secondaryConfirmationBadgeOf('running', prConf)).toBe('PR 待确认')
    expect(secondaryConfirmationBadgeOf('subrunning', reviewConf)).toBe('待验收')
    expect(secondaryConfirmationBadgeOf('auto_merging', prConf)).toBe('PR 待确认')
    expect(secondaryConfirmationBadgeOf('unconfirmed', prConf)).toBeNull()
    expect(secondaryConfirmationBadgeOf('blocked', prConf)).toBeNull()
    expect(secondaryConfirmationBadgeOf('running', repliedConf)).toBeNull()

    const plainRunningNewer = makeTask({
      chatId: 't-plain-run',
      turnState: 'running',
      updatedAt: '2026-12-04T07:00:00.000Z',
    })
    const runningWithConfOlder = makeTask({
      chatId: 't-conf-run',
      turnState: 'running',
      updatedAt: '2026-12-04T06:00:00.000Z',
    })
    const sorted = [plainRunningNewer, runningWithConfOlder].sort((a, b) =>
      compareTaskUrgency(a, a.chatId === 't-conf-run', b, b.chatId === 't-conf-run'),
    )
    expect(sorted.map(t => t.chatId)).toEqual(['t-conf-run', 't-plain-run'])
  })

  it('Mission 状态识别（推进中/已暂停/已完成）与阶段子任务聚合收拢及阻塞上浮', () => {
    const runningMission = makeTask({
      chatId: 'm-1',
      title: '多阶段重构',
      taskKind: 'orchestrator',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 3,
        runningStages: 1,
      },
    })
    const pausedMission = makeTask({
      chatId: 'm-2',
      title: '暂停的 Mission',
      taskKind: 'orchestrator',
      missionProgress: {
        phase: 'paused',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
        failedStages: 1,
      },
    })
    const blockedChild = makeTask({
      chatId: 's-1',
      title: '阶段 2 实现',
      blockedKind: 'approval',
      blockedSummary: '等待审批 shell',
      orchestrator: {
        deviceId: 'd1',
        hostId: 'bot:scn_dev',
        botId: 'bot:scn_dev',
        parentTaskId: 'm-1',
        parentTaskTitle: '多阶段重构',
        milestoneId: 's2',
        boundAt: '2026-12-04T00:00:00.000Z',
      },
    })
    const standalone = makeTask({ chatId: 't-solo', turnState: 'idle' })

    expect(taskPrimaryStatus(runningMission, false)).toBe('running')
    expect(primaryBadgeLabel(runningMission, 'running')).toBe('推进中')
    expect(taskPrimaryStatus(pausedMission, false)).toBe('unconfirmed')
    expect(primaryBadgeLabel(pausedMission, 'unconfirmed')).toBe('阶段失败')

    const grouped = groupMissionTasks([runningMission, blockedChild, pausedMission, standalone], () => false)
    expect(grouped.topLevelTasks.map(t => t.chatId)).toEqual(['m-1', 'm-2', 't-solo'])
    expect(grouped.childrenByMissionId.get('m-1')?.children.map(c => c.chatId)).toEqual(['s-1'])
    const enrichedM1 = grouped.topLevelTasks[0]!
    expect(enrichedM1.blockedKind).toBe('approval')
    expect(enrichedM1.blockedSummary).toContain('阶段 2 实现')
    expect(primaryBadgeLabel(enrichedM1, taskPrimaryStatus(enrichedM1, false))).toBe('阶段待审批')
  })

  it('Plan ↔ Mission 复合条目运行态与已归档 Mission 文案边界对齐左侧栏', () => {
    const completedProgress = {
      phase: 'completed' as const,
      doneMilestones: 0,
      totalMilestones: 0,
      activeChildCount: 0,
      autoAdvanceEnabled: true,
      doneStages: 2,
      totalStages: 2,
    }
    const pausedProgress = {
      ...completedProgress,
      phase: 'paused' as const,
      doneStages: 1,
    }

    // 1) Mission 已完成但 Plan 正在新一轮对话运行中：判为 running，不被压成 merged
    const compositePlanRunning = makeTask({
      chatId: 'plan-1',
      taskIntent: 'plan',
      managedMissionId: 'mission-1',
      turnState: 'running',
      missionProgress: completedProgress,
    })
    expect(taskPrimaryStatus(compositePlanRunning, false)).toBe('running')
    expect(isTaskRunning(compositePlanRunning)).toBe(true)
    expect(primaryBadgeLabel(compositePlanRunning, 'running')).toBe('运行中')

    // 2) Mission 处于 planning 但 Plan 有后台子任务运行中：判为 subrunning
    const compositePlanSubrunning = makeTask({
      chatId: 'plan-2',
      taskIntent: 'plan',
      managedMissionId: 'mission-2',
      turnState: 'idle',
      runningSubagents: 2,
      missionProgress: { ...completedProgress, phase: 'planning', doneStages: 0 },
    })
    expect(taskPrimaryStatus(compositePlanSubrunning, false)).toBe('subrunning')
    expect(isTaskRunning(compositePlanSubrunning)).toBe(true)
    expect(primaryBadgeLabel(compositePlanSubrunning, 'subrunning')).toBe('子任务运行中 (2)')

    // 3) Mission 处于 paused / waiting_decision / 失败阶段时，即使 Plan running 仍优先判为 unconfirmed
    const compositeMissionPaused = makeTask({
      chatId: 'plan-3',
      taskIntent: 'plan',
      managedMissionId: 'mission-3',
      turnState: 'running',
      missionProgress: pausedProgress,
    })
    expect(taskPrimaryStatus(compositeMissionPaused, false)).toBe('unconfirmed')
    expect(isTaskRunning(compositeMissionPaused)).toBe(false)
    expect(primaryBadgeLabel(compositeMissionPaused, 'unconfirmed')).toBe('已暂停')

    // 4) 关联 Mission 已归档、Plan 仍未归档（有 managedMissionId 但无 missionProgress）：文案弱化为「已孵化方案」
    const orphanPlan = makeTask({
      chatId: 'plan-archived-mission',
      taskIntent: 'plan',
      managedMissionId: 'mission-gone',
      turnState: 'idle',
    })
    expect(taskPrimaryStatus(orphanPlan, false)).toBe('idle')
    expect(primaryBadgeLabel(orphanPlan, 'idle')).toBe('已孵化方案')

    // 未孵化 Mission 的普通 Plan 仍显示「方案待拍板」
    const freshPlan = makeTask({ chatId: 'plan-fresh', taskIntent: 'plan', turnState: 'idle' })
    expect(primaryBadgeLabel(freshPlan, 'idle')).toBe('方案待拍板')
  })

  it('partitionHostTasks 严格按 5 组语义分区并准确展示 idle 主徽标', () => {
    const cases: Array<{
      task: HostAgentTaskDigest
      conf?: boolean
      group: 'attention' | 'running' | 'review' | 'idle' | 'completed'
      badge: string
      needsAttention: boolean
    }> = [
      {
        task: makeTask({ chatId: 't-run-plan', turnState: 'running', taskIntent: 'plan' }),
        group: 'running',
        badge: '运行中',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-idle-wt', turnState: 'idle', branch: 'task/abc' }),
        group: 'idle',
        badge: '空闲',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-open-pr', turnState: 'idle', prNumber: 48, prState: 'open' }),
        group: 'idle',
        badge: 'PR 待合并',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-draft-pr', turnState: 'idle', prNumber: 49, prState: 'open', prDraft: true }),
        group: 'idle',
        badge: 'PR 草稿',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-open-pr-ci-fail', turnState: 'idle', prNumber: 50, prState: 'open', ciState: 'failed' }),
        group: 'attention',
        badge: 'PR 待合并',
        needsAttention: true,
      },
      {
        task: makeTask({ chatId: 't-closed-unmerged', turnState: 'idle', prNumber: 51, prState: 'closed', mergedLocally: false }),
        group: 'attention',
        badge: '空闲',
        needsAttention: true,
      },
      {
        task: makeTask({ chatId: 't-stalled', turnState: 'idle', taskIntent: 'ops', recycleStalled: true }),
        group: 'attention',
        badge: '空闲',
        needsAttention: true,
      },
      {
        task: makeTask({ chatId: 't-plan-idle', turnState: 'idle', taskIntent: 'plan' }),
        group: 'review',
        badge: '方案待拍板',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-explore-idle', turnState: 'idle', taskIntent: 'explore' }),
        group: 'review',
        badge: '调研完成',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-merged-pr', turnState: 'idle', prNumber: 52, prState: 'merged' }),
        group: 'completed',
        badge: '已合并',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-merged-local', turnState: 'idle', mergedLocally: true }),
        group: 'completed',
        badge: '已合并',
        needsAttention: false,
      },
      {
        task: makeTask({
          chatId: 't-mission-done',
          turnState: 'idle',
          taskKind: 'orchestrator',
          missionProgress: {
            phase: 'completed',
            doneMilestones: 2,
            totalMilestones: 2,
            activeChildCount: 0,
            autoAdvanceEnabled: true,
          },
        }),
        group: 'completed',
        badge: '已完成',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-ops-done', turnState: 'idle', taskIntent: 'ops' }),
        group: 'completed',
        badge: '空闲',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-auto-recycle', turnState: 'idle', autoRecycleAt: '2026-12-16T08:00:00.000Z' }),
        group: 'completed',
        badge: '空闲',
        needsAttention: false,
      },
      {
        task: makeTask({ chatId: 't-offline', turnState: 'offline', isRemote: true, deviceHostname: 'mac-mini' }),
        group: 'idle',
        badge: '离线',
        needsAttention: false,
      },
    ]

    const groups = partitionHostTasks(
      cases.map(c => c.task),
      chatId => cases.find(c => c.task.chatId === chatId)?.conf === true,
    )
    expect(groups.map(g => g.key)).toEqual(['attention', 'running', 'review', 'idle', 'completed'])

    const actualGroupById = new Map<string, string>()
    for (const g of groups) {
      for (const t of g.tasks) actualGroupById.set(t.chatId, g.key)
    }
    for (const c of cases) {
      const conf = c.conf === true
      expect(actualGroupById.get(c.task.chatId), c.task.chatId).toBe(c.group)
      const status = taskPrimaryStatus(c.task, conf)
      expect(primaryBadgeLabel(c.task, status), c.task.chatId).toBe(c.badge)
      expect(taskNeedsAttention(c.task, conf), c.task.chatId).toBe(c.needsAttention)
    }
  })

  it('isTaskDelivered 与工作区徽标正确投影非 Git copy 已回写与未回写状态', () => {
    const copyApplied = makeTask({
      chatId: 't-copy-done',
      workspaceMode: 'copy',
      vcsKind: 'non-git',
      appliedCopyAt: '2026-12-16T08:00:00.000Z',
      hasUnappliedCopyChanges: false,
    })
    const copyDirtyAfterApply = makeTask({
      chatId: 't-copy-dirty',
      workspaceMode: 'copy',
      vcsKind: 'non-git',
      appliedCopyAt: '2026-12-16T08:00:00.000Z',
      hasUnappliedCopyChanges: true,
    })
    const inplaceIdle = makeTask({
      chatId: 't-inplace',
      workspaceMode: 'inplace',
      vcsKind: 'non-git',
    })

    expect(isTaskDelivered(copyApplied)).toBe(true)
    expect(isTaskDelivered(copyDirtyAfterApply)).toBe(false)
    expect(isTaskDelivered(inplaceIdle)).toBe(false)
    expect(taskPrimaryStatus(copyApplied, false)).toBe('merged')
    expect(primaryBadgeLabel(copyApplied, 'merged')).toBe('已回写')
    expect(matchesTaskFilter(copyApplied, false, 'merged')).toBe(true)
    expect(matchesTaskFilter(copyDirtyAfterApply, false, 'merged')).toBe(false)
    expect(countHostTasks([copyApplied, copyDirtyAfterApply, inplaceIdle], () => false).merged).toBe(1)

    const groups = partitionHostTasks([copyApplied, copyDirtyAfterApply], () => false)
    expect(groups.find(g => g.key === 'completed')?.tasks.map(t => t.chatId)).toEqual(['t-copy-done'])
    expect(groups.find(g => g.key === 'idle')?.tasks.map(t => t.chatId)).toEqual(['t-copy-dirty'])

    expect(workspaceModeBadgeLabel('copy')).toBe('副本隔离')
    expect(workspaceModeBadgeLabel('inplace')).toBe('主目录')
    expect(workspaceModeBadgeLabel('worktree')).toBe('Worktree')
    expect(workspaceModeBadgeLabel(undefined)).toBeNull()
  })

  it('waiting_trigger 语义徽标返回「等待触发」且保留在 running 分区，阶段折叠按钮文案使用真实阶段数', () => {
    const waitingTask = makeTask({
      chatId: 't-waiting-gate',
      turnState: 'idle',
      taskKind: 'orchestrator',
      missionProgress: {
        phase: 'waiting_trigger',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        waitingReason: '等待 15:30 盘后时间门禁',
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 6,
        runningStages: 1,
      },
    })
    const status = taskPrimaryStatus(waitingTask, false)
    expect(status).toBe('running')
    expect(primaryBadgeLabel(waitingTask, status)).toBe('等待触发')
    expect(partitionHostTasks([waitingTask], () => false).map(g => g.key)).toEqual(['running'])

    expect(hasMissionStagesExpandable(waitingTask.missionProgress, 0)).toBe(true)
    expect(formatMissionStagesToggleLabel(false, waitingTask.missionProgress, 0)).toBe('▸ 阶段 0/6')
    expect(formatMissionStagesToggleLabel(true, waitingTask.missionProgress, 0)).toBe('▾ 阶段 0/6')
    expect(
      formatMissionStagesToggleLabel(
        false,
        { ...waitingTask.missionProgress!, phase: 'running', doneStages: 3, totalStages: 9 },
        1,
      ),
    ).toBe('▸ 阶段 3/9')
    expect(formatMissionStagesToggleLabel(false, undefined, 2)).toBe('▸ 2 活跃子任务')
    expect(hasMissionStagesExpandable(undefined, 0)).toBe(false)
  })

  it('groupMissionTasks 复用 Protocol 折叠器支持跨项目双向 ownerPlanChatId 配对、missionId 兜底与智能 defaultFace', () => {
    const planRunningMission = makeTask({
      chatId: 'plan-run',
      projectPath: '/repo/alpha',
      taskIntent: 'plan',
      turnState: 'idle',
      updatedAt: '2026-12-16T09:00:00.000Z',
    })
    const missionRunning = makeTask({
      chatId: 'miss-run',
      projectPath: '/repo/beta',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-run',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
        runningStages: 1,
      },
      updatedAt: '2026-12-16T09:05:00.000Z',
    })
    const stageChild = makeTask({
      chatId: 'stage-cross-proj',
      projectPath: '/repo/beta',
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'mission:miss-run',
        parentTaskId: 'miss-run',
        parentTaskTitle: '跨项目 Mission',
        milestoneId: 's1',
        boundAt: '2026-12-16T09:05:30.000Z',
      },
      turnState: 'running',
      updatedAt: '2026-12-16T09:06:00.000Z',
    })
    const planDraftBlocked = makeTask({
      chatId: 'plan-draft',
      projectPath: '/repo/alpha',
      taskIntent: 'plan',
      managedMissionId: 'miss-draft',
      blockedKind: 'approval',
      blockedSummary: '等待批准方案',
      updatedAt: '2026-12-16T09:01:00.000Z',
    })
    const missionDraft = makeTask({
      chatId: 'miss-draft',
      projectPath: '/repo/alpha',
      taskKind: 'orchestrator',
      missionProgress: {
        phase: 'paused',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
      },
      updatedAt: '2026-12-16T09:02:00.000Z',
    })

    const grouped = groupMissionTasks(
      [planRunningMission, missionRunning, stageChild, planDraftBlocked, missionDraft],
      () => false,
    )
    expect(grouped.topLevelTasks.map(t => t.chatId)).toEqual(['plan-run', 'plan-draft'])
    expect(grouped.boundMissionByPlanId.get('plan-run')?.chatId).toBe('miss-run')
    expect(grouped.childrenByMissionId.get('plan-run')?.children.map(c => c.chatId)).toEqual([
      'stage-cross-proj',
    ])
    expect(grouped.defaultFaceByPlanId.get('plan-run')).toBe('mission')
    expect(grouped.defaultFaceByPlanId.get('plan-draft')).toBe('plan')
  })
})
