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

describe('Mission UI: DAG layers, sidebar badge & MissionBoard controls', () => {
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

  it('renders stage DAG, linked tasks/triggers and invokes resume / pause / skip_stage controls', async () => {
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
            artifacts: { branch: 'task/s1', prNumber: 247, prState: 'merged' },
          }),
          makeStage('s2', '前端 UI', ['s1'], {
            status: 'failed',
            chatId: 'task-s2',
            failureCount: 2,
            errorReason: '单测失败',
          }),
          makeStage('s3', '端到端验收', ['s2'], { status: 'pending' }),
        ],
        budget: {
          maxAutoTurns: 10,
          autoTurnsUsed: 0,
          maxChildTasks: 12,
          childTasksCreated: 2,
          autoAdvanceEnabled: true,
        },
        updatedAt: NOW,
      },
      progress: {
        phase: 'paused',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 1,
        totalStages: 3,
        failedStages: 1,
      },
      triggers: [
        {
          id: 'trg-1',
          name: '监听 s2 合并',
          status: 'pending',
          when: { kind: 'task_event', target: { chatId: 'task-s2' }, on: ['pr_merged'] },
          then: { kind: 'wake_bot', instruction: '汇报', severity: 'medium', includeSourceContext: true },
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

    render(
      <MissionBoard
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chatId="mission-1"
        initialData={initial}
        onOpenStageTask={onOpenStageTask}
      />,
    )

    expect(screen.getByTestId('mission-dag-layer-0')).toBeTruthy()
    expect(screen.getByTestId('mission-dag-layer-1')).toBeTruthy()
    expect(screen.getByTestId('mission-dag-layer-2')).toBeTruthy()
    expect(screen.getByTestId('mission-paused-reason').textContent).toContain('熔断暂停')
    expect(screen.getByTestId('mission-linked-tasks').textContent).toContain('task-s1')
    expect(screen.getByTestId('mission-linked-triggers').textContent).toContain('监听 s2 合并')

    fireEvent.click(screen.getByTestId('mission-stage-open-task-s1'))
    expect(onOpenStageTask).toHaveBeenCalledWith({
      chatId: 'task-s1',
      projectPath: '/repo/starhive',
    })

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

  it('subscribes to real-time connection events and refreshes mission board automatically', async () => {
    const listenerRef: {
      current: ((event: { type: string; deviceId?: string; chatId?: string }) => void) | null
    } = { current: null }
    const first: MissionGetResponse = {
      chatId: 'mission-live-1',
      title: '实时推送验证',
      projectPath: '/repo/starhive',
      ledger: {
        schemaVersion: 1,
        goal: '验证实时刷新',
        phase: 'running',
        milestones: [],
        stages: [makeStage('s1', '阶段一', [], { status: 'running', chatId: 'task-live-1' })],
        budget: { maxAutoTurns: 5, autoTurnsUsed: 0, maxChildTasks: 4, childTasksCreated: 1, autoAdvanceEnabled: true },
        updatedAt: NOW,
      },
      progress: { phase: 'running', doneMilestones: 0, totalMilestones: 0, activeChildCount: 1, autoAdvanceEnabled: true, doneStages: 0, totalStages: 1 },
    }
    const updated: MissionGetResponse = {
      ...first,
      ledger: {
        ...first.ledger,
        phase: 'completed',
        stages: [makeStage('s1', '阶段一', [], { status: 'completed', chatId: 'task-live-1' })],
      },
      progress: { ...first.progress, phase: 'completed', doneStages: 1, activeChildCount: 0 },
    }
    const missionGet = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(updated)
    const connection = {
      subscribe: vi.fn(cb => {
        listenerRef.current = cb
        return () => {
          listenerRef.current = null
        }
      }),
      scm: {
        missionGet,
        missionControl: vi.fn(),
      },
    } as unknown as UiConnection

    render(
      <MissionBoard
        connection={connection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chatId="mission-live-1"
      />,
    )

    await waitFor(() => expect(screen.getByTestId('mission-phase-badge').textContent).toBe('执行中'))
    listenerRef.current?.({ type: 'chats-changed', deviceId: 'dev-1' })
    await waitFor(() => expect(screen.getByTestId('mission-phase-badge').textContent).toBe('已完成'))
    expect(missionGet).toHaveBeenCalledTimes(2)
  })
})
