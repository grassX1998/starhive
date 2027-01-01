// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ENGINE,
  type ChatSummary,
  type DeviceSummary,
  type MissionGetResponse,
  type MissionStage,
} from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'
import { HostControlPanel } from '../hostAgent/HostControlPanel'
import { SidebarTaskQueue } from '../sidebar/SidebarTaskQueue'
import { selectSidebarTaskQueue } from '../sidebar/taskQueue'
import {
  computeMissionStageLevels,
  extractStageObjective,
  formatMissionBadge,
  formatStageDuration,
  MissionBoard,
} from './MissionBoard'
import {
  formatStageWorkspaceLocation,
  getStageWorkspaceTargetBadge,
  isCrossWorkspaceMission,
} from './missionBoardHelpers'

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

describe('Mission UI: extractStageObjective & formatStageDuration', () => {
  it.each([
    {
      name: 'prefers explicit stage.description over prompt',
      stage: makeStage('s1', '协议改造', [], {
        description: '  新增可选 description 字段并透传到账本。  ',
        prompt: '请先完整阅读 AGENTS.md。\n目标：这段不应该被使用。',
      }),
      expected: { text: '新增可选 description 字段并透传到账本。', source: 'description' },
    },
    {
      name: 'strips boilerplate prefixes and extracts tagged objective',
      stage: makeStage('s2', '前端抽屉', [], {
        prompt:
          '请先完整阅读 AGENTS.md 与 MissionBoard.tsx。\n背景：旧 UI 过于拥挤。\n目标：在任务侧栏新增触发器管理抽屉，展示实时状态。\n要求：补充单测。',
      }),
      expected: {
        text: '在任务侧栏新增触发器管理抽屉，展示实时状态。',
        source: 'prompt_extracted',
      },
    },
    {
      name: 'removes fenced code blocks and markdown headings when extracting first line',
      stage: makeStage('s3', '清理旧代码', [], {
        prompt: '```ts\nconst x = 1\n```\n## 移除旧版双写投影并更新文档\n其余细节',
      }),
      expected: { text: '移除旧版双写投影并更新文档', source: 'prompt_extracted' },
    },
    {
      name: 'truncates overly long extracted objective cleanly on punctuation',
      stage: makeStage('s4', '长目标', [], {
        prompt:
          '目标：完成协议层、Broker 层、Web 纵向依赖推进图与右侧抽屉的全链路改版实现，并保证所有亮暗色语义 Token 对齐。后续补充 Playwright 真浏览器截图与无障碍回归验收，确保零回归。',
      }),
      expected: {
        text: '完成协议层、Broker 层、Web 纵向依赖推进图与右侧抽屉的全链路改版实现，并保证所有亮暗色语义 Token 对齐。',
        source: 'prompt_extracted',
      },
    },
    {
      name: 'falls back to stage.title when prompt only contains boilerplate',
      stage: makeStage('s5', '兜底标题', [], {
        prompt: '请先完整阅读 AGENTS.md。',
      }),
      expected: { text: '兜底标题', source: 'prompt_extracted' },
    },
  ])('$name', ({ stage, expected }) => {
    expect(extractStageObjective(stage)).toEqual(expected)
  })

  it.each([
    { start: undefined, end: undefined, now: 1_000_000, expected: null },
    { start: 'invalid-date', end: undefined, now: 1_000_000, expected: null },
    {
      start: '2026-12-14T11:59:20.000Z',
      end: '2026-12-14T12:00:00.000Z',
      now: Date.parse(NOW),
      expected: '40s',
    },
    {
      start: '2026-12-14T11:42:00.000Z',
      end: '2026-12-14T12:00:00.000Z',
      now: Date.parse(NOW),
      expected: '18m',
    },
    {
      start: '2026-12-14T10:35:00.000Z',
      end: '2026-12-14T12:00:00.000Z',
      now: Date.parse(NOW),
      expected: '1h25m',
    },
  ])('formats duration ($start -> $end) as $expected', ({ start, end, now, expected }) => {
    expect(formatStageDuration(start, end, now)).toBe(expected)
  })
})

