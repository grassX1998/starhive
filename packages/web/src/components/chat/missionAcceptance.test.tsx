// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ChatSummary,
  DeviceSummary,
  MissionGetResponse,
  MissionStage,
} from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'
import { useProjectChatActions } from '../../hooks/useProjectChatActions'
import { projectKey } from '../../state/projects'
import { initialWorkspaceV2State } from '../../state/workspaceState'
import { SidebarTaskQueue } from '../sidebar/SidebarTaskQueue'
import { selectSidebarTaskQueue } from '../sidebar/taskQueue'
import { MissionBoard } from './MissionBoard'
import { TaskArchiveDialog } from './TaskArchiveDialog'

afterEach(cleanup)

const NOW = '2026-12-14T12:00:00.000Z'
const PROJECT_PATH = '/workspace/starhive'
const PROJECT_KEY = projectKey('dev-1', PROJECT_PATH)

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
    prompt: `目标：完成 ${title}`,
    projectPath: PROJECT_PATH,
    dependsOn,
    status: 'merged',
    advanceOn: 'pr_merged',
    failureCount: 0,
    updatedAt: NOW,
    ...overrides,
  }
}

function makeCompletedMissionChat(chatId: string, title: string, updatedAt = NOW): ChatSummary {
  return {
    chatId,
    engine: 'claude',
    kind: 'task',
    taskKind: 'orchestrator',
    title,
    cwd: PROJECT_PATH,
    projectPath: PROJECT_PATH,
    mode: 'default',
    turnState: 'idle',
    pendingApprovals: 0,
    lastSeq: 1,
    createdAt: NOW,
    updatedAt,
    missionProgress: {
      phase: 'completed',
      doneMilestones: 0,
      totalMilestones: 0,
      doneStages: 2,
      totalStages: 2,
      activeChildCount: 0,
      autoAdvanceEnabled: true,
    },
  }
}

