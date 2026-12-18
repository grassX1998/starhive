import type { HostAgentTaskConfirmation, HostAgentTranscriptEntry } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_PLAN_PREFILL_PROMPT,
  HostAgentConfirmationActions,
} from './HostAgentConfirmationActions'
import { PendingConfirmationsStrip } from './PendingConfirmationsStrip'

const ASSISTANT_ENTRY: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }> = {
  seq: 10,
  kind: 'assistant',
  origin: 'event',
  at: '2026-12-17T09:00:00.000Z',
  text: '方案调研已完成，推荐按方案 A 落地。',
}

function makeConf(overrides: Partial<HostAgentTaskConfirmation> = {}): HostAgentTaskConfirmation {
  return {
    id: 'conf:task-1',
    taskRef: { chatId: 'task-1', title: '方案调研', projectPath: '/workspace/starhive' },
    category: 'plan_approval',
    state: 'pending',
    reportSeq: 10,
    summary: '推荐方案 A：单 PR 落地',
    createdAt: '2026-12-17T09:00:00.000Z',
    updatedAt: '2026-12-17T09:00:00.000Z',
    ...overrides,
  }
}

afterEach(() => cleanup())

describe('HostAgentConfirmationActions 汇报消息底部快捷确认', () => {
  it('显式 recommendedAction 渲染直发主按钮与编辑按钮，点击直发携带完整 replyTo，isRunning 时禁用，replied 后收起', () => {
    const onSend = vi.fn(async () => true)
    const onPrefill = vi.fn()
    const item = makeConf({
      recommendedAction: { label: '全部按推荐确认', prompt: '全部按推荐确认，按方案 A 推进。' },
    })

    const { rerender } = render(
      <HostAgentConfirmationActions
        entry={ASSISTANT_ENTRY}
        bundle={{ items: [item], onSend, onPrefill }}
        disabled={false}
      />,
    )

    const sendBtn = screen.getByTestId('host-confirm-send-task-1') as HTMLButtonElement
    const editBtn = screen.getByTestId('host-confirm-edit-task-1') as HTMLButtonElement
    expect(sendBtn.textContent).toBe('✓ 全部按推荐确认')
    expect(editBtn.textContent).toBe('编辑')

    fireEvent.click(editBtn)
    expect(onPrefill).toHaveBeenCalledWith('全部按推荐确认，按方案 A 推进。', {
      replyToSeq: 10,
      quotedExcerpt: '推荐方案 A：单 PR 落地',
      quotedRole: 'assistant',
      taskRef: item.taskRef,
      confirmationId: 'conf:task-1',
    })
    expect(onSend).not.toHaveBeenCalled()

    fireEvent.click(sendBtn)
    expect(onSend).toHaveBeenCalledWith('全部按推荐确认，按方案 A 推进。', {
      replyToSeq: 10,
      quotedExcerpt: '推荐方案 A：单 PR 落地',
      quotedRole: 'assistant',
      taskRef: item.taskRef,
      confirmationId: 'conf:task-1',
    })

    // isRunning / disabled 时禁用防重发
    rerender(
      <HostAgentConfirmationActions
        entry={ASSISTANT_ENTRY}
        bundle={{ items: [item], onSend, onPrefill }}
        disabled={true}
      />,
    )
    expect((screen.getByTestId('host-confirm-send-task-1') as HTMLButtonElement).disabled).toBe(true)

    // 发送后状态变为 replied，按钮立即收起
    rerender(
      <HostAgentConfirmationActions
        entry={ASSISTANT_ENTRY}
        bundle={{ items: [{ ...item, state: 'replied', repliedBySeq: 11 }], onSend, onPrefill }}
        disabled={false}
      />,
    )
    expect(screen.queryByTestId('host-confirm-actions-10')).toBeNull()
  })

  it('单条汇报绑定多条 pending 项时逐项标注任务名防串线', () => {
    const onSend = vi.fn(async () => true)
    const onPrefill = vi.fn()
    const itemA = makeConf({
      id: 'conf:task-a',
      taskRef: { chatId: 'task-a', title: '重构协议层', projectPath: '/workspace/starhive' },
      recommendedAction: { label: '确认协议层', prompt: '确认协议层方案' },
    })
    const itemB = makeConf({
      id: 'conf:task-b',
      taskRef: { chatId: 'task-b', title: '重构前端交互', projectPath: '/workspace/starhive' },
      recommendedAction: { label: '确认前端', prompt: '确认前端方案' },
    })

    render(
      <HostAgentConfirmationActions
        entry={ASSISTANT_ENTRY}
        bundle={{ items: [itemA, itemB], onSend, onPrefill }}
        disabled={false}
      />,
    )

    expect(screen.getByText('重构协议层')).toBeTruthy()
    expect(screen.getByText('重构前端交互')).toBeTruthy()
    fireEvent.click(screen.getByTestId('host-confirm-send-task-b'))
    expect(onSend).toHaveBeenCalledWith(
      '确认前端方案',
      expect.objectContaining({ confirmationId: 'conf:task-b', taskRef: itemB.taskRef }),
    )
  })

  it('普通无声明 plan_approval 仅展示预填兜底按钮（不直发）', () => {
    const onSend = vi.fn(async () => true)
    const onPrefill = vi.fn()
    const item = makeConf({ category: 'plan_approval' })

    render(
      <HostAgentConfirmationActions
        entry={ASSISTANT_ENTRY}
        bundle={{ items: [item], onSend, onPrefill }}
        disabled={false}
      />,
    )

    expect(screen.queryByTestId('host-confirm-send-task-1')).toBeNull()
    const prefillBtn = screen.getByTestId('host-confirm-prefill-task-1')
    expect(prefillBtn.textContent).toBe('预填：全部按推荐确认')
    fireEvent.click(prefillBtn)
    expect(onPrefill).toHaveBeenCalledWith(
      DEFAULT_PLAN_PREFILL_PROMPT,
      expect.objectContaining({ confirmationId: 'conf:task-1', replyToSeq: 10 }),
    )
    expect(onSend).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'tainted', patch: { tainted: true, recommendedAction: { label: '确认', prompt: 'ok' } } },
    { name: 'ci_or_error', patch: { category: 'ci_or_error' as const, recommendedAction: { label: '确认', prompt: 'ok' } } },
    { name: 'decision_needed', patch: { category: 'decision_needed' as const, recommendedAction: { label: '确认', prompt: 'ok' } } },
    { name: 'high-severity inspection plan_approval', patch: { category: 'plan_approval' as const, severity: 'high' as const } },
    { name: 'critical-severity inspection plan_approval with recommendedAction', patch: { category: 'plan_approval' as const, severity: 'critical' as const, recommendedAction: { label: '确认', prompt: 'ok' } } },
    { name: 'mismatched reportSeq', patch: { reportSeq: 99, recommendedAction: { label: '确认', prompt: 'ok' } } },
  ])('Fail-Closed：$name 场景不展示任何一键确认或预填按钮', ({ patch }) => {
    render(
      <HostAgentConfirmationActions
        entry={ASSISTANT_ENTRY}
        bundle={{ items: [makeConf(patch)], onSend: vi.fn(), onPrefill: vi.fn() }}
        disabled={false}
      />,
    )
    expect(screen.queryByTestId('host-confirm-actions-10')).toBeNull()
  })
})

