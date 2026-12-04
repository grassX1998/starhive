import type { HostAgentScope, HostProposal } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HostWorkspaceRightPane, type HostSideTab } from './HostWorkspaceRightPane'
import type { HostCanvasTabId } from './HostCanvasView'
import type { HostAgentSessionState } from './useHostAgentSession'

const SCOPE: HostAgentScope = { kind: 'project', projectPath: '/workspace/starhive' }

const PROPOSAL: HostProposal = {
  id: 'prop-1',
  hostId: 'project:abc',
  scope: SCOPE,
  status: 'pending',
  title: '消除重连重复订阅',
  category: 'reliability',
  severity: 'medium',
  fingerprint: 'fp-1',
  summary: '重连前清理旧监听句柄',
  context: '诊断详情',
  proposedPlan: '增加代际校验',
  affectedFiles: ['packages/web/src/components/hostAgent/useHostAgentSession.ts'],
  suggestedEngine: 'claude',
  createdAt: '2026-12-03T07:00:00.000Z',
  updatedAt: '2026-12-03T07:00:00.000Z',
}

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
      pendingProposalsCount: 1,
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
      pendingProposalsCount: 1,
      enabledCronsCount: 1,
    },
    models: [],
    entries: [],
    hasMore: false,
    loadingOlder: false,
    loadOlderHistory: vi.fn(async () => undefined),
    loadHistoryAround: vi.fn(async () => true),
    proposals: [PROPOSAL],
    crons: [],
    recentRuns: [],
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
  it('默认激活项目总控，支持去拍板联动、预览提案及切换到巡检与记忆', async () => {
    const onFocusDecision = vi.fn()
    const onEnterTask = vi.fn()
    let sideTab: HostSideTab = 'control'
    let canvasTab: HostCanvasTabId = 'overview'

    const { rerender } = render(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={null}
        ready
        session={makeSession()}
        sideTab={sideTab}
        canvasTab={canvasTab}
        treeCollapsed={false}
        treeWidth={280}
        onSideTabChange={t => {
          sideTab = t
        }}
        onCanvasTabChange={t => {
          canvasTab = t
        }}
        onTreeWidth={vi.fn()}
        onToggleTree={vi.fn()}
        onShowTree={vi.fn()}
        onFocusDecision={onFocusDecision}
        onEnterTask={onEnterTask}
        onToast={vi.fn()}
        editorSlot={<div data-testid="editor-slot">editor</div>}
      />,
    )

    expect(screen.getByTestId('host-control-panel')).toBeTruthy()
    expect(screen.getByTestId('host-canvas-overview')).toBeTruthy()

    // 点击「去拍板」触发与左侧待拍板工作台的联动
    fireEvent.click(screen.getByRole('button', { name: '去拍板' }))
    expect(onFocusDecision).toHaveBeenCalledWith('task-blocked:q-1')

    // 点击待审提案打开右侧完整方案页
    fireEvent.click(screen.getByText('消除重连重复订阅'))
    expect(canvasTab).toBe('proposal:prop-1')

    rerender(
      <HostWorkspaceRightPane
        projectName="starhive"
        deviceId="dev-1"
        scope={SCOPE}
        connection={null}
        ready
        session={makeSession()}
        sideTab="governance"
        canvasTab="proposal:prop-1"
        treeCollapsed={false}
        treeWidth={280}
        onSideTabChange={vi.fn()}
        onCanvasTabChange={vi.fn()}
        onTreeWidth={vi.fn()}
        onToggleTree={vi.fn()}
        onShowTree={vi.fn()}
        onFocusDecision={onFocusDecision}
        onEnterTask={onEnterTask}
        onToast={vi.fn()}
        editorSlot={<div data-testid="editor-slot">editor</div>}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('host-governance-panel')).toBeTruthy()
      expect(screen.getByTestId('host-canvas-proposal-prop-1')).toBeTruthy()
    })
  })

  it('任务预览采用单预览替换不堆叠多 Tab，并支持原地直接点选并提交回答', async () => {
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
        sideTab="control"
        canvasTab={canvasTab}
        treeCollapsed={false}
        treeWidth={280}
        onSideTabChange={vi.fn()}
        onCanvasTabChange={onCanvasTabChange}
        onTreeWidth={vi.fn()}
        onToggleTree={vi.fn()}
        onShowTree={vi.fn()}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    // 先点第一个任务预览（阻塞优先排在首位），再点第二个任务预览：均通过单一 canvasTab 直接替换，无堆叠 Tab 栏
    const previewBtns = screen.getAllByRole('button', { name: '预览进展' })
    fireEvent.click(previewBtns[0]!)
    expect(canvasTab).toBe('task:task-blocked')
    fireEvent.click(previewBtns[1]!)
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
        sideTab="control"
        canvasTab="task:task-blocked"
        treeCollapsed={false}
        treeWidth={280}
        onSideTabChange={vi.fn()}
        onCanvasTabChange={onCanvasTabChange}
        onTreeWidth={vi.fn()}
        onToggleTree={vi.fn()}
        onShowTree={vi.fn()}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    // 单预览顶部只出现「← 返回态势总览」，不出现多个 task tab
    expect(screen.getByTestId('host-canvas-back-overview')).toBeTruthy()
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

    // 点击一键返回态势总览
    fireEvent.click(screen.getByTestId('host-canvas-back-overview'))
    expect(onCanvasTabChange).toHaveBeenLastCalledWith('overview')
  })
})
