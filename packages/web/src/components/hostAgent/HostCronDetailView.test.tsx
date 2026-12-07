// @vitest-environment jsdom
import type {
  CronJob,
  CronRunRecord,
  HostAgentScope,
  HostAgentTaskDigest,
  HostProposal,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HostCronDetailView, resolveCronActiveTasks } from './HostCronDetailView'
import { HostGovernancePanel } from './HostGovernancePanel'

const PROJECT_SCOPE: HostAgentScope = { kind: 'project', projectPath: '/workspace/starhive' }

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'cron-1',
    scope: PROJECT_SCOPE,
    name: '每日凌晨架构检查',
    description: '扫描最近提交中的并发竞态与架构边界问题',
    enabled: true,
    trigger: { kind: 'schedule', expr: '0 3 * * *', timezone: 'Asia/Shanghai' },
    gate: { requireGitChangesSinceLastRun: true },
    action: {
      mode: 'proposal',
      engine: 'claude',
      model: 'claude-sonnet-4-6',
      promptTemplate: '请检查过去 24 小时的代码变更：\n1. 是否存在并发竞态\n2. 是否违反分层边界',
    },
    guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
    createdAt: '2026-04-14T00:00:00.000Z',
    updatedAt: '2026-04-14T03:05:00.000Z',
    lastRunAt: '2026-04-14T03:00:00.000Z',
    lastStatus: 'scouted',
    lastSummary: '调研完成，产出 1 条待确认提案',
    nextRunAt: '2026-04-15T03:00:00.000Z',
    consecutiveFailures: 0,
    ...overrides,
  }
}

function makeTask(overrides: Partial<HostAgentTaskDigest> = {}): HostAgentTaskDigest {
  return {
    chatId: 'task-exec-1',
    title: '修复重连竞态问题',
    engine: 'claude',
    projectPath: '/workspace/starhive',
    turnState: 'running',
    branch: 'task/fix-race',
    prNumber: 128,
    prState: 'open',
    ciState: 'running',
    updatedAt: '2026-04-14T04:10:00.000Z',
    ...overrides,
  }
}

function makeProposal(overrides: Partial<HostProposal> = {}): HostProposal {
  return {
    id: 'prop-1',
    hostId: 'host-dev',
    scope: PROJECT_SCOPE,
    status: 'dispatched',
    title: '消除重连竞态',
    category: 'bug',
    severity: 'high',
    fingerprint: 'bug:race',
    summary: '重连期间可能触发重复订阅',
    context: 'src/conn.ts',
    proposedPlan: '增加幂等锁',
    affectedFiles: ['src/conn.ts'],
    sourceCronJobId: 'cron-1',
    dispatchedTaskChatId: 'task-exec-1',
    createdAt: '2026-04-14T03:02:00.000Z',
    updatedAt: '2026-04-14T03:10:00.000Z',
    ...overrides,
  }
}

function makeRun(overrides: Partial<CronRunRecord> = {}): CronRunRecord {
  return {
    runId: 'run-1',
    jobId: 'cron-1',
    scope: PROJECT_SCOPE,
    triggerSource: 'schedule',
    status: 'scouted',
    startedAt: '2026-04-14T03:00:00.000Z',
    finishedAt: '2026-04-14T03:02:30.000Z',
    durationMs: 150_000,
    scoutChatId: 'scout-closed-1',
    proposalIds: ['prop-1'],
    summary: '调研完成，产出 1 条提案',
    ...overrides,
  }
}

afterEach(() => cleanup())

describe('resolveCronActiveTasks', () => {
  it('按 sourceCronJobId 关联未归档任务并过滤已归档任务，同时按 updatedAt 倒序排列', () => {
    const proposals: HostProposal[] = [
      makeProposal({ id: 'p1', sourceCronJobId: 'cron-1', dispatchedTaskChatId: 'task-1' }),
      makeProposal({ id: 'p2', sourceCronJobId: 'cron-1', dispatchedTaskChatId: 'task-archived' }),
      makeProposal({ id: 'p3', sourceCronJobId: 'cron-2', dispatchedTaskChatId: 'task-other' }),
    ]
    const tasks: HostAgentTaskDigest[] = [
      makeTask({ chatId: 'task-1', title: '较早任务', updatedAt: '2026-04-14T04:00:00.000Z' }),
      makeTask({ chatId: 'task-scout', title: '运行中调研', updatedAt: '2026-04-14T05:00:00.000Z' }),
      makeTask({ chatId: 'task-other', title: '其他定时任务触发', updatedAt: '2026-04-14T06:00:00.000Z' }),
    ]
    const runs: CronRunRecord[] = [makeRun({ jobId: 'cron-1', scoutChatId: 'task-scout' })]

    const res = resolveCronActiveTasks('cron-1', proposals, tasks, runs)
    expect(res.map(r => r.task.chatId)).toEqual(['task-scout', 'task-1'])
    expect(res[1]?.proposalTitle).toBe('消除重连竞态')
  })
})

