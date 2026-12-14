// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ChatSummary,
  DeviceSummary,
  MissionGetResponse,
  MissionStage,
} from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'
import { SidebarTaskQueue } from '../sidebar/SidebarTaskQueue'
import { selectSidebarTaskQueue } from '../sidebar/taskQueue'
import { computeMissionStageLevels, formatMissionBadge, MissionBoard } from './MissionBoard'

afterEach(cleanup)

const NOW = '2026-12-14T12:00:00.000Z'

const DEVICE: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'alpha',
  os: 'Linux',
  arch: 'x64',
  version: '0.1.0',
  protocol: 1,
  status: 'online',
  lastSeenAt: NOW,
  configRev: 1,
  home: '/home/alpha',
  caps: ['fs', 'git', 'chat'],
}

function makeStage(
  id: string,
  title: string,
  dependsOn: string[] = [],
  overrides: Partial<MissionStage> = {},
): MissionStage {
  return {
    id,
    title,
    prompt: `执行 ${title}`,
    projectPath: '/repo/starhive',
    dependsOn,
    status: 'pending',
    advanceOn: 'pr_merged',
    failureCount: 0,
    updatedAt: NOW,
    ...overrides,
  }
}

describe('Mission UI: horizontal DAG, hover chain, stage drawer & archived-task guard', () => {
  it('computes topological DAG layers for parallel fan-out and fan-in', () => {
    const stages = [
      makeStage('s1', '底座'),
      makeStage('s2a', '前端', ['s1']),
      makeStage('s2b', '后端', ['s1']),
      makeStage('s3', '联调验收', ['s2a', 's2b']),
    ]
    const layers = computeMissionStageLevels(stages)
    expect(layers.map(l => l.map(s => s.id))).toEqual([['s1'], ['s2a', 's2b'], ['s3']])
  })

  it('renders mission progress badge in sidebar and promotes paused/failed mission to attention', () => {
    const pausedMission: ChatSummary = {
      chatId: 'mission-paused-1',
      engine: 'claude',
      cwd: '/repo/starhive',
      mode: 'auto',
      turnState: 'idle',
      pendingApprovals: 0,
      createdAt: NOW,
      updatedAt: NOW,
      lastSeq: 0,
      title: '多阶段发布编排',
      kind: 'task',
      taskKind: 'orchestrator',
      projectPath: '/repo/starhive',
      missionProgress: {
        phase: 'paused',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 3,
        failedStages: 1,
        waitingReason: '阶段 s2 连续失败 2 次',
      },
    }
    expect(formatMissionBadge(pausedMission.missionProgress!)).toEqual({
      label: 'Mission 失败 1/3',
      tone: 'err',
    })

    const projectKey = 'dev-1\u0000/repo/starhive'
    const queue = selectSidebarTaskQueue({
      groups: [
        {
          device: DEVICE,
          groups: [
            {
              project: { deviceId: 'dev-1', path: '/repo/starhive', addedAt: NOW },
              key: projectKey,
              path: '/repo/starhive',
              sessions: [],
            },
          ],
          loose: [],
          suggestions: [],
        },
      ],
      projectChats: { [projectKey]: [pausedMission] },
      scope: 'all',
    })
    expect(queue.sections.find(s => s.bucket === 'attention')?.items[0]?.chat.chatId).toBe(
      'mission-paused-1',
    )

    render(
      <SidebarTaskQueue
        queue={queue}
        scope="all"
        active={null}
        altPrefix="Alt"
        onScopeChange={() => {}}
        onActivateProject={() => {}}
      />,
    )
    expect(screen.getByTestId('sidebar-mission-badge-mission-paused-1').textContent).toBe(
      'Mission 失败 1/3',
    )
  })

  it('renders compact capsule DAG, hover dependency highlighting, stage drawer, archived-task guard and controls', async () => {
    const initial: MissionGetResponse = {
      chatId: 'mission-1',
      title: '全栈发布流水线',
      projectPath: '/repo/starhive',
      ledger: {
        schemaVersion: 1,
        goal: '先合底座再并行推进前端与后端',
        phase: 'paused',
        milestones: [],
        pausedReason: '阶段 s2 连续失败 2 次，已熔断暂停',
        stages: [
          makeStage('s1', '底座 PR', [], {
            status: 'merged',
            chatId: 'task-s1',
            summary: '已完成 **Schema** 冻结并合入主分支。',
            artifacts: {
              branch: 'task/s1',
              prNumber: 247,
              prUrl: 'https://github.com/example/starhive/pull/247',
              prState: 'merged',
            },
          }),
          makeStage('s2', '前端 UI', ['s1'], {
            status: 'failed',
            chatId: 'task-s2',
            failureCount: 2,
            errorReason: '单测失败',
            artifacts: {
              branch: 'task/s2',
              prNumber: 248,
              prUrl: 'https://github.com/example/starhive/pull/248',
              prState: 'open',
              prDraft: true,
            },
          }),
          makeStage('s2b', '后端服务', ['s1'], {
            status: 'running',
            chatId: 'task-s2b',
          }),
          makeStage('s3', '端到端验收', ['s2'], { status: 'pending' }),
        ],
        budget: {
          maxAutoTurns: 10,
          autoTurnsUsed: 0,
          maxChildTasks: 12,
          childTasksCreated: 3,
          autoAdvanceEnabled: true,
        },
        updatedAt: NOW,
      },
      progress: {
        phase: 'paused',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 4,
        runningStages: 1,
        failedStages: 1,
      },
      triggers: [
        {
          id: 'trg-1',
          name: '监听 s2 合并',
          status: 'pending',
          when: { kind: 'task_event', target: { chatId: 'task-s2' }, on: ['pr_merged'] },
          then: {
            kind: 'wake_bot',
            instruction: '汇报',
            severity: 'medium',
            includeSourceContext: true,
          },
          createdAt: NOW,
          updatedAt: NOW,
          onExpire: 'wake_bot',
          chainId: 'chain-1',
          chainDepth: 0,
          createdOrigin: 'user',
        },
      ],
    }

    const missionControl = vi.fn(async (_deviceId: string, body: { action: string }) => {
      if (body.action === 'resume') {
        return {
          chatId: 'mission-1',
          ledger: { ...initial.ledger, phase: 'running' as const, pausedReason: undefined },
          progress: { ...initial.progress, phase: 'running' as const, failedStages: 0 },
        }
      }
      return {
        chatId: 'mission-1',
        ledger: initial.ledger,
        progress: initial.progress,
      }
    })
    const connection = {
      scm: {
        missionGet: vi.fn(async () => initial),
        missionControl,
      },
    } as unknown as UiConnection
    const onOpenStageTask = vi.fn()

    // task-s1 已归档（不在 activeChatIds 中），task-s2 / task-s2b 仍活跃
    render(
      <MissionBoard
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chatId="mission-1"
        initialData={initial}
        activeChatIds={new Set(['task-s2', 'task-s2b'])}
        onOpenStageTask={onOpenStageTask}
      />,
    )

    // 1. 横向 DAG 列与平滑连线存在，胶囊卡片极简化（不含 stage.id / 依赖: / 报错）
    expect(screen.getByTestId('mission-dag-layer-0')).toBeTruthy()
    expect(screen.getByTestId('mission-dag-layer-1')).toBeTruthy()
    expect(screen.getByTestId('mission-dag-layer-2')).toBeTruthy()
    expect(screen.getByTestId('mission-dag-edge-s1->s2')).toBeTruthy()
    expect(screen.getByTestId('mission-dag-edge-s2->s3')).toBeTruthy()
    expect(screen.getByTestId('mission-paused-reason').textContent).toContain('熔断暂停')

    const s2Node = screen.getByTestId('mission-stage-s2')
    expect(s2Node.textContent).toContain('前端 UI')
    expect(s2Node.textContent).toContain('PR #248 · CI 失败')
    expect(s2Node.textContent).not.toContain('依赖：')
    expect(s2Node.textContent).not.toContain('单测失败')

    // 2. Hover 节点 s2 高亮全链路上下游（s1 -> s2 -> s3），弱化无关并行节点 s2b
    fireEvent.mouseEnter(s2Node)
    expect(screen.getByTestId('mission-dag-chain-hint').textContent).toContain(
      '上游依赖 1 · 下游影响 1',
    )
    expect(screen.getByTestId('mission-stage-s1').getAttribute('data-highlighted')).toBe('true')
    expect(screen.getByTestId('mission-stage-s3').getAttribute('data-highlighted')).toBe('true')
    expect(screen.getByTestId('mission-stage-s2b').getAttribute('data-dimmed')).toBe('true')
    expect(screen.getByTestId('mission-dag-edge-s1->s2').getAttribute('data-highlighted')).toBe(
      'true',
    )
    expect(screen.getByTestId('mission-dag-edge-s1->s2b').getAttribute('data-dimmed')).toBe('true')
    fireEvent.mouseLeave(s2Node)

    // 3. 点击已归档子任务阶段 s1：抽屉不调用 onOpenStageTask（防止跳回 Draft 草稿页），展示归档详情与直达 PR 链接
    fireEvent.click(screen.getByTestId('mission-stage-s1'))
    expect(screen.getByTestId('mission-stage-drawer')).toBeTruthy()
    expect(screen.getByTestId('mission-drawer-stage-id').textContent).toBe('s1')
    expect(screen.getByTestId('mission-drawer-branch').textContent).toBe('task/s1')
    expect(screen.getByTestId('mission-drawer-summary').querySelector('strong')?.textContent).toBe(
      'Schema',
    )
    expect(screen.getByTestId('mission-drawer-subtask-state').textContent).toBe('已归档')
    expect(screen.queryByTestId('mission-stage-open-task-s1')).toBeNull()
    expect(screen.getByTestId('mission-stage-archived-pr-s1').getAttribute('href')).toBe(
      'https://github.com/example/starhive/pull/247',
    )
    fireEvent.click(screen.getByTestId('mission-stage-archived-detail-btn-s1'))
    expect(screen.getByTestId('mission-drawer-archived-history').textContent).toContain('task-s1')
    expect(onOpenStageTask).not.toHaveBeenCalled()

    // 4. 在抽屉内通过下游依赖芯片跳转到活跃阶段 s2，点击打开活跃子任务 & 跳过阶段
    fireEvent.click(screen.getByTestId('mission-drawer-jump-s2'))
    expect(screen.getByTestId('mission-drawer-stage-id').textContent).toBe('s2')
    expect(screen.getByTestId('mission-drawer-reason').textContent).toContain('单测失败')
    expect(screen.getByTestId('mission-drawer-subtask-state').textContent).toBe('活跃中')
    fireEvent.click(screen.getByTestId('mission-stage-open-task-s2'))
    expect(onOpenStageTask).toHaveBeenCalledWith({
      chatId: 'task-s2',
      projectPath: '/repo/starhive',
    })

    fireEvent.click(screen.getByTestId('mission-stage-skip-s2'))
    await waitFor(() =>
      expect(missionControl).toHaveBeenCalledWith('dev-1', {
        chatId: 'mission-1',
        action: 'skip_stage',
        stageId: 's2',
        reason: '用户在 Mission 面板跳过阶段',
      }),
    )

    // 5. 底部折叠编排详情展开可见关联任务与触发器（复用 TaskTriggerCard 紧凑形态）
    expect(screen.queryByTestId('mission-linked-tasks')).toBeNull()
    fireEvent.click(screen.getByTestId('mission-details-toggle'))
    expect(screen.getByTestId('mission-linked-tasks').textContent).toContain('task-s2')
    const triggerCard = screen.getByTestId('task-trigger-card-trg-1')
    expect(triggerCard.getAttribute('data-variant')).toBe('inline')
    expect(triggerCard.textContent).toContain('监听 s2 合并')
    fireEvent.click(screen.getByTestId('trigger-task-link-task-s2'))
    expect(onOpenStageTask).toHaveBeenCalledWith({
      chatId: 'task-s2',
      projectPath: '/repo/starhive',
    })

    // 6. 点击顶部「从失败阶段续跑」
    const resumeBtn = screen.getByTestId('mission-btn-resume')
    expect(resumeBtn.textContent).toBe('从失败阶段续跑')
    fireEvent.click(resumeBtn)
    await waitFor(() =>
      expect(missionControl).toHaveBeenCalledWith('dev-1', {
        chatId: 'mission-1',
        action: 'resume',
        retryFailedStages: true,
      }),
    )
    expect(screen.getByTestId('mission-phase-badge').textContent).toBe('执行中')
  })
})
