import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import type { ChatItem, ChatToolItem } from '../../state/chatStore'
import {
  BackgroundTasksBar,
  activeBackgroundTasks,
  isExplicitBackgroundTool,
  isSubagentTool,
} from './BackgroundTasksBar'
import { MessageList } from './MessageList'

function tool(overrides: Partial<ChatToolItem> = {}): ChatToolItem {
  return {
    kind: 'tool',
    id: 'tool-1',
    toolId: 'toolu_1',
    name: 'Bash',
    toolKind: 'shell',
    status: 'running',
    summary: '运行命令 pnpm test',
    ...overrides,
  }
}

describe('BackgroundTasksBar 与运行中后台任务提取', () => {
  it('区分后台任务、子代理与普通前台工具', () => {
    const fgRead = tool({ id: 'r1', toolId: 'r1', name: 'Read', toolKind: 'read', summary: '读取 a.ts' })
    const fgBash = tool({ id: 'b1', toolId: 'b1', name: 'Bash', toolKind: 'shell', input: '{"command":"ls"}' })
    const bgBash = tool({
      id: 'b2',
      toolId: 'b2',
      name: 'Bash',
      toolKind: 'shell',
      input: '{"command":"pnpm test","run_in_background":true}',
    })
    const subagent = tool({
      id: 'a1',
      toolId: 'a1',
      name: 'Agent',
      toolKind: 'task',
      childRef: 'sess:agent1',
      summary: '委派子任务 排查构建',
    })
    const nested = tool({
      id: 'n1',
      toolId: 'n1',
      parentId: 'a1',
      name: 'Bash',
      toolKind: 'shell',
      summary: '子代理内命令',
    })
    const doneBg = tool({
      id: 'd1',
      toolId: 'd1',
      status: 'succeeded',
      input: '{"command":"pnpm build","run_in_background":true}',
    })

    const items: ChatItem[] = [fgRead, fgBash, bgBash, subagent, nested, doneBg]

    expect(isExplicitBackgroundTool(bgBash)).toBe(true)
    expect(isExplicitBackgroundTool(fgBash)).toBe(false)

    // manage_task / manage_subagents / define_subagent 等管理工具不应误判为子 Agent。
    const manageTask = tool({
      id: 'mt1',
      toolId: 'mt1',
      name: 'manage_task',
      toolKind: undefined,
      summary: 'Run manage_task',
    })
    const manageSub = tool({
      id: 'ms1',
      toolId: 'ms1',
      name: 'manage_subagents',
      toolKind: undefined,
      summary: 'Run manage_subagents',
    })
    const autoBgCmd = tool({
      id: 'abg1',
      toolId: 'abg1',
      name: 'run_command',
      toolKind: 'shell',
      status: 'succeeded',
      summary: 'pnpm test',
      output: 'Tool is running as a background task with task id: task-123',
    })
    expect(isSubagentTool(manageTask, true)).toBe(false)
    expect(isSubagentTool(manageSub, true)).toBe(false)
    expect(isSubagentTool(subagent, true)).toBe(true)
    expect(isExplicitBackgroundTool(autoBgCmd)).toBe(true)

    // 轮次运行中：只展示子代理与显式后台任务，不因瞬时前台 Read/Bash 闪烁。
    expect(activeBackgroundTasks(items, 'running', true).map(item => item.id)).toEqual(['b2', 'a1'])

    // 轮次空闲时仍处于 running 的工具（例如 Agy 异步 run_command）全部展示为后台任务。
    expect(activeBackgroundTasks([fgBash, subagent, doneBg], 'idle', true).map(item => item.id)).toEqual([
      'b1',
      'a1',
    ])
  })

  it('同时展示子代理（进入子会话）与后台命令（定位卡片），并支持折叠', () => {
    const onOpenChild = vi.fn()
    const onFocus = vi.fn()
    const tasks = [
      tool({
        id: 't-agent',
        toolId: 'toolu_agent',
        name: 'Agent',
        toolKind: 'task',
        childRef: 's1:a1',
        summary: '委派子任务 代码审查',
      }),
      tool({
        id: 't-bash',
        toolId: 'toolu_bash',
        name: 'Bash',
        toolKind: 'shell',
        summary: '运行命令 pnpm test',
        input: '{"command":"pnpm test","run_in_background":true}',
      }),
    ]

    render(
      <BackgroundTasksBar
        tasks={tasks}
        v3
        onOpenChildSession={onOpenChild}
        onFocusTool={onFocus}
      />,
    )

    expect(screen.getByText(CHAT_UI.bgTasksHeader(1, 1))).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.bgTaskAgent)).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.bgTaskShell)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.bgTaskView }))
    expect(onOpenChild).toHaveBeenCalledWith('s1:a1', '委派子任务 代码审查')

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.bgTaskLocate }))
    expect(onFocus).toHaveBeenCalledWith('toolu_bash')

    // 点击标题栏可折叠列表。
    fireEvent.click(screen.getByRole('button', { name: new RegExp(CHAT_UI.bgTasksHeader(1, 1)) }))
    expect(screen.queryByRole('button', { name: CHAT_UI.bgTaskLocate })).toBeNull()
  })

  it('运行中的命令卡片不被折叠进 ToolGroup，完成后恢复聚合', () => {
    const runningCmd = tool({
      id: 'c1',
      toolId: 'c1',
      name: 'run_command',
      status: 'running',
      summary: '运行命令 pnpm build',
    })
    const doneRead = tool({
      id: 'r1',
      toolId: 'r1',
      name: 'read_file',
      toolKind: 'read',
      status: 'succeeded',
      summary: '读取文件 a.ts',
    })
    const { container } = render(<MessageList items={[doneRead, runningCmd]} v3 />)
    expect(container.querySelector('.ctool-group')).toBeNull()
    expect(container.querySelector('[data-tool-id="c1"]')).not.toBeNull()
  })

  it('子代理带有 subagentType 时在后台任务条直接显示类型名、步骤进度与实时动作，并支持同步兜底提示', () => {
    const onOpenChild = vi.fn()
    const fixer = tool({
      id: 't-fixer',
      toolId: 'toolu_fixer',
      name: 'subagent',
      toolKind: 'task',
      childRef: 'ses_fixer',
      summary: '子代理：修复构建脚本',
      detail: { description: '修复构建脚本', subagentType: 'fixer' },
      durationMs: 75_000,
    })
    const nestedStep1 = tool({
      id: 'c-1',
      toolId: 'child_1',
      parentId: 'toolu_fixer',
      name: 'read',
      toolKind: 'read',
      status: 'succeeded',
      summary: '读取文件 build.ts',
    })
    const nestedStep2 = tool({
      id: 'c-2',
      toolId: 'child_2',
      parentId: 'toolu_fixer',
      name: 'edit',
      toolKind: 'edit',
      status: 'running',
      summary: '修改文件 auth.test.ts',
    })
    render(
      <BackgroundTasksBar
        tasks={[fixer]}
        allItems={[fixer, nestedStep1, nestedStep2]}
        expectedRunningSubagents={2}
        v3
        onOpenChildSession={onOpenChild}
      />,
    )

    expect(screen.getByText(CHAT_UI.bgTasksHeader(2, 0))).toBeInTheDocument()
    expect(screen.getByText('fixer')).toBeInTheDocument()
    expect(screen.getByText('修复构建脚本')).toBeInTheDocument()
    expect(screen.getByText(/1m15s · 2 步 · 修改文件 auth\.test\.ts/)).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.bgTaskSyncingSubagents(1))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.bgTaskView }))
    expect(onOpenChild).toHaveBeenCalledWith('ses_fixer', 'fixer：修复构建脚本')
  })

  it('task_status / task_cancel 控制工具不误判为子 Agent，且同一 childRef 在任务条中去重', () => {
    const statusCheck = tool({
      id: 'ts1',
      toolId: 'ts1',
      name: 'task_status',
      toolKind: undefined,
      summary: '查询子代理状态',
    })
    expect(isSubagentTool(statusCheck, true)).toBe(false)

    const run1 = tool({
      id: 's-1',
      toolId: 'sub-1',
      name: 'subagent',
      toolKind: 'task',
      childRef: 'ses_same',
      summary: 'fixer：第一轮',
    })
    const run2 = tool({
      id: 's-2',
      toolId: 'sub-2',
      name: 'subagent',
      toolKind: 'task',
      childRef: 'ses_same',
      summary: 'fixer：第二轮',
    })
    expect(activeBackgroundTasks([run1, run2], 'idle', true).map(t => t.toolId)).toEqual(['sub-2'])
  })

  it('支持手动停止后台任务与子代理，并在停止中状态禁用按钮', () => {
    const onStopTask = vi.fn()
    const tasks = [
      tool({
        id: 't-agent',
        toolId: 'toolu_agent',
        name: 'Agent',
        toolKind: 'task',
        childRef: 's1:a1',
        summary: '子代理 审查代码',
      }),
      tool({
        id: 't-bash',
        toolId: 'toolu_bash',
        name: 'Bash',
        toolKind: 'shell',
        summary: '运行命令 pnpm test',
        input: '{"command":"pnpm test","run_in_background":true}',
      }),
    ]
    const { rerender } = render(
      <BackgroundTasksBar tasks={tasks} v3 canStopTask onStopTask={onStopTask} />,
    )

    const stopButtons = screen.getAllByRole('button', { name: CHAT_UI.bgTaskStop })
    expect(stopButtons).toHaveLength(2)
    fireEvent.click(stopButtons[0]!)
    expect(onStopTask).toHaveBeenCalledWith('toolu_agent', 's1:a1')
    fireEvent.click(stopButtons[1]!)
    expect(onStopTask).toHaveBeenCalledWith('toolu_bash', undefined)

    rerender(
      <BackgroundTasksBar
        tasks={tasks}
        v3
        canStopTask
        stoppingToolIds={new Set(['toolu_bash'])}
        onStopTask={onStopTask}
      />,
    )
    expect(screen.getByRole('button', { name: CHAT_UI.bgTaskStopping })).toBeDisabled()
  })
})
