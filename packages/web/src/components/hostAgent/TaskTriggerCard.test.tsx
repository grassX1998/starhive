import type { TaskTriggerRecord, TaskTriggerStatus } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { HostAgentDelegationCards } from './HostAgentToolCalls'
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

  it('渲染 promote_task 触发器卡片（待触发/已触发/失败三态、目标任务链接、摘要与 baseRef）及内联工具卡', () => {
    const onOpenTask = vi.fn()
    const taskTitles = {
      'chat-up': '上游协议 PR',
      'chat-plan': '下游自动晋升任务',
    }
    const pendingPromote = makeTrigger({
      id: 'trg-promote-pending',
      name: '上游合入后自动晋升',
      status: 'pending',
      when: { kind: 'task_event', target: { chatId: 'chat-up' }, on: ['pr_merged'] },
      then: {
        kind: 'promote_task',
        target: { chatId: 'chat-plan' },
        baseRef: 'origin/master',
        fetchRemote: true,
        handoffNotes: '上游已合入，按方案 1A/2A/3A 落地',
        message: '请拉取最新 master 并开始实现',
        includeSourceContext: true,
      },
    })

    const { rerender } = render(
      <TaskTriggerCard
        trigger={pendingPromote}
        taskTitles={taskTitles}
        nowMs={NOW_MS}
        onOpenTask={onOpenTask}
      />,
    )
    expect(screen.getByTestId('trigger-then-capsule')).toHaveTextContent('晋升工作区')
    expect(screen.getByTestId('trigger-then-capsule')).toHaveTextContent('下游自动晋升任务')
    expect(screen.getByTestId('trigger-action-snippet')).toHaveTextContent('请拉取最新 master 并开始实现')
    fireEvent.click(screen.getByTestId('trigger-task-link-chat-plan'))
    expect(onOpenTask).toHaveBeenCalledWith('chat-plan', undefined)
    fireEvent.click(screen.getByTestId('trigger-expand-btn'))
    expect(screen.getByTestId('trigger-details')).toHaveTextContent('baseRef=origin/master')
    expect(screen.getByTestId('trigger-details')).toHaveTextContent('上游已合入，按方案 1A/2A/3A 落地')

    // 已触发态
    rerender(
      <TaskTriggerCard
        trigger={{ ...pendingPromote, status: 'fired', firedAt: '2026-12-14T10:05:00.000Z' }}
        recentRun={{
          runId: 'run-p1',
          triggerId: 'trg-promote-pending',
          triggerName: pendingPromote.name,
          outcome: 'fired',
          at: '2026-12-14T10:05:00.000Z',
          actionKind: 'promote_task',
          summary: '已自动晋升任务 chat-plan 至隔离工作区（分支 task/plan）并已下发开工指令',
          affectedChatId: 'chat-plan',
          chainId: 'chain-1',
          chainDepth: 0,
        }}
        taskTitles={taskTitles}
        nowMs={NOW_MS}
      />,
    )
    expect(screen.getByTestId('trigger-status-badge')).toHaveTextContent('已触发')
    expect(screen.getByTestId('trigger-run-summary')).toHaveTextContent('已自动晋升任务 chat-plan')

    // 失败态
    rerender(
      <TaskTriggerCard
        trigger={{
          ...pendingPromote,
          status: 'failed',
          lastError: '工作区晋升被阻断（dirty_workspace）：存在 2 个未提交改动',
        }}
        taskTitles={taskTitles}
        nowMs={NOW_MS}
      />,
    )
    expect(screen.getByTestId('trigger-status-badge')).toHaveTextContent('失败')
    expect(screen.getByTestId('trigger-error-box')).toHaveTextContent('dirty_workspace')

    // 内联工具卡解析 promote_task
    rerender(
      <HostAgentDelegationCards
        tools={[
          {
            callId: 'call_promote_trg',
            name: 'upsert_task_trigger',
            status: 'succeeded',
            inputJson: JSON.stringify({
              name: pendingPromote.name,
              when: pendingPromote.when,
              then: pendingPromote.then,
            }),
            outputText: JSON.stringify({ ok: true, trigger: pendingPromote }),
          },
        ]}
        triggerContext={{
          triggers: [pendingPromote],
          taskTitles,
          onOpenTask,
        }}
      />,
    )
    const inlineCard = screen.getByTestId('task-trigger-card-trg-promote-pending')
    expect(inlineCard).toHaveAttribute('data-variant', 'inline')
    expect(inlineCard).toHaveTextContent('晋升工作区')
    expect(inlineCard).toHaveTextContent('下游自动晋升任务')
  })

  it.each<[TaskTriggerStatus, string, boolean]>([
    ['pending', '等待', true],
    ['delayed', '延迟', true],
    ['firing', '执行中', false],
    ['fired', '已触发', false],
    ['failed', '失败', false],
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

  it('展示动作首行摘要、多事件折叠、taskMeta 已归档不可点击态与 recentRun 执行摘要', () => {
    const onOpenTask = vi.fn()
    render(
      <TaskTriggerCard
        trigger={makeTrigger({
          id: 'trg-rich-1',
          status: 'fired',
          when: {
            kind: 'task_event',
            target: { chatId: 'chat-archived' },
            on: ['pr_merged', 'completed', 'ci_passed'],
          },
          then: {
            kind: 'wake_bot',
            severity: 'high',
            instruction: '汇总三端变更日志并草拟发布说明',
            includeSourceContext: true,
          },
        })}
        taskMeta={{
          'chat-archived': { title: '补齐 TaskTrigger RPC', projectName: 'starhive', archived: true },
        }}
        recentRun={{
          runId: 'run-1',
          triggerId: 'trg-rich-1',
          triggerName: '合入后自动提醒',
          outcome: 'fired',
          at: '2026-12-14T09:50:00.000Z',
          actionKind: 'wake_bot',
          summary: '已唤醒助手草拟发布说明',
          chainId: 'chain-1',
          chainDepth: 0,
        }}
        nowMs={NOW_MS}
        onOpenTask={onOpenTask}
      />,
    )

    expect(screen.getByTestId('trigger-task-archived-chat-archived')).toHaveTextContent('补齐 TaskTrigger RPC')
    expect(screen.getByTestId('trigger-task-archived-chat-archived')).toHaveTextContent('已归档')
    expect(screen.queryByTestId('trigger-task-link-chat-archived')).not.toBeInTheDocument()
    expect(screen.getByTestId('trigger-when-capsule')).toHaveTextContent('+1')
    expect(screen.getByTestId('trigger-action-snippet')).toHaveTextContent('汇总三端变更日志并草拟发布说明')

    fireEvent.click(screen.getByTestId('trigger-expand-btn'))
    expect(screen.getByTestId('trigger-run-summary')).toHaveTextContent('已唤醒助手草拟发布说明')
  })

  it('TaskTriggerList 默认聚焦生效中、收纳系统内部触发器并支持批量取消', async () => {
    const onCancelBatch = vi.fn().mockResolvedValue(true)
    const triggers = [
      makeTrigger({ id: 't-active-1', status: 'pending', updatedAt: '2026-12-14T09:10:00.000Z' }),
      makeTrigger({ id: 't-active-2', status: 'pending', updatedAt: '2026-12-14T09:15:00.000Z' }),
      makeTrigger({ id: 't-fired', status: 'fired', updatedAt: '2026-12-14T09:20:00.000Z' }),
      makeTrigger({ id: 't-failed', status: 'failed', updatedAt: '2026-12-14T09:30:00.000Z' }),
      makeTrigger({
        id: 't-sys-1',
        name: 'Subtask终态:内部回报',
        status: 'pending',
        category: 'subtask_terminal',
        updatedAt: '2026-12-14T09:40:00.000Z',
      }),
    ]
    const { rerender } = render(
      <TaskTriggerList triggers={triggers} nowMs={NOW_MS} onCancelBatch={onCancelBatch} />,
    )

    // 默认隐藏系统内部触发器且聚焦「生效中」
    expect(screen.getByTestId('trigger-filter-all')).toHaveTextContent('4')
    expect(screen.getByTestId('trigger-filter-active')).toHaveTextContent('2')
    expect(screen.getByTestId('task-trigger-card-t-active-1')).toBeInTheDocument()
    expect(screen.queryByTestId('task-trigger-card-t-fired')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-trigger-card-t-sys-1')).not.toBeInTheDocument()

    // 勾选「显示系统内部」后立刻展示系统触发器
    const sysToggle = screen.getByTestId('trigger-system-toggle').querySelector('input')!
    fireEvent.click(sysToggle)
    expect(screen.getByTestId('task-trigger-card-t-sys-1')).toBeInTheDocument()
    expect(screen.getByTestId('trigger-system-badge')).toHaveTextContent('系统内部')

    // 再次取消勾选并测试批量取消二次确认
    fireEvent.click(sysToggle)
    fireEvent.click(screen.getByTestId('trigger-batch-cancel-btn'))
    fireEvent.click(screen.getByTestId('trigger-batch-cancel-confirm-btn'))
    await waitFor(() => expect(onCancelBatch).toHaveBeenCalledWith(['t-active-1', 't-active-2']))

    fireEvent.click(screen.getByTestId('trigger-filter-ended'))
    expect(screen.getByTestId('task-trigger-card-t-failed')).toBeInTheDocument()

    rerender(<TaskTriggerList triggers={[]} nowMs={NOW_MS} />)
    expect(screen.getByTestId('task-trigger-empty')).toHaveTextContent('暂无联动触发器')
  })

  it('远端任务触发器卡片展示远端任务标题与节点名', () => {
    const onOpenTask = vi.fn()
    render(
      <TaskTriggerCard
        trigger={makeTrigger({
          id: 'trg-remote-1',
          when: {
            kind: 'task_event',
            target: { deviceId: 'dev-ivo-win', chatId: 'rem-9gd60' },
            on: ['completed'],
          },
        })}
        taskMeta={{
          'rem-9gd60': {
            title: 'Windows 服务巡检',
            projectName: 'device-workspace',
            deviceId: 'dev-ivo-win',
            deviceHostname: 'ivo-win',
          },
        }}
        nowMs={NOW_MS}
        onOpenTask={onOpenTask}
      />,
    )
    const link = screen.getByTestId('trigger-task-link-rem-9gd60')
    expect(link).toHaveTextContent('[ivo-win] Windows 服务巡检')
    fireEvent.click(link)
    expect(onOpenTask).toHaveBeenCalledWith('rem-9gd60', 'dev-ivo-win')
  })

  it('无生效中触发器时仍默认聚焦「生效中」并展示极简空态与近 3 天已触发跳转入口', () => {
    const fired1 = makeTrigger({ id: 't-hist-1', name: '已触发记录 1', status: 'fired' })
    const fired2 = makeTrigger({ id: 't-hist-2', name: '已触发记录 2', status: 'fired' })
    render(<TaskTriggerList triggers={[fired1, fired2]} nowMs={NOW_MS} />)

    expect(screen.getByTestId('trigger-filter-active')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('task-trigger-empty')).toHaveTextContent('暂无生效中触发器')
    const jumpBtn = screen.getByTestId('trigger-empty-jump-fired')
    expect(jumpBtn).toHaveTextContent('近 3 天已触发 (2) →')
    expect(screen.queryByTestId('task-trigger-card-t-hist-1')).not.toBeInTheDocument()

    fireEvent.click(jumpBtn)
    expect(screen.getByTestId('trigger-filter-fired')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('task-trigger-card-t-hist-1')).toBeInTheDocument()
    expect(screen.getByTestId('trigger-retention-note')).toHaveTextContent('仅保留近 3 天内记录')
  })
})
