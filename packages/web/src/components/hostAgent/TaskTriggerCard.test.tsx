import type { TaskTriggerRecord, TaskTriggerStatus } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { TaskTriggerCard, type TaskTriggerCardSnapshot } from './TaskTriggerCard'
import { TaskTriggerList } from './TaskTriggerList'

const NOW_MS = Date.parse('2026-12-14T10:00:00.000Z')

function makeTrigger(overrides: Partial<TaskTriggerRecord> = {}): TaskTriggerRecord {
  return {
    id: 'trg-event-1',
    name: 'PR 1 合入后派发 PR 2',
    status: 'pending',
    when: {
      kind: 'task_event',
      target: { chatId: 'chat-pr1' },
      on: ['pr_merged'],
    },
    then: {
      kind: 'send_to_task',
      target: { chatId: 'chat-pr2' },
      text: 'PR 1 已合并，开始执行 PR 2。',
      delivery: 'queue',
      includeSourceContext: true,
    },
    createdAt: '2026-12-14T09:00:00.000Z',
    updatedAt: '2026-12-14T09:30:00.000Z',
    expiresAt: '2026-12-14T12:00:00.000Z',
    onExpire: 'wake_bot',
    chainId: 'chain-1',
    chainDepth: 0,
    createdOrigin: 'user',
    ...overrides,
  }
}