describe('HostGovernancePanel', () => {
  it('使用「定时任务」文案，支持点击卡片查看详情且开关与立即运行按钮隔离冒泡', () => {
    const onInspectCron = vi.fn()
    const onToggleCron = vi.fn(async () => undefined)
    const onRunCronNow = vi.fn(async () => undefined)

    render(
      <HostGovernancePanel
        jobs={[makeJob(), makeJob({ id: 'cron-2', name: '周度依赖清理', enabled: false })]}
        tasks={[makeTask()]}
        proposals={[makeProposal()]}
        recentRuns={[makeRun()]}
        activeCanvasId="cron:cron-1"
        memoryDraft=""
        compression={undefined}
        disabled={false}
        isRunning={false}
        onInspectCron={onInspectCron}
        onToggleCron={onToggleCron}
        onRunCronNow={onRunCronNow}
        onManageCrons={vi.fn()}
        onOpenMemoryEditor={vi.fn()}
        onCompressContext={vi.fn(async () => undefined)}
      />,
    )

    expect(screen.getByText('定时任务与记忆')).toBeTruthy()
    expect(screen.getByText('定时任务（1/2）')).toBeTruthy()
    expect(screen.getByText('1 个未归档任务')).toBeTruthy()
    expect(screen.queryByText(/巡检任务/)).toBeNull()
    expect(screen.queryByRole('button', { name: '立即巡检' })).toBeNull()

    // 点击开关不应触发卡片详情查看
    fireEvent.click(screen.getByRole('switch', { name: '切换定时任务 每日凌晨架构检查' }))
    expect(onToggleCron).toHaveBeenCalledWith('cron-1', false)
    expect(onInspectCron).not.toHaveBeenCalled()

    // 点击「立即运行」不应触发卡片详情查看
    fireEvent.click(screen.getAllByRole('button', { name: '立即运行' })[0]!)
    expect(onRunCronNow).toHaveBeenCalledWith('cron-1')
    expect(onInspectCron).not.toHaveBeenCalled()

    // 点击卡片主体触发详情查看
    fireEvent.click(screen.getByTestId('governance-cron-card-cron-1'))
    expect(onInspectCron).toHaveBeenCalledWith('cron-1')
  })
})

describe('HostCronDetailView', () => {
  it('完整展示 promptTemplate、关键配置、未归档任务列表并支持快速跳转', () => {
    const onPreviewTask = vi.fn()
    const onEnterTask = vi.fn()
    const onInspectProposal = vi.fn()

    render(
      <HostCronDetailView
        job={makeJob()}
        tasks={[makeTask()]}
        confirmations={[]}
        proposals={[
          makeProposal(),
          makeProposal({
            id: 'prop-pending',
            status: 'pending',
            title: '补充异常重试单测',
            dispatchedTaskChatId: undefined,
          }),
        ]}
        recentRuns={[makeRun()]}
        disabled={false}
        onToggle={vi.fn(async () => true)}
        onRunNow={vi.fn(async () => true)}
        onManageCrons={vi.fn()}
        onPreviewTask={onPreviewTask}
        onEnterTask={onEnterTask}
        onInspectProposal={onInspectProposal}
        onToast={vi.fn()}
      />,
    )

    expect(screen.getByTestId('host-canvas-cron-detail')).toBeTruthy()
    expect(screen.getByTestId('cron-detail-prompt').textContent).toContain('是否存在并发竞态')
    expect(screen.getByTestId('cron-detail-config').textContent).toContain('0 3 * * *')
    expect(screen.getByTestId('cron-detail-active-tasks').textContent).toContain('触发的未归档任务（1）')
    expect(screen.getByText('修复重连竞态问题')).toBeTruthy()
    expect(screen.getByText('运行中')).toBeTruthy()

    // 点击「进入任务」按钮直接进入任务，且不触发预览切换
    fireEvent.click(screen.getByRole('button', { name: '进入任务' }))
    expect(onEnterTask).toHaveBeenCalledWith('task-exec-1', '/workspace/starhive', undefined)
    expect(onPreviewTask).not.toHaveBeenCalled()

    // 点击任务卡片触发右侧画布预览
    fireEvent.click(screen.getByTestId('cron-active-task-task-exec-1'))
    expect(onPreviewTask).toHaveBeenCalledWith('task-exec-1')

    // 点击待审提案可跳转到提案审阅
    fireEvent.click(screen.getByText('补充异常重试单测'))
    expect(onInspectProposal).toHaveBeenCalledWith('prop-pending')
  })
})
