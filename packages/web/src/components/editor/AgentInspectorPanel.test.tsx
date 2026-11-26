import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  AgentInspectorPanel,
  hasExplicitStepNumber,
  type AgentRuntimeSnapshot,
} from './AgentInspectorPanel'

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

  it('计划步骤自带显式序数时关闭有序列表默认编号，避免出现两列序数', () => {
    const { container, rerender } = render(
      <AgentInspectorPanel
        snapshot={makeSnapshot({
          planState: {
            planDir: '/state/chats/chat-1/plan',
            docs: [
              {
                path: '/home/u/.gemini/brain/conv-1/implementation_plan.md',
                name: 'implementation_plan.md',
                title: 'Zero-Hub Workspace 架构与同步算法设计',
                source: 'native',
                updatedAt: '2026-11-26T06:00:00.000Z',
                steps: [
                  '1. 核心设计原则与系统边界',
                  '2. 密码学与身份信任模型',
                  '3. 状态分层与精确数据结构',
                ],
              },
            ],
          },
        })}
      />,
    )

    const numberedList = container.querySelector('ol.ai-plan-steps')
    expect(numberedList).toHaveClass('plain')

    rerender(
      <AgentInspectorPanel
        snapshot={makeSnapshot({
          planState: {
            planDir: '/state/chats/chat-1/plan',
            docs: [
              {
                path: '/home/u/.gemini/brain/conv-1/implementation_plan.md',
                name: 'implementation_plan.md',
                title: '无编号大纲',
                source: 'native',
                updatedAt: '2026-11-26T06:00:00.000Z',
                steps: ['背景与目标', '核心实现', '2026 路线图'],
              },
            ],
          },
        })}
      />,
    )

    const unnumberedList = container.querySelector('ol.ai-plan-steps')
    expect(unnumberedList).not.toHaveClass('plain')
  })

  it('hasExplicitStepNumber 正确识别常见中英文与多级章节编号且不误判普通数字标题', () => {
    expect(hasExplicitStepNumber('1. 核心设计原则与系统边界')).toBe(true)
    expect(hasExplicitStepNumber('1.1 协议与消息格式')).toBe(true)
    expect(hasExplicitStepNumber('2、密码学与身份信任模型')).toBe(true)
    expect(hasExplicitStepNumber('（1）初始化环境')).toBe(true)
    expect(hasExplicitStepNumber('一、背景与目标')).toBe(true)
    expect(hasExplicitStepNumber('第 1 步：定义接口')).toBe(true)
    expect(hasExplicitStepNumber('阶段一：基础改造')).toBe(true)
    expect(hasExplicitStepNumber('Step 1: 编写设计文档')).toBe(true)
    expect(hasExplicitStepNumber('Phase 2：接入前端')).toBe(true)
    expect(hasExplicitStepNumber('II. 系统架构')).toBe(true)

    expect(hasExplicitStepNumber('核心设计原则与系统边界')).toBe(false)
    expect(hasExplicitStepNumber('2026 路线图')).toBe(false)
    expect(hasExplicitStepNumber('100% 单元测试覆盖')).toBe(false)
    expect(hasExplicitStepNumber('Stage a rollout')).toBe(false)
    expect(hasExplicitStepNumber('i.e. 说明')).toBe(false)
  })
})