describe('TaskTriggerCard 与 TaskTriggerList', () => {
  it('渲染 task_event / task_barrier / timer 三种触发器类型并支持展开详情与跳转', () => {
    const onOpenTask = vi.fn()
    const taskTitles = {
      'chat-pr1': '协议层 PR 1',
      'chat-pr2': '组件层 PR 2',
      'chat-a': '前端构建',
      'chat-b': '后端单测',
    }

    const eventTrigger = makeTrigger()
    const barrierTrigger = makeTrigger({
      id: 'trg-barrier-1',
      name: '双端验收汇聚后发版',
      when: {
        kind: 'task_barrier',
        targets: [{ chatId: 'chat-a' }, { chatId: 'chat-b' }],
        on: ['completed', 'ci_passed'],
        mode: 'all',
        satisfied: {
          'chat-a': { event: 'completed', at: '2026-12-14T09:50:00.000Z' },
        },
      },
      then: {
        kind: 'wake_bot',
        instruction: '两个前置任务均已完成，开始灰度发布。',
        includeSourceContext: true,
        severity: 'high',
      },
    })
    const timerTrigger = makeTrigger({
      id: 'trg-timer-1',
      name: '15 分钟后巡检状态',
      when: {
        kind: 'timer',
        fireAt: '2026-12-14T10:15:00.000Z',
        misfirePolicy: 'fire_if_within_grace',
        graceSeconds: 1800,
      },
      then: {
        kind: 'create_task',
        projectPath: '/workspace/starhive',
        title: '发布后巡检',
        prompt: '检查线上指标与日志',
        includeSourceContext: false,
      },
    })

    const { rerender } = render(
      <TaskTriggerCard
        trigger={eventTrigger}
        taskTitles={taskTitles}
        nowMs={NOW_MS}
        onOpenTask={onOpenTask}
      />,
    )
    expect(screen.getByTestId('trigger-when-capsule')).toHaveTextContent('协议层 PR 1')
    expect(screen.getByTestId('trigger-when-capsule')).toHaveTextContent('PR 合入')
    expect(screen.getByTestId('trigger-then-capsule')).toHaveTextContent('发消息')
    expect(screen.getByTestId('trigger-then-capsule')).toHaveTextContent('组件层 PR 2')
    fireEvent.click(screen.getByTestId('trigger-task-link-chat-pr1'))
    expect(onOpenTask).toHaveBeenCalledWith('chat-pr1', undefined)

    rerender(
      <TaskTriggerCard
        trigger={barrierTrigger}
        taskTitles={taskTitles}
        nowMs={NOW_MS}
        onOpenTask={onOpenTask}
      />,
    )
    expect(screen.getByTestId('trigger-barrier-progress')).toHaveTextContent('1/2')
    fireEvent.click(screen.getByTestId('trigger-expand-btn'))
    expect(screen.getByTestId('trigger-barrier-targets')).toHaveTextContent('前端构建')
    expect(screen.getByTestId('trigger-barrier-targets')).toHaveTextContent('等待中')

    rerender(
      <TaskTriggerCard trigger={timerTrigger} taskTitles={taskTitles} nowMs={NOW_MS} />,
    )
    expect(screen.getByTestId('trigger-timer-countdown')).toHaveTextContent('15分钟后')
    expect(screen.getByTestId('trigger-then-capsule')).toHaveTextContent('发布后巡检')
  })

  it.each<[TaskTriggerStatus, string, boolean]>([
    ['pending', '待触发', true],
    ['delayed', '延迟等待', true],
    ['firing', '触发中', false],
    ['fired', '已触发', false],
    ['failed', '触发失败', false],
    ['cancelled', '已取消', false],
    ['expired', '已过期', false],
  ])('状态 %s 展示徽章「%s」且可取消=%s', (status, label, cancellable) => {
    render(
      <TaskTriggerCard
        trigger={makeTrigger({
          status,
          ...(status === 'failed' ? { lastError: '目标任务已归档' } : {}),
        })}
        nowMs={NOW_MS}
        onCancel={vi.fn()}
      />,
    )
    expect(screen.getByTestId('trigger-status-badge')).toHaveTextContent(label)
    if (cancellable) {
      expect(screen.getByTestId('trigger-cancel-btn')).toBeInTheDocument()
    } else {
      expect(screen.queryByTestId('trigger-cancel-btn')).not.toBeInTheDocument()
    }
  })

  it('取消操作具备防误触二次确认，状态切为 fired 后自动隐藏取消按钮', async () => {
    const onCancel = vi.fn().mockResolvedValue(true)
    const { rerender } = render(
      <TaskTriggerCard trigger={makeTrigger({ status: 'pending' })} nowMs={NOW_MS} onCancel={onCancel} />,
    )

    fireEvent.click(screen.getByTestId('trigger-cancel-btn'))
    expect(screen.getByTestId('trigger-cancel-confirm-btn')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('trigger-cancel-dismiss-btn'))
    expect(onCancel).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('trigger-cancel-btn'))
    fireEvent.click(screen.getByTestId('trigger-cancel-confirm-btn'))
    await waitFor(() => expect(onCancel).toHaveBeenCalledWith('trg-event-1'))

    rerender(
      <TaskTriggerCard trigger={makeTrigger({ status: 'fired' })} nowMs={NOW_MS} onCancel={onCancel} />,
    )
    expect(screen.queryByTestId('trigger-cancel-btn')).not.toBeInTheDocument()
  })

  it('支持 inline 形态、失败原因展示与历史快照回落', () => {
    const snapshot: TaskTriggerCardSnapshot = {
      id: 'trg-snap-1',
      name: '历史联动快照',
      status: 'pending',
      summary: '等待任务完成后唤醒助手',
    }
    const { rerender } = render(
      <TaskTriggerCard snapshot={snapshot} variant="inline" onCancel={vi.fn()} />,
    )
    const card = screen.getByTestId('task-trigger-card-trg-snap-1')
    expect(card).toHaveAttribute('data-variant', 'inline')
    expect(card).toHaveAttribute('data-snapshot', 'true')
    expect(screen.getByTestId('trigger-snapshot-badge')).toHaveTextContent('快照')
    expect(screen.queryByTestId('trigger-cancel-btn')).not.toBeInTheDocument()

    rerender(
      <TaskTriggerCard
        trigger={makeTrigger({ id: 'trg-fail', status: 'failed', lastError: '目标设备离线' })}
        variant="inline"
      />,
    )
    fireEvent.click(screen.getByTestId('trigger-expand-btn'))
    expect(screen.getByTestId('trigger-error-box')).toHaveTextContent('目标设备离线')
  })

  it('TaskTriggerList 支持状态筛选与空态展示', () => {
    const triggers = [
      makeTrigger({ id: 't-active', status: 'pending', updatedAt: '2026-12-14T09:10:00.000Z' }),
      makeTrigger({ id: 't-fired', status: 'fired', updatedAt: '2026-12-14T09:20:00.000Z' }),
      makeTrigger({ id: 't-failed', status: 'failed', updatedAt: '2026-12-14T09:30:00.000Z' }),
    ]
    const { rerender } = render(<TaskTriggerList triggers={triggers} nowMs={NOW_MS} />)
    expect(screen.getByTestId('trigger-filter-all')).toHaveTextContent('3')
    expect(screen.getByTestId('trigger-filter-active')).toHaveTextContent('1')

    fireEvent.click(screen.getByTestId('trigger-filter-active'))
    expect(screen.getByTestId('task-trigger-card-t-active')).toBeInTheDocument()
    expect(screen.queryByTestId('task-trigger-card-t-fired')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('trigger-filter-ended'))
    expect(screen.getByTestId('task-trigger-card-t-failed')).toBeInTheDocument()

    rerender(<TaskTriggerList triggers={[]} nowMs={NOW_MS} />)
    expect(screen.getByTestId('task-trigger-empty')).toHaveTextContent('暂无联动触发器')
  })
})