describe('Mission acceptance UI & direct safe archive flow', () => {
  it('pins completed Mission at top of finished bucket with pending-acceptance badge and quick recycle action', () => {
    const mergedTask: ChatSummary = {
      chatId: 't-merged',
      engine: 'claude',
      kind: 'task',
      title: '已合并普通任务',
      cwd: PROJECT_PATH,
      projectPath: PROJECT_PATH,
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 4,
      createdAt: NOW,
      updatedAt: '2026-12-14T12:05:00.000Z',
      remoteStatus: {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/repo',
        branch: 'task/merged',
        baseBranch: 'master',
        mergedIntoBase: true,
        syncedAt: NOW,
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
      },
    }
    const completedMission = makeCompletedMissionChat(
      'm-done',
      '已完成多阶段 Mission',
      '2026-12-14T11:50:00.000Z',
    )

    const queue = selectSidebarTaskQueue({
      groups: [
        {
          device: DEVICE,
          groups: [
            {
              key: PROJECT_KEY,
              path: PROJECT_PATH,
              project: { deviceId: 'dev-1', path: PROJECT_PATH, addedAt: NOW },
              sessions: [],
            },
          ],
          loose: [],
          suggestions: [],
        },
      ],
      projectChats: { [PROJECT_KEY]: [mergedTask, completedMission] },
      scope: 'tasks',
      readSeenSeq: () => 4,
    })

    const finished = queue.sections.find(s => s.bucket === 'finished')
    expect(finished?.items.map(i => i.chat.chatId)).toEqual(['m-done', 't-merged'])
    expect(finished?.items[0]?.completedMission).toBe(true)

    const onArchive = vi.fn()
    render(
      <SidebarTaskQueue
        queue={queue}
        scope="tasks"
        active={null}
        altPrefix="Alt+"
        onScopeChange={vi.fn()}
        onActivateProject={vi.fn()}
        onArchiveProjectChat={onArchive}
      />,
    )

    expect(screen.getByTestId('sidebar-mission-badge-m-done').textContent).toBe('已完成 · 待验收')
    fireEvent.click(screen.getByTestId('sidebar-mission-accept-m-done'))
    expect(onArchive).toHaveBeenCalledWith(PROJECT_KEY, completedMission)
  })

  it('renders completion PR delivery banner and accept-archive action on completed MissionBoard', () => {
    const onArchiveMission = vi.fn()
    const initial: MissionGetResponse = {
      chatId: 'm-banner',
      title: '多阶段交付完成',
      projectPath: PROJECT_PATH,
      ledger: {
        schemaVersion: 1,
        goal: '完成所有 PR 交付',
        phase: 'completed',
        milestones: [],
        stages: [
          makeStage('s1', '阶段 1', [], {
            status: 'merged',
            artifacts: {
              prNumber: 501,
              prState: 'MERGED',
              prUrl: 'https://github.com/org/repo/pull/501',
            },
          }),
          makeStage('s2', '阶段 2', ['s1'], { status: 'skipped' }),
        ],
        budget: {
          maxAutoTurns: 6,
          autoTurnsUsed: 0,
          maxChildTasks: 6,
          childTasksCreated: 2,
          autoAdvanceEnabled: true,
        },
        updatedAt: NOW,
      },
      progress: {
        phase: 'completed',
        doneMilestones: 0,
        totalMilestones: 0,
        doneStages: 2,
        totalStages: 2,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
      },
    }

    render(
      <MissionBoard
        connection={{ scm: { missionGet: vi.fn(), missionControl: vi.fn() } } as unknown as UiConnection}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chatId="m-banner"
        initialData={initial}
        onArchiveMission={onArchiveMission}
      />,
    )

    const banner = screen.getByTestId('mission-completion-banner')
    expect(banner.textContent).toContain('已完成 · 待验收')
    expect(banner.textContent).toContain('含 1 个已跳过阶段，请人工验收后归档')
    expect(screen.getByTestId('mission-delivered-prs').textContent).toContain('#501 已合并')

    fireEvent.click(screen.getByTestId('mission-btn-accept-archive'))
    expect(onArchiveMission).toHaveBeenCalledTimes(1)
  })

  it('shows Mission-specific copy and active_children resolution controls in TaskArchiveDialog', async () => {
    const archiveTask = vi.fn(async () => ({
      archived: true as const,
      reason: 'completed' as const,
      cleanup: {
        worktreeRemoved: false,
        branchDeleted: false,
        terminalsKilled: 0,
        sharedByOthers: false,
      },
    }))
    const conn = { archiveTask, taskNonGitDiff: vi.fn() } as unknown as UiConnection
    const onArchived = vi.fn()
    const missionChat = makeCompletedMissionChat('m-dialog', '编排任务 Alpha')

    render(
      <TaskArchiveDialog
        connection={conn}
        deviceId="dev-1"
        chat={missionChat}
        initialBlocked={{ reason: 'active_children', activeChildIds: ['child001', 'child002'] }}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Mission 存在未归档子任务' })).toBeTruthy()
    expect(screen.getByTestId('mission-archive-active-children').textContent).toContain(
      '2 个未归档的子阶段任务',
    )
    expect(conn.taskNonGitDiff).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('mission-archive-children-btn'))
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1))
    expect(archiveTask).toHaveBeenCalledWith('dev-1', 'm-dialog', false, { archiveChildren: true })
  })

  it('archives completed Mission directly with toast and falls back to modal on active_children', async () => {
    const completedMission = makeCompletedMissionChat('m-direct', '直归档 Mission')
    const archiveTask = vi
      .fn()
      .mockResolvedValueOnce({
        archived: true,
        reason: 'completed',
        cleanup: {
          worktreeRemoved: false,
          branchDeleted: false,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      })
      .mockResolvedValueOnce({
        archived: false,
        blocked: { reason: 'active_children', activeChildIds: ['child-a'] },
      })
    const showToast = vi.fn()
    const removeChat = vi.fn()

    const { result } = renderHook(() =>
      useProjectChatActions({
        connectionRef: { current: { archiveTask } as unknown as UiConnection },
        wsRef: { current: { ...initialWorkspaceV2State, devices: [DEVICE] } },
        workspaceHandles: { current: new Map() },
        projectChatsByKey: { [PROJECT_KEY]: [completedMission] },
        chatsByDevice: { 'dev-1': [completedMission] },
        loadedChatDevices: new Set(['dev-1']),
        activateProject: vi.fn(),
        patchProject: vi.fn(),
        removeChat,
        refreshDeviceChats: vi.fn(),
        refreshSessions: vi.fn(async () => undefined),
        showToast,
      }),
    )

    // 1. 无阻塞：直接安全归档 + Toast，不弹弹窗
    act(() => {
      result.current.handleArchiveProjectChat(PROJECT_KEY, completedMission)
    })
    await waitFor(() => expect(removeChat).toHaveBeenCalledWith('dev-1', 'm-direct'))
    expect(result.current.taskArchiveTarget).toBeNull()
    expect(showToast).toHaveBeenCalledWith('已验收并归档 Mission「直归档 Mission」')

    // 2. 存在 active_children：回退打开弹窗并注入 initialBlocked
    act(() => {
      result.current.handleArchiveProjectChat(PROJECT_KEY, completedMission)
    })
    await waitFor(() => expect(result.current.taskArchiveTarget).not.toBeNull())
    expect(result.current.taskArchiveTarget?.initialBlocked).toEqual({
      reason: 'active_children',
      activeChildIds: ['child-a'],
    })
  })
})
