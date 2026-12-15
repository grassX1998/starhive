import type {
  HostAgentPendingDecision,
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PendingConfirmationsStrip } from './PendingConfirmationsStrip'

const REVIEW_CONF: HostAgentTaskConfirmation = {
  id: 'conf:task-auth',
  taskRef: { chatId: 'task-auth', title: '修复鉴权超时', projectPath: '/workspace/starhive' },
  category: 'review_result',
  state: 'pending',
  summary: '鉴权超时修复已通过单测，请验收',
  reportSeq: 2,
  createdAt: '2026-12-03T08:04:00.000Z',
  updatedAt: '2026-12-03T08:05:00.000Z',
}

const DECISION: HostAgentPendingDecision = {
  chatId: 'task-card',
  taskTitle: '数据库迁移',
  projectPath: '/workspace/starhive',
  kind: 'question',
  requestId: 'q-db-1',
  summary: '是否启用零停机双写方案？',
  questionKey: 'strategy',
  options: ['启用双写', '停机窗口直接迁移'],
  allowOther: true,
  createdAt: '2026-12-03T08:04:30.000Z',
}

function renderStrip(overrides: Partial<Parameters<typeof PendingConfirmationsStrip>[0]> = {}) {
  const props = {
    confirmations: [REVIEW_CONF],
    decisions: [DECISION],
    onLocateReport: vi.fn(),
    onQuickReply: vi.fn(),
    onDismiss: vi.fn(),
    onFocusDecision: vi.fn(),
    ...overrides,
  }
  render(<PendingConfirmationsStrip {...props} />)
  return props
}

afterEach(() => cleanup())

describe('PendingConfirmationsStrip「已阅」一键关闭', () => {
  it('折叠态待确认 chip 旁提供「已阅」按钮，点击直接消解且不触发快速回复', () => {
    const props = renderStrip()
    const dismiss = screen.getByTestId('host-pending-dismiss-task-auth')
    expect(dismiss.textContent).toContain('已阅')
    fireEvent.click(dismiss)
    expect(props.onDismiss).toHaveBeenCalledWith('task-auth')
    expect(props.onQuickReply).not.toHaveBeenCalled()
  })

  it('阻塞决策（decisions / decision_needed）不在顶部条重复展示，仅保留待验收汇报', () => {
    const decisionConf: HostAgentTaskConfirmation = {
      ...REVIEW_CONF,
      id: 'conf:task-card',
      taskRef: { chatId: 'task-card', title: '数据库迁移', projectPath: '/workspace/starhive' },
      category: 'decision_needed',
      summary: '等待审批确认',
    }
    renderStrip({ confirmations: [REVIEW_CONF, decisionConf], decisions: [DECISION] })
    expect(screen.queryByTestId('host-pending-dismiss-task-card')).toBeNull()
    expect(screen.queryByText('数据库迁移')).toBeNull()
    expect(screen.getAllByRole('button', { name: /已阅/ })).toHaveLength(1)

    cleanup()
    renderStrip({ confirmations: [decisionConf], decisions: [DECISION] })
    expect(screen.queryByTestId('host-pending-confirmations-strip')).toBeNull()
  })

  it('展开抽屉内按钮统一为「已阅 ✓」并调用 onDismiss', () => {
    const props = renderStrip({ decisions: [] })
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const drawer = screen.getByTestId('host-pending-confirmations-drawer')
    expect(drawer.textContent).not.toContain('已确认')
    const row = screen.getByTestId('host-pending-item-task-auth')
    const btn = Array.from(row.querySelectorAll('button')).find(b => b.textContent === '已阅 ✓')
    expect(btn).toBeDefined()
    fireEvent.click(btn!)
    expect(props.onDismiss).toHaveBeenCalledWith('task-auth')
  })

  it('disabled 时「已阅」按钮不可用', () => {
    const props = renderStrip({ disabled: true })
    const dismiss = screen.getByTestId('host-pending-dismiss-task-auth') as HTMLButtonElement
    expect(dismiss.disabled).toBe(true)
    fireEvent.click(dismiss)
    expect(props.onDismiss).not.toHaveBeenCalled()
  })

  it('纯本地 Git 未合并任务展开后展示「合并并归档」按钮，点击触发回调；非纯本地或已合并任务不展示', async () => {
    const onMergeLocalAndArchive = vi.fn(async () => undefined)
    const localTask: HostAgentTaskDigest = {
      chatId: 'task-auth',
      title: '修复鉴权超时',
      engine: 'claude',
      projectPath: '/workspace/starhive',
      turnState: 'idle',
      workspaceMode: 'worktree',
      vcsKind: 'git-local',
      autoMergeLocalStrategy: 'squash',
      updatedAt: '2026-12-03T08:05:00.000Z',
    }
    renderStrip({
      decisions: [],
      tasks: [localTask],
      onMergeLocalAndArchive,
    })
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const mergeBtn = screen.getByTestId('host-pending-merge-local-task-auth')
    expect(mergeBtn.textContent).toBe('合并并归档')
    fireEvent.click(mergeBtn)
    await waitFor(() => {
      expect(onMergeLocalAndArchive).toHaveBeenCalledWith('task-auth', 'squash', undefined)
    })

    cleanup()
    renderStrip({
      decisions: [],
      tasks: [{ ...localTask, mergedLocally: true }],
      onMergeLocalAndArchive,
    })
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(screen.queryByTestId('host-pending-merge-local-task-auth')).toBeNull()

    cleanup()
    renderStrip({
      decisions: [],
      tasks: [{ ...localTask, vcsKind: 'git-remote' }],
      onMergeLocalAndArchive,
    })
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(screen.queryByTestId('host-pending-merge-local-task-auth')).toBeNull()

    for (const patch of [
      { taskIntent: 'ops' as const },
      { taskIntent: 'explore' as const },
      { taskIntent: 'plan' as const },
      { deliveryMode: 'none' as const },
    ]) {
      cleanup()
      renderStrip({
        decisions: [],
        tasks: [{ ...localTask, ...patch }],
        onMergeLocalAndArchive,
      })
      fireEvent.click(screen.getByRole('button', { expanded: false }))
      expect(screen.queryByTestId('host-pending-merge-local-task-auth')).toBeNull()
    }
  })
})
