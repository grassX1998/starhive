import type { HostAgentScope } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { keyForProject } from '../../state/workspaceState'
import { HostControlPanel } from './HostControlPanel'
import { HostWorkspaceRightPane } from './HostWorkspaceRightPane'
import type { HostCanvasTabId } from './HostCanvasView'
import type { HostAgentSessionState } from './useHostAgentSession'

const SCOPE: HostAgentScope = { kind: 'project', projectPath: '/workspace/starhive' }

function makeSession(): HostAgentSessionState {
  return {
    scopeKey: 'dev-1::project::/workspace/starhive',
    summary: {
      hostId: 'project:abc',
      scope: SCOPE,
      title: 'starhive · Host Agent',
      turnState: 'idle',
      modelSelection: {},
      activeTasksCount: 2,
      pendingDecisionsCount: 1,
      enabledCronsCount: 1,
      compression: {
        estimatedTokens: 4200,
        softBudgetTokens: 14000,
        hardBudgetTokens: 24000,
        compressedSpans: 1,
        prunedToolResults: 0,
        archiveDigestCount: 3,
        memoryBytes: 24,
      },
      lastSeq: 2,
      updatedAt: '2026-12-03T07:30:00.000Z',
    },
    setSummary: vi.fn(),
    board: {
      generatedAt: '2026-12-03T07:30:00.000Z',
      scope: SCOPE,
      activeTasks: [
        {
          chatId: 'task-run',
          title: '后台调研任务',
          engine: 'codex',
          projectPath: '/workspace/starhive',
          turnState: 'running',
          updatedAt: '2026-12-03T07:29:00.000Z',
        },
        {
          chatId: 'task-blocked',
          title: 'Subtask Error Analysis',
          engine: 'claude',
          projectPath: '/workspace/starhive',
          turnState: 'idle',
          branch: 'task/subtask-err',
          blockedKind: 'question',
          blockedSummary: '是否提交当前改动并创建 PR?',
          updatedAt: '2026-12-03T07:28:00.000Z',
        },
      ],
      pendingDecisions: [
        {
          chatId: 'task-blocked',
          taskTitle: 'Subtask Error Analysis',
          projectPath: '/workspace/starhive',
          kind: 'question',
          requestId: 'q-1',
          summary: '是否提交当前改动并创建 PR?',
          questionKey: 'submit_pr',
          options: ['提交并创建 PR', '暂不提交'],
          allowOther: true,
          createdAt: '2026-12-03T07:28:00.000Z',
        },
      ],
      enabledCronsCount: 1,
    },
    models: [],
    entries: [],
    hasMore: false,
    loadingOlder: false,
    loadOlderHistory: vi.fn(async () => undefined),
    loadHistoryAround: vi.fn(async () => true),
    crons: [],
    recentRuns: [],
    triggers: [],
    triggerRecentRuns: [],
    triggerTaskMeta: {},
    activeTriggersCount: 0,
    cancelTrigger: vi.fn(async () => true),
    cancelTriggersBatch: vi.fn(async () => true),
    memoryDraft: '优先保证单测通过',
    setMemoryDraft: vi.fn(),
    projectMemories: { '/workspace/starhive': '保持单文件 <= 650 行' },
    setProjectMemoryDraft: vi.fn(),
    dismissConfirmation: vi.fn(async () => true),
    streamingText: '',
    streamingReasoning: '',
    retryStatus: null,
    liveTools: [],
    queue: [],
    setQueue: vi.fn(),
    queueSupported: true,
    queueEdit: vi.fn(async () => true),
    loading: false,
    busyAction: false,
    aborting: false,
    abortTurn: vi.fn(async () => undefined),
    retryingFailedTurn: false,
    retryFailedTurnError: null,
    retryFailedTurn: vi.fn(async () => undefined),
    errorMsg: null,
    clearError: vi.fn(),
    unsupported: false,
    reloadAll: vi.fn(async () => undefined),
    runAction: vi.fn(async fn => {
      await fn(() => true)
      return true
    }),
  }
}

afterEach(() => cleanup())

