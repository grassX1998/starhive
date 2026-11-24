import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { AgentInspectorPanel, type AgentRuntimeSnapshot } from './AgentInspectorPanel'

function makeSnapshot(overrides: Partial<AgentRuntimeSnapshot> = {}): AgentRuntimeSnapshot {
  return {
    deviceId: 'dev-1',
    chatId: 'chat-1',
    engine: 'opencode',
    title: '测试会话',
    turnState: 'idle',
    mode: 'build',
    pendingApprovals: [],
    pendingQuestionsCount: 0,
    subagents: [],
    bgTasks: [],
    runningSubagents: 0,
    runningBgTasks: 0,
    ...overrides,
  }
}

describe('AgentInspectorPanel', () => {
  it('展示 planState 中的原生与会话计划文档和 checklist 进度，并支持一键打开', () => {
    const onOpenFile = vi.fn()
    render(
      <AgentInspectorPanel
        onOpenFile={onOpenFile}
        snapshot={makeSnapshot({
          planState: {
            planDir: '/state/chats/chat-1/plan',
            nativeDir: '/home/u/.gemini/antigravity-cli/brain/conv-1',
            docs: [
              {
                path: '/home/u/.gemini/antigravity-cli/brain/conv-1/implementation_plan.md',
                name: 'implementation_plan.md',
                title: '架构改造方案',
                source: 'native',
                updatedAt: '2026-11-24T10:00:00.000Z',
                steps: ['阶段一：协议', '阶段二：Broker'],
              },
              {
                path: '/state/chats/chat-1/plan/plan.md',
                name: 'plan.md',
                title: '补充说明',
                source: 'shared',
                updatedAt: '2026-11-24T09:00:00.000Z',
              },
            ],
            tasks: [
              { text: '定义协议', status: 'completed' },
              { text: '接入前端面板', status: 'in_progress' },
            ],
            tasksFilePath: '/home/u/.gemini/antigravity-cli/brain/conv-1/task.md',
            tasksUpdatedAt: '2026-11-24T10:01:00.000Z',
          },
        })}
      />,
    )

    expect(screen.getByText('1 / 2')).toBeInTheDocument()
    expect(screen.getByText('执行清单 · task.md')).toBeInTheDocument()
    expect(screen.getByText('定义协议')).toBeInTheDocument()
    expect(screen.getByText('接入前端面板')).toBeInTheDocument()
    expect(screen.getByText('架构改造方案')).toBeInTheDocument()
    expect(screen.getByText('原生')).toBeInTheDocument()
    expect(screen.getByText('补充说明')).toBeInTheDocument()
    expect(screen.getByText('会话')).toBeInTheDocument()

    const openButtons = screen.getAllByRole('button', { name: '打开' })
    expect(openButtons).toHaveLength(3)
    fireEvent.click(openButtons[0]!)
    expect(onOpenFile).toHaveBeenCalledWith('/home/u/.gemini/antigravity-cli/brain/conv-1/task.md')
    fireEvent.click(openButtons[1]!)
    expect(onOpenFile).toHaveBeenCalledWith(
      '/home/u/.gemini/antigravity-cli/brain/conv-1/implementation_plan.md',
    )
    expect(screen.getByText('当前第 2/2 步 · 接入前端面板')).toBeInTheDocument()
  })

  it('无 task.md 时基于 latestPlan.stepItems 展示自动追踪进度、当前步骤高亮与镜像计划打开按钮', () => {
    const onOpenFile = vi.fn()
    const onFocusTool = vi.fn()
    render(
      <AgentInspectorPanel
        onOpenFile={onOpenFile}
        onFocusTool={onFocusTool}
        snapshot={makeSnapshot({
          engine: 'agy',
          turnState: 'running',
          planState: {
            planDir: '/state/chats/chat-1/plan',
            docs: [
              {
                path: '/state/chats/chat-1/plan/plan.md',
                name: 'plan.md',
                title: 'Phase 1 + Phase 2 实施计划',
                source: 'shared',
                updatedAt: '2026-11-24T13:21:00.000Z',
                steps: ['Step 1：主题引擎', 'Step 2：接入外观', 'Step 3：单测'],
              },
            ],
          },
          latestPlan: {
            toolId: 'call_plan_1',
            title: 'Phase 1 + Phase 2 实施计划',
            steps: ['Step 1：主题引擎', 'Step 2：接入外观', 'Step 3：单测'],
            stepItems: [
              { text: 'Step 1：主题引擎', status: 'completed' },
              { text: 'Step 2：接入外观', status: 'in_progress' },
              { text: 'Step 3：单测', status: 'pending' },
            ],
            status: 'succeeded',
          },
        })}
      />,
    )

    expect(screen.getByText('1 / 3')).toBeInTheDocument()
    expect(screen.getByText('计划进度 · 自动追踪')).toBeInTheDocument()
    expect(screen.getByText('当前第 2/3 步 · Step 2：接入外观')).toBeInTheDocument()

    const openButtons = screen.getAllByRole('button', { name: '打开' })
    expect(openButtons).toHaveLength(2)
    fireEvent.click(openButtons[0]!)
    expect(onOpenFile).toHaveBeenCalledWith('/state/chats/chat-1/plan/plan.md')

    fireEvent.click(screen.getByRole('button', { name: '定位' }))
    expect(onFocusTool).toHaveBeenCalledWith('call_plan_1')
  })
})