describe('PendingConfirmationsStrip 展开抽屉次级预填按钮', () => {
  it('仅对非污点、非高危且带 recommendedAction 的 pending 项提供预填按钮（绝不盲发）', () => {
    const onPrefillReply = vi.fn()
    const onQuickReply = vi.fn()
    const okItem = makeConf({
      id: 'conf:ok',
      taskRef: { chatId: 'ok', title: '常规方案', projectPath: '/workspace/starhive' },
      recommendedAction: { label: '全部按推荐确认', prompt: '全部按推荐确认，推进落地。' },
    })
    const taintedItem = makeConf({
      id: 'conf:taint',
      taskRef: { chatId: 'taint', title: '外部污点任务', projectPath: '/workspace/starhive' },
      tainted: true,
      recommendedAction: { label: '确认', prompt: 'ok' },
    })
    const ciItem = makeConf({
      id: 'conf:ci',
      taskRef: { chatId: 'ci', title: 'CI 失败任务', projectPath: '/workspace/starhive' },
      category: 'ci_or_error',
      recommendedAction: { label: '确认', prompt: 'ok' },
    })

    render(
      <PendingConfirmationsStrip
        confirmations={[okItem, taintedItem, ciItem]}
        onLocateReport={vi.fn()}
        onQuickReply={onQuickReply}
        onPrefillReply={onPrefillReply}
        onDismiss={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const prefillBtn = screen.getByTestId('host-pending-prefill-ok')
    expect(prefillBtn.textContent).toBe('预填：全部按推荐确认')
    expect(screen.queryByTestId('host-pending-prefill-taint')).toBeNull()
    expect(screen.queryByTestId('host-pending-prefill-ci')).toBeNull()

    fireEvent.click(prefillBtn)
    expect(onPrefillReply).toHaveBeenCalledWith('全部按推荐确认，推进落地。', {
      replyToSeq: 10,
      quotedExcerpt: '推荐方案 A：单 PR 落地',
      quotedRole: 'assistant',
      taskRef: okItem.taskRef,
      confirmationId: 'conf:ok',
    })
    expect(onQuickReply).not.toHaveBeenCalled()
  })
})