describe('HostWorkspaceRightPane', () => {
  it('默认在独立设备展示壳展示两列总控任务与上下文预算卡片，支持去拍板联动与顶部警示计数', () => {
    const onFocusDecision = vi.fn()
    const onEnterTask = vi.fn()
    let canvasTab: HostCanvasTabId = 'overview'

    render(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={null}
        ready
        session={makeSession()}
        canvasTab={canvasTab}
        onCanvasTabChange={t => {
          canvasTab = t
        }}
        onFocusDecision={onFocusDecision}
        onEnterTask={onEnterTask}
        onToast={vi.fn()}
      />,
    )

    expect(screen.getByTestId('device-display-title')).toHaveTextContent('项目概览')
    expect(screen.getByTestId('device-display-overview-badge')).toHaveTextContent('1')
    expect(screen.queryByTestId('bot-display-tab-bar')).toBeNull()
    expect(screen.queryByTestId('device-overview-ideas-col')).toBeNull()
    expect(screen.getByTestId('device-overview-primary-col')).toBeTruthy()
    expect(screen.getByTestId('device-overview-secondary-col')).toBeTruthy()
    expect(screen.getByTestId('host-control-panel')).toBeTruthy()
    expect(screen.getByTestId('host-canvas-overview')).toBeTruthy()
    expect(screen.getByTestId('host-governance-panel')).toBeTruthy()

    // 点击「去拍板」触发与左侧待拍板工作台的联动
    fireEvent.click(screen.getByRole('button', { name: '去拍板' }))
    expect(onFocusDecision).toHaveBeenCalledWith('task-blocked:q-1')
  })

  it('任务预览在 Tab 1 内原地钻取不污染顶栏 Tab，并支持原地直接点选并提交回答与返回概览', async () => {
    const chatAnswer = vi.fn(async () => ({ ok: true }))
    const fakeConn = { chatAnswer } as unknown as Parameters<typeof HostWorkspaceRightPane>[0]['connection']
    let canvasTab: HostCanvasTabId = 'overview'
    const onCanvasTabChange = vi.fn((next: HostCanvasTabId) => {
      canvasTab = next
    })

    const { rerender } = render(
      <HostWorkspaceRightPane
        projectName="dev-box"
        deviceId="dev-1"
        scope={{ kind: 'device' }}
        managedProjects={['/workspace/starhive']}
        connection={fakeConn}
        ready
        session={makeSession()}
        canvasTab={canvasTab}
        onCanvasTabChange={onCanvasTabChange}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    // 不再渲染冗余的「预览进展」按钮；点击整卡（阻塞优先排在首位）即可触发原地钻取
    expect(screen.queryByRole('button', { name: '预览进展' })).toBeNull()
    fireEvent.click(screen.getByTestId('host-control-task-task-blocked'))
    expect(canvasTab).toBe('task:task-blocked')
    fireEvent.click(screen.getByTestId('host-control-task-task-run'))
    expect(canvasTab).toBe('task:task-run')

    rerender(
      <HostWorkspaceRightPane
        projectName="dev-box"
        deviceId="dev-1"
        scope={{ kind: 'device' }}
        managedProjects={['/workspace/starhive']}
        connection={fakeConn}
        ready
        session={makeSession()}
        canvasTab="task:task-blocked"
        onCanvasTabChange={onCanvasTabChange}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    // 独立设备展示壳不渲染自举页 Tab；任务预览内出现「← 返回概览」与任务预览
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.getByTestId('host-canvas-back-overview').textContent).toContain('返回概览')
    expect(screen.getByTestId('host-canvas-task-task-blocked')).toBeTruthy()
    expect(screen.queryByRole('tab', { name: /进展 ·/ })).toBeNull()

    // 任务预览区直接内嵌交互选择卡与「提交回答」按钮
    const submitBtn = screen.getByTestId('decision-submit-answer') as HTMLButtonElement
    expect(submitBtn.textContent).toBe('提交回答')
    expect(submitBtn.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: /提交并创建 PR/ }))
    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(chatAnswer).toHaveBeenCalledWith('dev-1', 'task-blocked', 'q-1', {
        answers: { submit_pr: ['提交并创建 PR'] },
      })
    })

    // 点击一键返回概览
    fireEvent.click(screen.getByTestId('host-canvas-back-overview'))
    expect(onCanvasTabChange).toHaveBeenLastCalledWith('overview')
  })

  it('活跃任务面板正确拆分主执行态与次级 CI 标签，展示子任务运行中、自动合并中并过滤无 PR 历史 CI 误报', () => {
    const session = makeSession()
    session.board = {
      generatedAt: '2026-12-04T06:30:00.000Z',
      scope: SCOPE,
      activeTasks: [
        {
          chatId: 't-nopr-ci',
          title: '刚切分支未建 PR',
          engine: 'claude',
          projectPath: '/workspace/starhive',
          turnState: 'idle',
          branch: 'task/fresh',
          ciState: 'failed',
          updatedAt: '2026-12-04T06:29:00.000Z',
        },
        {
          chatId: 't-run-ci',
          title: '修复 CI 中的任务',
          engine: 'codex',
          projectPath: '/workspace/starhive',
          turnState: 'running',
          branch: 'task/fix-ci',
          prNumber: 42,
          prState: 'open',
          ciState: 'failed',
          updatedAt: '2026-12-04T06:28:00.000Z',
        },
        {
          chatId: 't-sub',
          title: '后台子任务运行态',
          engine: 'agy',
          projectPath: '/workspace/starhive',
          turnState: 'idle',
          runningSubagents: 2,
          runningBgTasks: 1,
          updatedAt: '2026-12-04T06:27:00.000Z',
        },
        {
          chatId: 't-automerge',
          title: 'PR 自动合并中任务',
          engine: 'claude',
          projectPath: '/workspace/starhive',
          turnState: 'idle',
          branch: 'task/auto-merge',
          prNumber: 99,
          prState: 'open',
          ciState: 'running',
          deliveryPhase: 'watching',
          autoMerge: true,
          updatedAt: '2026-12-04T06:26:00.000Z',
        },
        {
          chatId: 't-draft',
          title: 'Draft PR 不算自动合并',
          engine: 'claude',
          projectPath: '/workspace/starhive',
          turnState: 'idle',
          branch: 'task/draft',
          prNumber: 100,
          prState: 'open',
          prDraft: true,
          deliveryPhase: 'watching',
          autoMerge: true,
          updatedAt: '2026-12-04T06:25:00.000Z',
        },
      ],
      pendingDecisions: [],
      enabledCronsCount: 0,
    }

    render(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={null}
        ready
        session={session}
        canvasTab="overview"
        onCanvasTabChange={vi.fn()}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    // 1) 运行中 + 开放 PR CI 失败：主徽章为「运行中」，次级标签展示「CI 失败」
    expect(screen.getByTestId('host-control-task-primary-t-run-ci').textContent).toBe('运行中')
    expect(screen.getByTestId('host-control-task-ci-t-run-ci').textContent).toBe('CI 失败')

    // 2) 主 Turn idle + 后台子任务：展示「子任务运行中 (3)」
    expect(screen.getByTestId('host-control-task-primary-t-sub').textContent).toBe('子任务运行中 (3)')

    // 3) PR 自动合并中：展示「自动合并中」，且 Draft PR 展示「PR 草稿」
    expect(screen.getByTestId('host-control-task-primary-t-automerge').textContent).toBe('自动合并中')
    expect(screen.getByTestId('host-control-task-primary-t-draft').textContent).toBe('PR 草稿')

    // 4) 无 PR 历史 CI 失败：主徽章为「空闲」，绝不展示 CI 失败标签，且排在运行/子任务/自动合并之后
    expect(screen.getByTestId('host-control-task-primary-t-nopr-ci').textContent).toBe('空闲')
    expect(screen.queryByTestId('host-control-task-ci-t-nopr-ci')).toBeNull()

    const rows = Array.from(
      screen.getByTestId('host-control-panel').querySelectorAll('[data-testid^="host-control-task-t-"]'),
    ).map(el => el.getAttribute('data-testid'))
    expect(rows).toEqual([
      'host-control-task-t-run-ci',
      'host-control-task-t-sub',
      'host-control-task-t-automerge',
      'host-control-task-t-nopr-ci',
      'host-control-task-t-draft',
    ])

    // 5) 点击「运行中」KPI：包含运行中、子任务运行中与自动合并中（共 3 项）
    fireEvent.click(screen.getByRole('button', { name: /运行中\s*3/ }))
    const filteredRows = Array.from(
      screen.getByTestId('host-control-panel').querySelectorAll('[data-testid^="host-control-task-t-"]'),
    ).map(el => el.getAttribute('data-testid'))
    expect(filteredRows).toEqual([
      'host-control-task-t-run-ci',
      'host-control-task-t-sub',
      'host-control-task-t-automerge',
    ])
  })

  it('点击任务整卡或按 Enter 均可触发右侧预览，点击卡内动作按钮不冒泡触发预览', () => {
    const onCanvasTabChange = vi.fn()
    const onFocusDecision = vi.fn()
    const onEnterTask = vi.fn()
    const onQuickReplyTask = vi.fn()

    render(
      <HostWorkspaceRightPane
        projectName="dev-box"
        deviceId="dev-1"
        scope={{ kind: 'device' }}
        connection={null}
        ready
        session={makeSession()}
        canvasTab="overview"
        onCanvasTabChange={onCanvasTabChange}
        onFocusDecision={onFocusDecision}
        onQuickReplyTask={onQuickReplyTask}
        onEnterTask={onEnterTask}
        onToast={vi.fn()}
      />,
    )

    // 不渲染冗余的「预览进展」按钮
    expect(screen.queryByRole('button', { name: '预览进展' })).toBeNull()

    // 点击卡片主体触发预览
    const runCard = screen.getByTestId('host-control-task-task-run')
    fireEvent.click(runCard)
    expect(onCanvasTabChange).toHaveBeenLastCalledWith('task:task-run')

    // 键盘 Enter / Space 同样触发预览
    const blockedCard = screen.getByTestId('host-control-task-task-blocked')
    fireEvent.keyDown(blockedCard, { key: 'Enter' })
    expect(onCanvasTabChange).toHaveBeenLastCalledWith('task:task-blocked')
    fireEvent.keyDown(runCard, { key: ' ' })
    expect(onCanvasTabChange).toHaveBeenLastCalledWith('task:task-run')

    // 点击卡片内部动作按钮（主动作与次级菜单）不会冒泡再次触发 onCanvasTabChange
    onCanvasTabChange.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '去拍板' }))
    expect(onFocusDecision).toHaveBeenCalledWith('task-blocked:q-1')
    expect(onCanvasTabChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('host-control-task-more-task-blocked'))
    fireEvent.click(screen.getByRole('menuitem', { name: '进会话 ↗' }))
    expect(onEnterTask).toHaveBeenCalledWith('task-blocked', '/workspace/starhive')
    expect(onCanvasTabChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('host-control-task-more-task-blocked'))
    fireEvent.click(screen.getByRole('menuitem', { name: '引用回复' }))
    expect(onQuickReplyTask).toHaveBeenCalledTimes(1)
    expect(onCanvasTabChange).not.toHaveBeenCalled()
  })

  it('运行中且挂待确认的任务在卡片与预览页并列展示双徽标，且顶部 KPI 双维独立计数不漏算', () => {
    const session = makeSession()
    const proj = '/workspace/starhive'
    session.board = {
      generatedAt: '2026-12-04T08:00:00.000Z',
      scope: SCOPE,
      activeTasks: [
        { chatId: 't-run-pr', title: '拉取最新 master 解冲突', engine: 'agy', projectPath: proj, turnState: 'running', branch: 'task/conflict-fix', prNumber: 108, prState: 'open', deliveryPhase: 'paused', updatedAt: '2026-12-04T07:55:00.000Z' },
        { chatId: 't-run-plain', title: '普通运行中任务', engine: 'codex', projectPath: proj, turnState: 'running', updatedAt: '2026-12-04T07:59:00.000Z' },
        { chatId: 't-sub-review', title: '后台子任务且挂待验收', engine: 'claude', projectPath: proj, turnState: 'idle', runningSubagents: 2, updatedAt: '2026-12-04T07:50:00.000Z' },
        { chatId: 't-merged-rec', title: '已合并待回收任务', engine: 'claude', projectPath: proj, turnState: 'idle', prNumber: 105, prState: 'merged', updatedAt: '2026-12-04T07:40:00.000Z' },
      ],
      pendingDecisions: [],
      pendingTaskConfirmations: [
        { id: 'conf:t-run-pr', taskRef: { chatId: 't-run-pr', title: '拉取最新 master 解冲突', projectPath: proj, branch: 'task/conflict-fix' }, category: 'pr_merge', state: 'pending', summary: '自动交付已暂停：合并冲突待处理', createdAt: '2026-12-04T07:50:00.000Z', updatedAt: '2026-12-04T07:55:00.000Z' },
        { id: 'conf:t-sub-review', taskRef: { chatId: 't-sub-review', title: '后台子任务且挂待验收', projectPath: proj }, category: 'review_result', state: 'pending', summary: '请验收阶段成果', createdAt: '2026-12-04T07:45:00.000Z', updatedAt: '2026-12-04T07:50:00.000Z' },
        { id: 'conf:t-merged-rec', taskRef: { chatId: 't-merged-rec', title: '已合并待回收任务', projectPath: proj }, category: 'recycle_confirm', state: 'pending', summary: 'PR #105 已合并，待回收 Worktree', createdAt: '2026-12-04T07:35:00.000Z', updatedAt: '2026-12-04T07:40:00.000Z' },
      ],
      enabledCronsCount: 0,
    }

    const { rerender } = render(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={null}
        ready
        session={session}
        canvasTab="overview"
        onCanvasTabChange={vi.fn()}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    expect(screen.getByTestId('host-control-task-primary-t-run-pr').textContent).toBe('运行中')
    expect(screen.getByTestId('host-control-task-conf-t-run-pr').textContent).toBe('PR 待确认')
    expect(screen.getByTestId('host-control-task-primary-t-sub-review').textContent).toBe('子任务运行中 (2)')
    expect(screen.getByTestId('host-control-task-conf-t-sub-review').textContent).toBe('待验收')
    expect(screen.getByTestId('host-control-task-primary-t-merged-rec').textContent).toBe('待回收')
    expect(screen.queryByTestId('host-control-task-conf-t-merged-rec')).toBeNull()

    const attentionBtn = screen.getByRole('button', { name: /待确认\s*3/ })
    const runningBtn = screen.getByRole('button', { name: /运行中\s*3/ })
    const mergedBtn = screen.getByRole('button', { name: /最近回收\s*1/ })
    expect(screen.getByRole('button', { name: /全部\s*4/ })).toBeTruthy()

    const listTaskIds = (): Array<string | null> =>
      Array.from(
        screen.getByTestId('host-control-panel').querySelectorAll('[data-testid^="host-control-task-t-"]'),
      ).map(el => el.getAttribute('data-testid'))

    fireEvent.click(runningBtn)
    expect(listTaskIds()).toEqual([
      'host-control-task-t-run-pr',
      'host-control-task-t-run-plain',
      'host-control-task-t-sub-review',
    ])
    fireEvent.click(attentionBtn)
    expect(listTaskIds()).toEqual([
      'host-control-task-t-merged-rec',
      'host-control-task-t-run-pr',
      'host-control-task-t-sub-review',
    ])
    fireEvent.click(mergedBtn)
    expect(listTaskIds()).toEqual(['host-control-task-t-merged-rec'])

    rerender(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={null}
        ready
        session={session}
        canvasTab="task:t-run-pr"
        onCanvasTabChange={vi.fn()}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )
    expect(screen.getByTestId('host-canvas-task-conf-t-run-pr').textContent).toBe('PR 待确认')
  })

  it('多活跃任务（25 条）与待审提案共存时全部渲染且各筛选 Tab 完整无截断', () => {
    const session = makeSession()
    const proj = '/workspace/starhive'
    session.board = {
      generatedAt: '2026-12-04T08:00:00.000Z',
      scope: SCOPE,
      activeTasks: Array.from({ length: 25 }, (_, i) => ({
        chatId: `t-bulk-${i + 1}`,
        title: `批量活跃任务 #${i + 1}`,
        engine: 'codex' as const,
        projectPath: proj,
        turnState: i < 15 ? ('running' as const) : ('idle' as const),
        ...(i >= 20 ? { prNumber: 200 + i, prState: 'merged' as const } : {}),
        updatedAt: `2026-12-04T07:${String(59 - i).padStart(2, '0')}:00.000Z`,
      })),
      pendingDecisions: [],
      pendingTaskConfirmations: [],
      enabledCronsCount: 0,
    }

    render(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={null}
        ready
        session={session}
        canvasTab="overview"
        onCanvasTabChange={vi.fn()}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    const panel = screen.getByTestId('host-control-panel')
    const countRendered = (): number =>
      panel.querySelectorAll('[data-testid^="host-control-task-t-bulk-"]').length

    expect(panel.textContent).toContain('活跃任务（25）')
    expect(countRendered()).toBe(25)
    expect(screen.getByTestId('host-control-task-t-bulk-25')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /^运行中\s*15$/ }))
    expect(countRendered()).toBe(15)
    fireEvent.click(screen.getByRole('button', { name: /^最近回收\s*5$/ }))
    expect(countRendered()).toBe(5)
    fireEvent.click(screen.getByRole('button', { name: /^全部\s*25$/ }))
    expect(countRendered()).toBe(25)
  })

  it('一键归档已合并免二次确认串行归档、展示进度并同步状态，单任务归档仍走 onArchiveTask', async () => {
    const session = makeSession()
    const proj = '/workspace/starhive'
    session.board = {
      generatedAt: '2026-12-15T02:00:00.000Z',
      scope: SCOPE,
      activeTasks: [
        {
          chatId: 't-m1',
          title: '已合并任务 A',
          engine: 'claude',
          projectPath: proj,
          turnState: 'idle',
          prNumber: 201,
          prState: 'merged',
          updatedAt: '2026-12-15T01:59:00.000Z',
        },
        {
          chatId: 't-m2',
          title: '已合并但脏工作区 B',
          engine: 'codex',
          projectPath: proj,
          turnState: 'idle',
          prNumber: 202,
          prState: 'merged',
          updatedAt: '2026-12-15T01:58:00.000Z',
        },
        {
          chatId: 't-run',
          title: '运行中任务 C',
          engine: 'claude',
          projectPath: proj,
          turnState: 'running',
          updatedAt: '2026-12-15T01:57:00.000Z',
        },
      ],
      pendingDecisions: [],
      pendingTaskConfirmations: [],
      enabledCronsCount: 0,
    }

    let resolveFirst!: (val: unknown) => void
    const archiveTask = vi.fn((_deviceId: string, chatId: string, _force?: boolean) => {
      if (chatId === 't-m1') {
        return new Promise(resolve => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve({
        archived: false,
        blocked: {
          reason: 'not_merged',
          branch: 'task/dirty-b',
          baseBranch: 'master',
          dirtyFiles: 2,
          unpushedCommits: 0,
        },
      })
    })
    const fakeConn = { archiveTask } as unknown as Parameters<typeof HostWorkspaceRightPane>[0]['connection']
    const onArchiveTask = vi.fn()
    const onTasksArchived = vi.fn()
    const onToast = vi.fn()

    render(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={fakeConn}
        ready
        session={session}
        canvasTab="overview"
        onCanvasTabChange={vi.fn()}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onArchiveTask={onArchiveTask}
        onTasksArchived={onTasksArchived}
        onToast={onToast}
      />,
    )

    const batchBtn = screen.getByTestId('host-archive-all-merged') as HTMLButtonElement
    expect(batchBtn.textContent).toBe('一键归档已合并 (2)')
    expect(batchBtn.disabled).toBe(false)

    // 点击一键归档：不触发 onArchiveTask，按钮立即禁用并展示进度
    fireEvent.click(batchBtn)
    expect(onArchiveTask).not.toHaveBeenCalled()
    expect(batchBtn.disabled).toBe(true)
    expect(batchBtn.textContent).toBe('归档中 (0/2)…')
    expect(archiveTask).toHaveBeenCalledTimes(1)
    expect(archiveTask).toHaveBeenCalledWith('dev-1', 't-m1', false)

    // 第一个任务完成，进入第二个任务
    resolveFirst({
      archived: true,
      reason: 'merged',
      cleanup: {
        worktreeRemoved: true,
        branchDeleted: true,
        terminalsKilled: 0,
        sharedByOthers: false,
      },
    })

    await waitFor(() => {
      expect(archiveTask).toHaveBeenCalledTimes(2)
      expect(archiveTask).toHaveBeenNthCalledWith(2, 'dev-1', 't-m2', false)
      expect(onTasksArchived).toHaveBeenCalledWith([
        { nodeId: 'dev-1', projectKey: keyForProject({ deviceId: 'dev-1', path: proj }), chatId: 't-m1' },
      ])
      expect(session.reloadAll).toHaveBeenCalledTimes(1)
      expect(onToast).toHaveBeenCalledWith(
        '已归档 1/2 个任务，1 个被门禁拦截保留（保留项可单独点击归档查看原因）',
      )
    })
    expect(onArchiveTask).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(batchBtn.disabled).toBe(false)
    })

    // 单任务归档按钮仍正常走 onArchiveTask（用于弹出单任务详情/阻断弹窗）
    const singleArchiveBtn = screen
      .getByTestId('host-control-task-acts-t-m2')
      .querySelector('button') as HTMLButtonElement
    expect(singleArchiveBtn.textContent).toBe('归档')
    fireEvent.click(singleArchiveBtn)
    expect(onArchiveTask).toHaveBeenCalledTimes(1)
    expect(onArchiveTask).toHaveBeenCalledWith('t-m2', proj)
  })

  it('在最近自动回收列表与已归档任务预览页点击「恢复继续对话」调用 task.reopen 并刷新状态板', async () => {
    const reopenTask = vi.fn(async () => ({
      reopened: true as const,
      chatId: 't-arch-plan',
      recyclePolicy: 'manual' as const,
    }))
    const conn = { reopenTask } as unknown as Parameters<typeof HostWorkspaceRightPane>[0]['connection']
    const onToast = vi.fn()
    const session = makeSession()
    session.board = {
      generatedAt: '2026-12-15T00:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
      recentAutoArchived: [
        {
          chatId: 't-arch-plan',
          title: '已归档方案设计',
          projectPath: '/repo/demo',
          archivedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
          summary: '方案设计完成',
          taskIntent: 'plan',
        },
      ],
    }

    render(
      <HostWorkspaceRightPane
        projectName="demo"
        deviceId="dev-1"
        scope={{ kind: 'device' }}
        connection={conn}
        ready
        session={session}
        canvasTab="task:t-arch-plan"
        onCanvasTabChange={vi.fn()}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onToast={onToast}
      />,
    )

    fireEvent.click(screen.getByTestId('host-canvas-task-reopen-btn'))
    await waitFor(() => {
      expect(reopenTask).toHaveBeenCalledWith('dev-1', {
        chatId: 't-arch-plan',
        recyclePolicy: 'manual',
      })
      expect(session.reloadAll).toHaveBeenCalledTimes(1)
      expect(onToast).toHaveBeenCalledWith('已恢复任务「已归档方案设计」，可继续对话')
    })
  })

  it('Plan ↔ Mission 复合条目补齐归档联动、待确认/待决策穿透、直达推进图菜单与画布双面切换', async () => {
    const proj = '/workspace/starhive'
    const session = makeSession()
    session.board = {
      generatedAt: '2026-12-16T06:00:00.000Z',
      scope: SCOPE,
      activeTasks: [
        {
          chatId: 'plan-c1',
          title: '架构改造方案',
          engine: 'claude',
          projectPath: proj,
          turnState: 'idle',
          // 刻意省略 taskIntent，验证绑定 Mission 时仍渲染「方案+监护」
          managedMissionId: 'mission-c1',
          updatedAt: '2026-12-16T05:50:00.000Z',
        },
        {
          chatId: 'mission-c1',
          title: '架构改造 Mission',
          engine: 'claude',
          projectPath: proj,
          turnState: 'idle',
          taskKind: 'orchestrator',
          ownerPlanChatId: 'plan-c1',
          missionProgress: {
            phase: 'completed',
            doneMilestones: 0,
            totalMilestones: 0,
            activeChildCount: 0,
            autoAdvanceEnabled: true,
            doneStages: 2,
            totalStages: 2,
          },
          updatedAt: '2026-12-16T05:59:00.000Z',
        },
        {
          chatId: 'plan-orphan',
          title: 'Mission 已归档的方案',
          engine: 'claude',
          projectPath: proj,
          turnState: 'idle',
          taskIntent: 'plan',
          managedMissionId: 'mission-gone',
          updatedAt: '2026-12-16T05:40:00.000Z',
        },
      ],
      pendingDecisions: [
        {
          chatId: 'mission-c1',
          taskTitle: '架构改造 Mission',
          projectPath: proj,
          kind: 'question',
          requestId: 'q-m1',
          summary: '是否继续执行收尾阶段？',
          questionKey: 'next_step',
          options: ['继续', '暂停'],
          allowOther: false,
          createdAt: '2026-12-16T05:58:00.000Z',
        },
      ],
      pendingTaskConfirmations: [
        {
          id: 'conf:mission-c1',
          taskRef: { chatId: 'mission-c1', title: '架构改造 Mission', projectPath: proj },
          category: 'review_result',
          state: 'pending',
          summary: 'Mission 阶段已全部完成，请验收',
          createdAt: '2026-12-16T05:58:00.000Z',
          updatedAt: '2026-12-16T05:59:00.000Z',
        },
      ],
      enabledCronsCount: 0,
    }

    const archiveTask = vi.fn(async () => ({ archived: true as const, reason: 'merged' as const }))
    const fakeConn = { archiveTask } as unknown as Parameters<typeof HostWorkspaceRightPane>[0]['connection']
    const onArchiveTask = vi.fn()
    const onFocusDecision = vi.fn()
    const onEnterTask = vi.fn()
    const onCanvasTabChange = vi.fn()

    const { rerender } = render(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={fakeConn}
        ready
        session={session}
        canvasTab="overview"
        onCanvasTabChange={onCanvasTabChange}
        onFocusDecision={onFocusDecision}
        onEnterTask={onEnterTask}
        onArchiveTask={onArchiveTask}
        onToast={vi.fn()}
      />,
    )

    // 1) Plan 与 Mission 聚合为单卡，不重复渲染 mission-c1，且无 taskIntent 仍渲染「方案+监护」
    const compositeCard = screen.getByTestId('host-control-task-plan-c1')
    expect(screen.queryByTestId('host-control-task-mission-c1')).toBeNull()
    expect(compositeCard.textContent).toContain('方案+监护')

    // 2) 挂在 mission-c1 上的待确认与待决策穿透到复合条目：KPI 待确认=1，主徽标=待验收，点击「去拍板」定位 mission-c1:q-m1
    expect(screen.getByRole('button', { name: /待确认\s*1/ })).toBeTruthy()
    expect(screen.getByTestId('host-control-task-primary-plan-c1').textContent).toBe('待验收')
    fireEvent.click(screen.getByRole('button', { name: '去拍板' }))
    expect(onFocusDecision).toHaveBeenCalledWith('mission-c1:q-m1')

    // 3) 关联 Mission 已归档的 Plan 弱化主徽标为「已孵化方案」
    expect(screen.getByTestId('host-control-task-primary-plan-orphan').textContent).toBe('已孵化方案')

    // 4) 次级菜单包含「查看推进图 ↗」（直达 mission-c1）与「归档」（触发 boundMission 的归档联动）
    fireEvent.click(screen.getByTestId('host-control-task-more-plan-c1'))
    fireEvent.click(screen.getByRole('menuitem', { name: '查看推进图 ↗' }))
    expect(onEnterTask).toHaveBeenCalledWith('mission-c1', proj)

    fireEvent.click(screen.getByTestId('host-control-task-more-plan-c1'))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档' }))
    expect(onArchiveTask).toHaveBeenCalledWith('mission-c1', proj)

    // 5) 一键归档已合并传入的是 mission-c1 而非 plan-c1
    fireEvent.click(screen.getByTestId('host-archive-all-merged'))
    await waitFor(() => {
      expect(archiveTask).toHaveBeenCalledWith('dev-1', 'mission-c1', false)
    })

    // 6) 原地钻取 task:plan-c1 时，顶栏展示双面切换 Tab，点击「⊞ 推进图」原地切换到 task:mission-c1
    rerender(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={fakeConn}
        ready
        session={session}
        canvasTab="task:plan-c1"
        onCanvasTabChange={onCanvasTabChange}
        onFocusDecision={onFocusDecision}
        onEnterTask={onEnterTask}
        onArchiveTask={onArchiveTask}
        onToast={vi.fn()}
      />,
    )
    expect(screen.getByTestId('host-canvas-dual-tabs')).toBeTruthy()
    fireEvent.click(screen.getByTestId('host-canvas-tab-mission'))
    expect(onCanvasTabChange).toHaveBeenCalledWith('task:mission-c1')
  })

  it('委托任务卡片渲染「委托 · 对方 Bot / 节点」徽标，远端最近自动回收展示节点标识', () => {
    render(
      <HostControlPanel
        title="子任务"
        viewerBotId="bot:scn_infra"
        tasks={[
          {
            chatId: 'rem-dlg-1',
            title: 'Windows 服务状态排查',
            engine: 'claude',
            projectPath: 'C:\\Users\\alice\\.local\\share\\starhive-broker2\\state\\device-workspace',
            turnState: 'running',
            deviceId: 'dev-win-1',
            deviceHostname: 'win-node',
            isRemote: true,
            orchestrator: {
              deviceId: 'dev-win-1',
              hostId: 'bot:host:dev-win-1',
              botId: 'bot:host:dev-win-1',
              botName: 'win-node Host',
              delegatedFromBotId: 'bot:scn_infra',
              delegatedFromBotName: '基础设施与多节点',
              delegatedFromDeviceId: 'dev-root',
              delegationId: 'dlg_xyz',
              boundAt: '2026-12-16T06:00:00.000Z',
            },
            updatedAt: '2026-12-16T06:05:00.000Z',
          },
        ]}
        decisions={[]}
        recentAutoArchived={[
          {
            chatId: 'rem-arch-1',
            title: 'Windows 定时巡检',
            projectPath: 'C:\\Users\\alice\\.local\\share\\starhive-broker2\\state\\device-workspace',
            archivedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            summary: '远端任务 [win-node] 已自动安全归档',
            deviceId: 'dev-win-1',
            deviceHostname: 'win-node',
          },
        ]}
        activeCanvasId="overview"
        disabled={false}
        onFocusDecision={vi.fn()}
        onPreviewTask={vi.fn()}
        onEnterTask={vi.fn()}
        onInspectArchivedTask={vi.fn()}
      />,
    )

    expect(screen.getByTestId('host-control-task-delegated-rem-dlg-1')).toHaveTextContent(
      '委托 · win-node Host / win-node',
    )
    fireEvent.click(screen.getByTestId('recent-auto-archived-toggle'))
    expect(screen.getByTestId('recent-auto-archived-remote-rem-arch-1')).toHaveTextContent('[win-node]')
  })

  it('renders Bot UI badge, excludes hidden system workspaces from project filter, and allows reopening auto-archived Bot UI task', () => {
    const botUiPath = '/home/u/.starhive/bot-workspaces/bot_scn_demo-1234'
    const onReopen = vi.fn()
    render(
      <HostControlPanel
        managedProjects={['/workspace/starhive', botUiPath, '/home/u/.starhive/state/device-workspace']}
        tasks={[
          {
            chatId: 'bot-ui-task-1',
            title: '优化自定义仪表盘',
            engine: 'codex',
            projectPath: botUiPath,
            turnState: 'idle',
            taskIntent: 'execute',
            workspaceMode: 'inplace',
            updatedAt: '2026-12-17T02:10:00.000Z',
          },
        ]}
        decisions={[]}
        recentAutoArchived={[
          {
            chatId: 'bot-ui-arch-1',
            title: '历史 UI 页面改造',
            projectPath: botUiPath,
            taskIntent: 'execute',
            archivedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
            summary: 'Bot UI 任务静置自动安全归档',
          },
        ]}
        activeCanvasId="overview"
        disabled={false}
        onFocusDecision={vi.fn()}
        onPreviewTask={vi.fn()}
        onEnterTask={vi.fn()}
        onReopenArchivedTask={onReopen}
      />,
    )

    expect(screen.getByTestId('host-control-task-bot-ui-bot-ui-task-1')).toHaveTextContent('Bot UI')
    const select = screen.queryByRole('combobox')
    if (select !== null) {
      expect(select.textContent).not.toContain('bot_scn_demo-1234')
      expect(select.textContent).not.toContain('device-workspace')
    }
    fireEvent.click(screen.getByTestId('recent-auto-archived-toggle'))
    expect(screen.getByTestId('recent-auto-archived-item-bot-ui-arch-1')).toHaveTextContent('Bot UI')
    fireEvent.click(screen.getByTestId('recent-auto-archived-reopen-bot-ui-arch-1'))
    expect(onReopen).toHaveBeenCalledTimes(1)
  })
})
