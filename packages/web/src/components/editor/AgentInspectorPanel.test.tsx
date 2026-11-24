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
  })
})