describe('Mission UI: vertical DAG layout, stage drawer & MissionBoard controls', () => {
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
      engine: DEFAULT_ENGINE,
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

  it('renders vertical DAG, stage objective/blocker, right detail drawer & invokes controls', async () => {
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
            description: '完成共享协议与存储底座实现。',
            status: 'merged',
            chatId: 'task-s1',
            startedAt: '2026-12-14T11:00:00.000Z',
            completedAt: '2026-12-14T11:18:00.000Z',
            artifacts: {
              branch: 'task/s1',
              prNumber: 247,
              prState: 'MERGED',
              changedFiles: ['packages/protocol/src/mission.ts'],
            },
          }),
          makeStage('s2', '前端 UI', ['s1'], {
            prompt: '请先完整阅读 AGENTS.md。\n目标：重构纵向推进图并接入抽屉。',
            status: 'failed',
            chatId: 'task-s2',
            failureCount: 2,
            errorReason: '单测失败',
          }),
          makeStage('s2b', '后端总线', ['s1'], {
            description: '对接统一事件总线。',
            status: 'skipped',
          }),
          makeStage('s3', '端到端验收', ['s2', 's2b'], {
            description: '执行 Playwright 真浏览器验收。',
            status: 'pending',
          }),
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
        doneStages: 2,
        totalStages: 4,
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

    // 3 层纵向拓扑（s1 -> [s2, s2b] -> s3）
    expect(screen.getByTestId('mission-dag-layer-0')).toBeTruthy()
    expect(screen.getByTestId('mission-dag-layer-1')).toBeTruthy()
    expect(screen.getByTestId('mission-dag-layer-2')).toBeTruthy()
    expect(screen.getByTestId('mission-dag-svg')).toBeTruthy()
    expect(screen.getByTestId('mission-paused-reason').textContent).toContain('熔断暂停')

    // 节点文案：s1 展示 description，s2 失败态优先展示 errorReason
    expect(screen.getByTestId('mission-stage-desc-s1').textContent).toBe('完成共享协议与存储底座实现。')
    expect(screen.getByTestId('mission-stage-desc-s2').textContent).toBe('单测失败')

    // 默认聚焦失败节点 s2 并在右侧抽屉展示提取目标、失败原因、关联触发器（TaskTriggerCard）与跳过/重试按钮
    const drawer = screen.getByTestId('mission-stage-drawer')
    expect(drawer.getAttribute('data-open')).toBe('true')
    expect(drawer.getAttribute('data-stage-id')).toBe('s2')
    expect(screen.getByTestId('mission-drawer-objective').textContent).toBe('重构纵向推进图并接入抽屉。')
    expect(screen.getByTestId('mission-drawer-error').textContent).toContain('单测失败')
    const triggerCard = screen.getByTestId('task-trigger-card-trg-1')
    expect(triggerCard.getAttribute('data-variant')).toBe('inline')
    expect(triggerCard.textContent).toContain('监听 s2 合并')
    fireEvent.click(screen.getByTestId('trigger-task-link-task-s2'))
    expect(onOpenStageTask).toHaveBeenCalledWith({
      chatId: 'task-s2',
      projectPath: '/repo/starhive',
      workspaceTarget: 'project',
    })

    // 点击节点 s1 切换抽屉并展示变更文件与打开子任务会话按钮
    fireEvent.click(screen.getByTestId('mission-stage-s1'))
    expect(screen.getByTestId('mission-stage-drawer').getAttribute('data-stage-id')).toBe('s1')
    expect(screen.getByTestId('mission-drawer-files').textContent).toContain('packages/protocol/src/mission.ts')

    fireEvent.click(screen.getByTestId('mission-drawer-open-task'))
    expect(onOpenStageTask).toHaveBeenCalledWith({
      chatId: 'task-s1',
      projectPath: '/repo/starhive',
      workspaceTarget: 'project',
    })

    // 关闭抽屉后再点击节点重新展开
    fireEvent.click(screen.getByTestId('mission-drawer-close'))
    expect(screen.getByTestId('mission-stage-drawer').getAttribute('data-open')).toBe('false')
    fireEvent.click(screen.getByTestId('mission-stage-s2'))
    expect(screen.getByTestId('mission-stage-drawer').getAttribute('data-open')).toBe('true')

    // 节点上的快捷会话入口直接触发跳转
    fireEvent.click(screen.getByTestId('mission-stage-open-task-s1'))
    expect(onOpenStageTask).toHaveBeenCalledTimes(3)

    // 顶栏「从失败阶段续跑」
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

  it('hides duplicate header in embedded mode', () => {
    const initial: MissionGetResponse = {
      chatId: 'mission-embed',
      title: '嵌入式测试',
      projectPath: '/repo/starhive',
      ledger: {
        schemaVersion: 1,
        goal: '验证 embedded 模式不渲染重复顶栏',
        phase: 'running',
        milestones: [],
        stages: [makeStage('s1', '唯一阶段', [], { status: 'running' })],
        budget: {
          maxAutoTurns: 10,
          autoTurnsUsed: 0,
          maxChildTasks: 12,
          childTasksCreated: 1,
          autoAdvanceEnabled: true,
        },
        updatedAt: NOW,
      },
      progress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 1,
        runningStages: 1,
      },
    }

    render(
      <MissionBoard
        embedded
        connection={null}
        connectionOpen={false}
        deviceOnline={false}
        deviceId="dev-1"
        chatId="mission-embed"
        initialData={initial}
      />,
    )

    expect(screen.queryByTestId('mission-phase-badge')).toBeNull()
    expect(screen.queryByTestId('mission-btn-refresh')).toBeNull()
    expect(screen.getByTestId('mission-dag-layers')).toBeTruthy()
  })

  it('renders time_gate clock badge/waiting hint and INPLACE_LOCKED backoff details without unknown-kind errors', () => {
    const initial: MissionGetResponse = {
      chatId: 'mission-tg-ui',
      title: '时间门禁与写锁退避展示',
      projectPath: '/repo/starhive',
      ledger: {
        schemaVersion: 1,
        goal: '验证 time_gate 与 INPLACE_LOCKED 只读展示',
        phase: 'waiting_trigger',
        waitingReason: '时间门禁等待至 2026-12-26T14:00:00.000Z',
        milestones: [],
        stages: [
          makeStage('gate-1', '夜间窗口门禁', [], {
            kind: 'time_gate',
            status: 'running',
            advanceOn: 'completed',
            timeGate: {
              notBefore: '2026-12-26T14:00:00.000Z',
              allowedWindow: { startHour: 22, endHour: 6, timezone: 'Asia/Shanghai' },
              reason: '等待夜间低峰发布窗口',
            },
            waitingUntil: '2026-12-26T14:00:00.000Z',
          }),
          makeStage('s-lock', '非 Git 原地更新', ['gate-1'], {
            status: 'pending',
            workspaceMode: 'inplace',
            advanceOn: 'completed',
            waitingHolderChatId: 'holder-chat-88',
            waitingUntil: '2026-12-26T12:05:00.000Z',
          }),
        ],
        budget: {
          maxAutoTurns: 10,
          autoTurnsUsed: 0,
          maxChildTasks: 12,
          childTasksCreated: 0,
          autoAdvanceEnabled: true,
        },
        updatedAt: NOW,
      },
      progress: {
        phase: 'waiting_trigger',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
        runningStages: 1,
      },
    }

    render(
      <MissionBoard
        connection={null}
        connectionOpen={false}
        deviceOnline={false}
        deviceId="dev-1"
        chatId="mission-tg-ui"
        initialData={initial}
      />,
    )

    expect(screen.getByTestId('mission-stage-time-gate-tag-gate-1').textContent).toBe('时间门禁')
    expect(screen.getByTestId('mission-stage-time-gate-wait-gate-1').textContent).toContain('等待至')
    expect(screen.queryByTestId('mission-stage-open-task-gate-1')).toBeNull()
    expect(screen.getByTestId('mission-stage-backoff-tag-s-lock').textContent).toBe('写锁退避等待')

    fireEvent.click(screen.getByTestId('mission-stage-gate-1'))
    expect(screen.getByTestId('mission-drawer-time-gate-kind').textContent).toBe('时间门禁')
    expect(screen.getByTestId('mission-drawer-time-gate').textContent).toContain('等待夜间低峰发布窗口')
    expect(screen.getByTestId('mission-drawer-time-gate-notask').textContent).toContain('0-Token 时间门禁')

    fireEvent.click(screen.getByTestId('mission-stage-s-lock'))
    expect(screen.getByTestId('mission-drawer-backoff-badge').textContent).toBe('写锁退避等待')
    expect(screen.getByTestId('mission-drawer-inplace-backoff').textContent).toContain('holder-chat-88')
  })

  it.each([
    {
      name: 'single-project stage hides project badge',
      stage: makeStage('p1', '单项目', [], { workspaceTarget: 'project', projectPath: '/repo/starhive' }),
      cross: false,
      badge: null,
      location: 'starhive',
    },
    {
      name: 'cross-workspace project stage shows compact project name',
      stage: makeStage('p2', '主项目', [], { workspaceTarget: 'project', projectPath: '/repo/starhive' }),
      cross: true,
      badge: { label: 'starhive', tone: 'project', title: '业务项目：starhive' },
      location: 'starhive',
    },
    {
      name: 'device_workspace masks <brokerRoot>/state physical path',
      stage: makeStage('d1', '设备配置', [], {
        workspaceTarget: 'device_workspace',
        projectPath: '/home/dev/.local/share/starhive-broker2/state/device-workspace',
      }),
      cross: true,
      badge: { label: '设备工作区', tone: 'deviceWs', title: '设备工作区（托管内部目录）' },
      location: '设备工作区（托管内部目录）',
    },
    {
      name: 'bot_ui masks <brokerRoot>/bot-workspaces physical path',
      stage: makeStage('b1', '面板页面', [], {
        workspaceTarget: 'bot_ui',
        projectPath: '/home/dev/.local/share/starhive-broker2/bot-workspaces/bot-alpha',
      }),
      cross: true,
      badge: { label: 'Bot UI', tone: 'botUi', title: 'Bot UI 工作区（归属 Bot 私有目录）' },
      location: 'Bot UI 工作区（归属 Bot 私有目录）',
    },
  ])('workspace helpers: $name', ({ stage, cross, badge, location }) => {
    expect(getStageWorkspaceTargetBadge(stage, cross)).toEqual(badge)
    expect(formatStageWorkspaceLocation(stage)).toBe(location)
    expect(location).not.toContain('/state/')
    expect(location).not.toContain('/bot-workspaces/')
  })

  it('renders cross-workspace badges, masks internal paths, and forwards workspaceTarget on drilldown', () => {
    const devPath = '/home/dev/.local/share/starhive-broker2/state/device-workspace'
    const botUiPath = '/home/dev/.local/share/starhive-broker2/bot-workspaces/bot-alpha'
    const stages: MissionStage[] = [
      makeStage('s-proj', '主仓接口', [], {
        workspaceTarget: 'project',
        projectPath: '/repo/starhive',
        status: 'merged',
        chatId: 'chat-proj',
      }),
      makeStage('s-dev', '设备脚本同步', ['s-proj'], {
        workspaceTarget: 'device_workspace',
        workspaceMode: 'inplace',
        advanceOn: 'completed',
        projectPath: devPath,
        status: 'completed',
        chatId: 'chat-dev',
      }),
      makeStage('s-ui', 'Bot 看板页面', ['s-proj'], {
        workspaceTarget: 'bot_ui',
        workspaceMode: 'inplace',
        advanceOn: 'completed',
        projectPath: botUiPath,
        status: 'running',
        chatId: 'chat-ui',
      }),
      makeStage('__verify__', '终态验收', ['s-dev', 's-ui'], {
        kind: 'verify',
        workspaceTarget: 'project',
        advanceOn: 'completed',
        projectPath: '/repo/starhive',
        status: 'pending',
      }),
    ]
    expect(isCrossWorkspaceMission(stages)).toBe(true)

    const initial: MissionGetResponse = {
      chatId: 'mission-xws',
      title: '跨工作区编排验证',
      projectPath: '/repo/starhive',
      ledger: {
        schemaVersion: 1,
        goal: '验证 project / device_workspace / bot_ui 跨工作区徽标与下钻',
        phase: 'running',
        milestones: [],
        stages,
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
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 2,
        totalStages: 4,
        runningStages: 1,
      },
    }

    const onOpenStageTask = vi.fn()
    const { container } = render(
      <MissionBoard
        connection={null}
        connectionOpen={false}
        deviceOnline={false}
        deviceId="dev-1"
        chatId="mission-xws"
        initialData={initial}
        onOpenStageTask={onOpenStageTask}
      />,
    )

    expect(screen.getByTestId('mission-cross-workspace-badge').textContent).toBe('跨工作区')
    expect(screen.getByTestId('mission-stage-s-proj').getAttribute('data-workspace-target')).toBe('project')
    expect(screen.getByTestId('mission-stage-s-dev').getAttribute('data-workspace-target')).toBe('device_workspace')
    expect(screen.getByTestId('mission-stage-s-ui').getAttribute('data-workspace-target')).toBe('bot_ui')

    expect(screen.getByTestId('mission-stage-workspace-badge-s-proj').textContent).toBe('starhive')
    expect(screen.getByTestId('mission-stage-workspace-badge-s-dev').textContent).toBe('设备工作区')
    expect(screen.getByTestId('mission-stage-workspace-badge-s-ui').textContent).toBe('Bot UI')

    // 默认聚焦 running 节点 s-ui：抽屉展示脱敏路径、执行模式与 Bot UI 会话按钮
    expect(screen.getByTestId('mission-drawer-workspace-badge').textContent).toBe('Bot UI')
    expect(screen.getByTestId('mission-drawer-workspace-location').textContent).toBe('Bot UI 工作区（归属 Bot 私有目录）')
    expect(screen.getByTestId('mission-drawer-exec-mode').textContent).toBe('inplace · completed')
    expect(screen.getByTestId('mission-drawer-open-task').textContent).toBe('打开 Bot UI 会话')

    fireEvent.click(screen.getByTestId('mission-drawer-open-task'))
    expect(onOpenStageTask).toHaveBeenCalledWith({
      chatId: 'chat-ui',
      projectPath: botUiPath,
      workspaceTarget: 'bot_ui',
    })

    // 切换至 device_workspace 节点并触发下钻
    fireEvent.click(screen.getByTestId('mission-stage-s-dev'))
    expect(screen.getByTestId('mission-drawer-workspace-badge').textContent).toBe('设备工作区')
    expect(screen.getByTestId('mission-drawer-workspace-location').textContent).toBe('设备工作区（托管内部目录）')
    expect(screen.getByTestId('mission-drawer-open-task').textContent).toBe('打开设备任务会话')
    fireEvent.click(screen.getByTestId('mission-stage-open-task-s-dev'))
    expect(onOpenStageTask).toHaveBeenCalledWith({
      chatId: 'chat-dev',
      projectPath: devPath,
      workspaceTarget: 'device_workspace',
    })

    // DOM 中绝不裸露内部物理路径
    expect(container.textContent).not.toContain('/state/device-workspace')
    expect(container.textContent).not.toContain('/bot-workspaces/')
  })

  it('renders overlay drawer scrim in narrow board and closes drawer on scrim click', () => {
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({
        x: 0,
        y: 0,
        width: 680,
        height: 600,
        top: 0,
        right: 680,
        bottom: 600,
        left: 0,
        toJSON: () => ({}),
      })
    try {
      const initial: MissionGetResponse = {
        chatId: 'mission-narrow-scrim',
        title: '窄栏抽屉遮罩回归',
        projectPath: '/repo/starhive',
        ledger: {
          schemaVersion: 1,
          goal: '验证窄栏叠加抽屉遮罩点击收起',
          phase: 'running',
          milestones: [],
          stages: [
            makeStage('s1', '前端修复', [], { status: 'running', chatId: 'task-s1' }),
          ],
          budget: {
            maxAutoTurns: 10,
            autoTurnsUsed: 0,
            maxChildTasks: 12,
            childTasksCreated: 1,
            autoAdvanceEnabled: true,
          },
          updatedAt: NOW,
        },
        progress: {
          phase: 'running',
          doneMilestones: 0,
          totalMilestones: 0,
          activeChildCount: 1,
          autoAdvanceEnabled: true,
          doneStages: 0,
          totalStages: 1,
          runningStages: 1,
        },
      }

      render(
        <MissionBoard
          connection={null}
          connectionOpen={false}
          deviceOnline={false}
          deviceId="dev-1"
          chatId="mission-narrow-scrim"
          initialData={initial}
        />,
      )

      expect(screen.getByTestId('mission-board').getAttribute('data-overlay-drawer')).toBe('true')
      expect(screen.getByTestId('mission-stage-drawer').getAttribute('data-open')).toBe('true')
      const scrim = screen.getByTestId('mission-drawer-scrim')
      expect(scrim.getAttribute('aria-hidden')).toBe('true')

      fireEvent.click(scrim)
      expect(screen.getByTestId('mission-stage-drawer').getAttribute('data-open')).toBe('false')
      expect(screen.queryByTestId('mission-drawer-scrim')).toBeNull()

      fireEvent.click(screen.getByTestId('mission-stage-s1'))
      expect(screen.getByTestId('mission-stage-drawer').getAttribute('data-open')).toBe('true')
      expect(screen.getByTestId('mission-drawer-scrim')).toBeTruthy()
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('formatMissionBadge 区分 waiting_trigger，桌面端 HostControlPanel 展示真实阶段数、waitingReason 并按需展开全量阶段', async () => {
    expect(
      formatMissionBadge({
        phase: 'waiting_trigger',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 6,
        runningStages: 1,
      }),
    ).toEqual({ label: '等待触发 0/6', tone: 'run' })

    const missionStages = [
      makeStage('s1', '已完成阶段 1', [], { status: 'completed', chatId: 'arch-s1' }),
      makeStage('s2', '执行中阶段 2', ['s1'], { status: 'running', chatId: 'child-s2' }),
      makeStage('s3', '待派发阶段 3', ['s2'], { status: 'pending' }),
    ]
    const gateStages = [
      makeStage('gate_1530', '等待 15:30 盘后门禁', [], {
        kind: 'time_gate',
        status: 'running',
        waitingUntil: '2026-12-30T07:30:00.000Z',
        timeGate: { notBefore: '2026-12-30T07:30:00.000Z', reason: '等待收盘后放行' },
      }),
      makeStage('fix_batch_1', '盘后修复批次 1', ['gate_1530'], { status: 'pending' }),
    ]
    const loadMission = vi.fn(async (missionChatId: string): Promise<MissionGetResponse> => ({
      chatId: missionChatId,
      title: missionChatId,
      projectPath: '/repo/starhive',
      ledger: {
        schemaVersion: 1,
        goal: missionChatId,
        phase: missionChatId === 'm-run' ? 'running' : 'waiting_trigger',
        milestones: [],
        stages: missionChatId === 'm-run' ? missionStages : gateStages,
        budget: {
          maxAutoTurns: 10,
          autoTurnsUsed: 0,
          maxChildTasks: 12,
          childTasksCreated: 1,
          autoAdvanceEnabled: true,
        },
        updatedAt: NOW,
      },
      progress: {
        phase: missionChatId === 'm-run' ? 'running' : 'waiting_trigger',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: missionChatId === 'm-run' ? 1 : 0,
        autoAdvanceEnabled: true,
        doneStages: missionChatId === 'm-run' ? 1 : 0,
        totalStages: missionChatId === 'm-run' ? 3 : 2,
        runningStages: 1,
      },
    }))

    render(
      <HostControlPanel
        tasks={[
          {
            chatId: 'plan-run',
            title: '联合编排方案',
            engine: 'agy',
            projectPath: '/repo/starhive',
            turnState: 'idle',
            taskIntent: 'plan',
            managedMissionId: 'm-run',
            updatedAt: NOW,
          },
          {
            chatId: 'm-run',
            title: '联合编排 Mission',
            engine: 'agy',
            projectPath: '/repo/starhive',
            turnState: 'idle',
            taskKind: 'orchestrator',
            ownerPlanChatId: 'plan-run',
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
            updatedAt: NOW,
          },
          {
            chatId: 'child-s2',
            title: '执行中阶段 2',
            engine: 'agy',
            projectPath: '/repo/starhive',
            turnState: 'running',
            orchestrator: {
              deviceId: 'dev-1',
              hostId: 'bot:trade',
              parentTaskId: 'm-run',
              milestoneId: 's2',
              boundAt: NOW,
            },
            updatedAt: NOW,
          },
          {
            chatId: 'plan-gate',
            title: '盘后修复方案',
            engine: 'agy',
            projectPath: '/repo/starhive',
            turnState: 'idle',
            taskIntent: 'plan',
            managedMissionId: 'm-gate',
            updatedAt: NOW,
          },
          {
            chatId: 'm-gate',
            title: '盘后修复 Mission',
            engine: 'agy',
            projectPath: '/repo/starhive',
            turnState: 'idle',
            taskKind: 'orchestrator',
            ownerPlanChatId: 'plan-gate',
            missionProgress: {
              phase: 'waiting_trigger',
              doneMilestones: 0,
              totalMilestones: 0,
              activeChildCount: 0,
              waitingReason: '等待 15:30 盘后时间门禁',
              autoAdvanceEnabled: true,
              doneStages: 0,
              totalStages: 2,
              runningStages: 1,
            },
            updatedAt: NOW,
          },
        ]}
        decisions={[]}
        activeCanvasId=""
        disabled={false}
        loadMission={loadMission}
        onFocusDecision={vi.fn()}
        onPreviewTask={vi.fn()}
        onEnterTask={vi.fn()}
      />,
    )

    expect(screen.getByTestId('host-mission-toggle-plan-run')).toHaveTextContent('▸ 阶段 1/3')
    expect(screen.getByTestId('host-mission-toggle-plan-gate')).toHaveTextContent('▸ 阶段 0/2')
    expect(screen.getByTestId('host-control-task-primary-plan-gate')).toHaveTextContent('等待触发')
    expect(screen.getByTestId('host-control-mission-badge-plan-gate')).toHaveTextContent('等待触发 0/2')
    expect(screen.getByTestId('host-control-waiting-reason-plan-gate')).toHaveTextContent(
      '等待 15:30 盘后时间门禁',
    )

    fireEvent.click(screen.getByTestId('host-mission-toggle-plan-run'))
    await waitFor(() => {
      expect(loadMission).toHaveBeenCalledWith('m-run', undefined)
      expect(screen.getByTestId('host-mission-stage-s1')).toHaveTextContent('已完成')
      expect(screen.getByTestId('host-mission-stage-s2')).toHaveTextContent('执行中阶段 2')
      expect(screen.getByTestId('host-mission-stage-s3')).toHaveTextContent('待派发')
    })

    fireEvent.click(screen.getByTestId('host-mission-toggle-plan-gate'))
    await waitFor(() => {
      expect(loadMission).toHaveBeenCalledWith('m-gate', undefined)
      expect(screen.getByTestId('host-mission-stage-gate_1530')).toHaveTextContent('等待触发')
      expect(screen.getByTestId('host-mission-stage-fix_batch_1')).toHaveTextContent('待派发')
    })
  })
})
