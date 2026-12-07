import type { HostAgentPendingDecision, HostAgentTaskConfirmation } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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

  it('阻塞决策（选择卡/审批）chip 不提供「已阅」，避免误关未拍板的决策', () => {
    renderStrip()
    expect(screen.queryByTestId('host-pending-dismiss-task-card')).toBeNull()
    expect(screen.getAllByRole('button', { name: /已阅/ })).toHaveLength(1)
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
})
