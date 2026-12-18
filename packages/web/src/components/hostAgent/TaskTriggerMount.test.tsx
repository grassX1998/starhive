// @vitest-environment jsdom
import type { BotDefinition, TaskTriggerRecord } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BotWorkspaceRightPane } from '../bot/BotWorkspaceRightPane'
import { HostAgentDelegationCards, isStandaloneHostToolName } from './HostAgentToolCalls'

afterEach(() => {
  cleanup()
})

function makeTrigger(overrides: Partial<TaskTriggerRecord> = {}): TaskTriggerRecord {
  return {
    id: 'trg_live_1',
    name: 'PR 合入后唤醒',
    status: 'pending',
    when: { kind: 'task_event', target: { chatId: 'chat-active' }, on: ['pr_merged'] },
    then: { kind: 'wake_bot', instruction: '触发下一阶段发布', severity: 'medium', includeSourceContext: true },
    createdAt: '2026-04-19T10:00:00.000Z',
    updatedAt: '2026-04-19T10:00:00.000Z',
    onExpire: 'wake_bot',
    category: 'host',
    chainId: 'chn_1',
    chainDepth: 0,
    createdOrigin: 'user',
    ...overrides,
  }
}

function makeBot(): BotDefinition {
  return {
    id: 'bot_1',
    kind: 'scenario',
    name: '发布助手',
    description: '负责触发器联动与发布追踪',
    personaPrompt: '',
    hostDeviceId: 'dev-1',
    scope: { mode: 'cluster' },
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  }
}

describe('TaskTrigger 工作区与对话流挂载', () => {
  it('HostAgentToolCalls 将 upsert_task_trigger 独立渲染为内联卡片，支持实时绑定与快照回落', () => {
    expect(isStandaloneHostToolName('upsert_task_trigger')).toBe(true)
    const live = makeTrigger({ id: 'trg_live_1', status: 'fired', firedAt: '2026-04-19T10:05:00.000Z' })
    const onOpenTask = vi.fn()

    render(
      <HostAgentDelegationCards
        tools={[
          {
            callId: 'c1',
            name: 'upsert_task_trigger',
            status: 'succeeded',
            inputJson: JSON.stringify({
              name: 'PR 合入后唤醒',
              when: { kind: 'task_event', target: { chatId: 'chat-active' }, on: ['pr_merged'] },
              then: { kind: 'wake_bot', instruction: '触发下一阶段发布' },
            }),
            outputText: JSON.stringify({ ok: true, trigger: makeTrigger({ id: 'trg_live_1', status: 'pending' }) }),
          },
          {
            callId: 'c2',
            name: 'upsert_task_trigger',
            status: 'succeeded',
            inputJson: JSON.stringify({
              name: '10 分钟后复查',
              when: { kind: 'timer', delayMinutes: 10 },
              then: { kind: 'wake_bot', instruction: '检查部署' },
            }),
            outputText: JSON.stringify({ ok: true, trigger: { id: 'trg_hist_2', name: '10 分钟后复查', status: 'expired' } }),
          },
        ]}
        triggerContext={{
          triggers: [live],
          taskTitles: { 'chat-active': '实现触发器 UI' },
          onOpenTask,
        }}
      />,
    )

    const liveCard = screen.getByTestId('task-trigger-card-trg_live_1')
    expect(liveCard.getAttribute('data-variant')).toBe('inline')
    expect(liveCard.getAttribute('data-status')).toBe('fired')
    expect(liveCard.getAttribute('data-snapshot')).toBe('false')

    fireEvent.click(screen.getByTestId('trigger-task-link-chat-active'))
    expect(onOpenTask).toHaveBeenCalledWith('chat-active', undefined)

    const fallbackCard = screen.getByTestId('task-trigger-card-trg_hist_2')
    expect(fallbackCard.getAttribute('data-snapshot')).toBe('true')
    expect(fallbackCard.textContent).toContain('快照')
    expect(fallbackCard.textContent).toContain('10 分钟后复查')
  })

  it('BotWorkspaceRightPane 在默认概览页右辅列并列渲染 Unified Flow 与完整触发器列表卡片', () => {
    const activeTrg = makeTrigger({ id: 'trg_bot_1', status: 'pending' })
    const firedTrg = makeTrigger({ id: 'trg_bot_2', name: '已触发规则', status: 'fired' })

    const baseProps = {
      bot: makeBot(),
      allBots: [makeBot()],
      tags: { version: 1 as const, deviceTags: {}, projectTags: {} },
      devices: [],
      projects: [],
      hostOffline: false,
      subtasks: { tasks: [], decisions: [], confirmations: [] },
      crons: [],
      recentRuns: [],
      onCompressNow: vi.fn().mockResolvedValue(undefined),
      onFocusDecision: vi.fn(),
      onEnterTask: vi.fn(),
      onUpsertCron: vi.fn().mockResolvedValue(true),
      onToggleCron: vi.fn().mockResolvedValue(true),
      onDeleteCron: vi.fn().mockResolvedValue(true),
      onRunCronNow: vi.fn().mockResolvedValue(true),
      busyAction: false,
    }

    render(
      <BotWorkspaceRightPane {...baseProps} triggers={[activeTrg, firedTrg]} />,
    )
    expect(screen.getByTestId('bot-flow-panel')).toBeTruthy()
    expect(screen.getByTestId('bot-triggers-card').textContent).toContain('联动触发器')
    expect(screen.getByTestId('trigger-active-badge').textContent).toBe('1 生效中')
    expect(screen.getByTestId('task-trigger-card-trg_bot_1')).toBeTruthy()
  })
})
