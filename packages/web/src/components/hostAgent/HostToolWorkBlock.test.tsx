import type { HostAgentTranscriptEntry } from '@starhive/protocol'
import { fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { HostAgentMessageList } from './HostAgentMessageList'
import { describeHostTool, HostToolWorkBlock, type NormalizedHostTool } from './HostToolWorkBlock'

describe('HostToolWorkBlock 控制面工具语义映射与折叠行为', () => {
  it('为 set_task_confirmation_state 等全部控制面工具提供语义化中文分类与摘要，不回退原始英文名', () => {
    const cases: Array<{ tool: NormalizedHostTool; category: string; summary: string; taskChatId?: string }> = [
      {
        tool: {
          callId: 'c1',
          name: 'set_task_confirmation_state',
          inputJson: JSON.stringify({
            chatId: '9jeg9z3kjjvr',
            state: 'awaiting_confirmation',
            category: 'review_result',
            summary: '请验收修复结果',
          }),
          outputText: JSON.stringify({ ok: true, state: 'pending' }),
          status: 'succeeded',
        },
        category: '待确认',
        summary: '登记任务 9jeg9z3kjjvr 待验收',
        taskChatId: '9jeg9z3kjjvr',
      },
      {
        tool: {
          callId: 'c2',
          name: 'set_task_confirmation_state',
          inputJson: JSON.stringify({ chatId: '9jeg9z3kjjvr', state: 'resolved' }),
          outputText: JSON.stringify({ ok: true, state: 'resolved' }),
          status: 'succeeded',
        },
        category: '待确认',
        summary: '解除任务 9jeg9z3kjjvr 待确认',
      },
      {
        tool: {
          callId: 'c3',
          name: 'merge_task_local',
          inputJson: JSON.stringify({ chatId: 't-local', strategy: 'squash', autoArchive: true }),
          outputText: JSON.stringify({ merged: true, archived: true }),
          status: 'succeeded',
        },
        category: '合并',
        summary: '本地合并并归档任务 t-local（squash）',
      },
      {
        tool: {
          callId: 'c3b',
          name: 'pause_task_delivery',
          inputJson: JSON.stringify({ chatId: 't-brake', reason: '异常先暂停' }),
          status: 'succeeded',
        },
        category: '交付',
        summary: '暂停任务 t-brake 的 PR 交付托管',
        taskChatId: 't-brake',
      },
      {
        tool: {
          callId: 'c3c',
          name: 'control_mission',
          inputJson: JSON.stringify({ chatId: 'm-brake', action: 'pause', reason: '紧急刹车' }),
          status: 'succeeded',
        },
        category: '编排',
        summary: '暂停 Mission m-brake',
        taskChatId: 'm-brake',
      },
      {
        tool: {
          callId: 'c4',
          name: 'memory_list',
          inputJson: JSON.stringify({ scope: 'project', projectPath: '/workspace/starhive' }),
          status: 'succeeded',
        },
        category: '记忆',
        summary: '浏览项目「starhive」记忆目录',
      },
      {
        tool: {
          callId: 'c5',
          name: 'memory_read',
          inputJson: JSON.stringify({ uri: 'project:/workspace/starhive/architecture' }),
          status: 'succeeded',
        },
        category: '记忆',
        summary: '查阅记忆 architecture',
      },
      {
        tool: { callId: 'c6', name: 'list_projects', inputJson: '{}', status: 'succeeded' },
        category: '项目',
        summary: '查询托管项目列表',
      },
      {
        tool: {
          callId: 'c7',
          name: 'register_project',
          inputJson: JSON.stringify({ projectPath: '/workspace/demo', name: 'Demo' }),
          status: 'succeeded',
        },
        category: '项目',
        summary: '注册托管项目「Demo」',
      },
      {
        tool: { callId: 'c8', name: 'list_skill_sources', inputJson: '{}', status: 'succeeded' },
        category: '技能',
        summary: '查看 Skills 订阅源列表',
      },
      {
        tool: {
          callId: 'c9',
          name: 'upsert_skill_source',
          inputJson: JSON.stringify({ id: 'src-1', name: '团队技能库' }),
          status: 'succeeded',
        },
        category: '技能',
        summary: '配置 Skills 订阅源「团队技能库」',
      },
      {
        tool: {
          callId: 'c10',
          name: 'sync_skill_source',
          inputJson: JSON.stringify({ sourceId: 'src-1' }),
          status: 'succeeded',
        },
        category: '技能',
        summary: '同步 Skills 订阅源 src-1',
      },
      {
        tool: {
          callId: 'c11',
          name: 'delete_skill_source',
          inputJson: JSON.stringify({ sourceId: 'src-1' }),
          status: 'succeeded',
        },
        category: '技能',
        summary: '删除 Skills 订阅源 src-1',
      },
    ]

    for (const c of cases) {
      const info = describeHostTool(c.tool)
      expect(info.category).toBe(c.category)
      expect(info.summary).toBe(c.summary)
      expect(info.taskChatId).toBe(c.taskChatId)
    }
  })

  it('单条工具在流式态（defaultOpen=true）下仍默认折叠参数/返回 JSON，点击后才展开；多条工具仅展开列表不展开单条 JSON', () => {
    const confirmTool: NormalizedHostTool = {
      callId: 'call-conf-1',
      name: 'set_task_confirmation_state',
      inputJson: JSON.stringify({
        chatId: '9jeg9z3kjjvr',
        state: 'awaiting_confirmation',
        category: 'review_result',
        summary: '请验收',
      }),
      outputText: JSON.stringify({ ok: true, state: 'pending' }),
      status: 'succeeded',
    }
    const archiveTool: NormalizedHostTool = {
      callId: 'call-arch-1',
      name: 'archive_task',
      inputJson: JSON.stringify({ chatId: '9jeg9z3kjjvr', force: false }),
      outputText: JSON.stringify({ ok: true }),
      status: 'succeeded',
    }

    // 1. 单条工具即使传入 defaultOpen=true（流式态），也不应自动吐出参数/返回 JSON
    const { container, rerender } = render(
      <HostToolWorkBlock tools={[confirmTool]} defaultOpen />,
    )
    const headBtn = container.querySelector<HTMLButtonElement>('button.ctool-head')!
    expect(headBtn.getAttribute('aria-expanded')).toBe('false')
    expect(headBtn.textContent).toContain('待确认')
    expect(headBtn.textContent).toContain('登记任务 9jeg9z3kjjvr 待验收')
    expect(headBtn.textContent).not.toContain('set_task_confirmation_state')
    expect(container.querySelector('.ctool-body')).toBeNull()

    // 手动点击头部后展开参数与返回 JSON
    fireEvent.click(headBtn)
    expect(headBtn.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('.ctool-body')?.textContent).toContain('awaiting_confirmation')

    // 2. 多条工具传入 defaultOpen=true 时展开摘要列表，但各条工具的 JSON 详情仍保持折叠
    rerender(<HostToolWorkBlock tools={[confirmTool, archiveTool]} defaultOpen />)
    expect(container.querySelectorAll('.ctool-li-btn')).toHaveLength(2)
    expect(container.querySelector('.ctool-li-detail')?.textContent).toContain('awaiting_confirmation')
    // 刚追加的第二条工具保持折叠
    const buttons = container.querySelectorAll<HTMLButtonElement>('.ctool-li-btn')
    expect(buttons[1]?.getAttribute('aria-expanded')).toBe('false')
  })

  it('当传入 activeTaskIds 时，已归档任务不展示「会话 ↗」按钮，活跃任务正常展示', () => {
    const onOpenTask = vi.fn()
    const tool: NormalizedHostTool = {
      callId: 'call-conf-2',
      name: 'set_task_confirmation_state',
      inputJson: JSON.stringify({
        chatId: 'task-archived',
        state: 'awaiting_confirmation',
        category: 'pr_merge',
      }),
      outputText: JSON.stringify({ ok: true, state: 'pending' }),
      status: 'succeeded',
    }

    const { rerender } = render(
      <HostToolWorkBlock
        tools={[tool]}
        activeTaskIds={new Set(['task-active'])}
        onOpenTask={onOpenTask}
      />,
    )
    expect(screen.queryByText('会话 ↗')).toBeNull()

    rerender(
      <HostToolWorkBlock
        tools={[tool]}
        activeTaskIds={new Set(['task-archived'])}
        onOpenTask={onOpenTask}
      />,
    )
    fireEvent.click(screen.getByText('会话 ↗'))
    expect(onOpenTask).toHaveBeenCalledWith('task-archived')
  })

  it.each([
    {
      name: 'memory_list',
      inputJson: JSON.stringify({ scope: 'project', projectPath: '/workspace/starhive' }),
      expectedSummary: '浏览项目「starhive」记忆目录',
    },
    {
      name: 'memory_read',
      inputJson: JSON.stringify({ uri: 'project:/workspace/starhive/ui-verify' }),
      expectedSummary: '查阅记忆 ui-verify',
    },
    {
      name: 'memory_note',
      inputJson: JSON.stringify({ content: '记住使用中文', explicit: true, topicHint: 'prefs' }),
      expectedSummary: '记录显式笔记（prefs）',
    },
    {
      name: 'memory_forget',
      inputJson: JSON.stringify({ uri: 'global/old-rule' }),
      expectedSummary: '遗忘记忆 old-rule',
    },
  ])('为分层记忆探索工具 $name 生成精简折叠摘要', ({ name, inputJson, expectedSummary }) => {
    const desc = describeHostTool({
      callId: `call-${name}`,
      name,
      inputJson,
      status: 'succeeded',
    })
    expect(desc.category).toBe('记忆')
    expect(desc.summary).toBe(expectedSummary)
  })
})

describe('HostAgentMessageList 已归档任务底部快捷回复 Chip 过滤', () => {
  const baseProps = {
    title: 'dev-box',
    scopeKind: 'device' as const,
    online: true,
    deviceId: 'dev-1',
    unsupported: false,
    loading: false,
    errorMsg: null,
    hasMore: false,
    loadingOlder: false,
    isRunning: false,
    streamingText: '',
    streamingReasoning: '',
    liveTools: [],
    olderSentinelRef: createRef<HTMLDivElement>(),
    onTriggerLoadOlder: vi.fn(),
  }

  it('隐藏已归档任务的快捷回复 chip（含归档确认消息与历史汇报消息），且脚注回复不默认挂载已归档任务', () => {
    const onReplyToEntry = vi.fn()
    const archivedRef = {
      chatId: '9jeg9z3kjjvr',
      title: '清理过期缓存任务',
      projectPath: '/workspace/starhive',
    }
    const activeRef = {
      chatId: 'active-task-1',
      title: '修复导航栏样式',
      projectPath: '/workspace/starhive',
    }
    const entries: HostAgentTranscriptEntry[] = [
      {
        seq: 1,
        at: '2026-12-04T08:00:00.000Z',
        kind: 'assistant',
        origin: 'event',
        text: '任务「清理过期缓存任务」与「修复导航栏样式」均有更新。',
        relatedTasks: [archivedRef, activeRef],
      },
      {
        seq: 2,
        at: '2026-12-04T08:02:00.000Z',
        kind: 'assistant',
        origin: 'user',
        text: '已归档回收任务 9jeg9z3kjjvr。',
        toolCalls: [
          {
            callId: 'arch-1',
            name: 'archive_task',
            inputJson: JSON.stringify({ chatId: '9jeg9z3kjjvr', force: false }),
            outputText: JSON.stringify({ ok: true }),
          },
        ],
        // 模拟旧历史磁盘数据中仍残留的 relatedTasks
        relatedTasks: [archivedRef],
      },
      {
        seq: 3,
        at: '2026-12-04T08:03:00.000Z',
        kind: 'assistant',
        origin: 'user',
        text: '尝试归档活跃任务被门禁拦截，请确认是否强制归档。',
        toolCalls: [
          {
            callId: 'arch-fail',
            name: 'archive_task',
            inputJson: JSON.stringify({ chatId: 'active-task-1', force: false }),
            outputText: JSON.stringify({ ok: false, reason: '尚未合并' }),
            isError: true,
          },
        ],
        relatedTasks: [activeRef],
      },
    ]

    render(
      <HostAgentMessageList
        {...baseProps}
        entries={entries}
        activeTaskIds={new Set(['active-task-1'])}
        onReplyToEntry={onReplyToEntry}
      />,
    )

    // 1. 已归档任务 chip 彻底不出现（历史消息 #1 与归档确认消息 #2 均被过滤）
    expect(screen.queryByTitle('清理过期缓存任务')).toBeNull()
    // 2. 活跃任务 chip 在 #1 与 #3 正常展示
    expect(screen.getAllByTitle('修复导航栏样式')).toHaveLength(2)

    // 3. 点击归档确认消息 #2 的脚注「↩ 回复」：仍可纯引用文本回复，但不带已归档 taskRef
    fireEvent.click(screen.getByTestId('host-reply-btn-2'))
    expect(onReplyToEntry).toHaveBeenLastCalledWith(entries[1], undefined)

    // 4. 点击历史消息 #1 的脚注「↩ 回复」：自动跳过已归档任务，默认挂接仍活跃的 activeRef
    fireEvent.click(screen.getByTestId('host-reply-btn-1'))
    expect(onReplyToEntry).toHaveBeenLastCalledWith(entries[0], activeRef)
  })

  it('即使状态板尚未加载（activeTaskIds 未传），归档确认消息也根据 archive_task 工具调用即时隐藏该任务 chip', () => {
    const archivedRef = {
      chatId: '9jeg9z3kjjvr',
      title: '已回收任务',
      projectPath: '/workspace/starhive',
    }
    const entries: HostAgentTranscriptEntry[] = [
      {
        seq: 10,
        at: '2026-12-04T08:05:00.000Z',
        kind: 'assistant',
        origin: 'user',
        text: '已完成归档回收。',
        toolCalls: [
          {
            callId: 'arch-now',
            name: 'archive_task',
            inputJson: JSON.stringify({ chatId: '9jeg9z3kjjvr', force: false }),
            outputText: JSON.stringify({ ok: true }),
          },
        ],
        relatedTasks: [archivedRef],
      },
    ]

    render(
      <HostAgentMessageList
        {...baseProps}
        entries={entries}
        onReplyToEntry={vi.fn()}
      />,
    )

    expect(screen.queryByTitle('已回收任务')).toBeNull()
  })

  it('event Turn 后台自动处理动作展示「后台已自动处理」徽标，运行中时支持一键停止', async () => {
    const onStopTask = vi.fn()
    const entries: HostAgentTranscriptEntry[] = [
      {
        seq: 30,
        at: '2026-12-16T08:00:00.000Z',
        kind: 'assistant',
        origin: 'event',
        text: '## 后台已自动处理\n- 已派发只读核查任务\n\n## 待你拍板\n- 无',
        toolCalls: [
          {
            callId: 'auto-call-1',
            name: 'create_task',
            autoHandled: true,
            inputJson: JSON.stringify({
              projectPath: '/repo/trade',
              title: '核查交易开关状态',
              prompt: '检查 trading_enabled=false 是否阻挡次日开盘下单',
              taskIntent: 'explore',
            }),
            outputText: JSON.stringify({ chatId: 'auto-task-1', projectPath: '/repo/trade', workspaceMode: 'inplace' }),
          },
        ],
      },
    ]

    render(
      <HostAgentMessageList
        {...baseProps}
        entries={entries}
        activeTasks={[
          {
            chatId: 'auto-task-1',
            title: '核查交易开关状态',
            engine: 'claude',
            projectPath: '/repo/trade',
            turnState: 'running',
            taskIntent: 'explore',
            workspaceMode: 'inplace',
            updatedAt: '2026-12-16T08:00:01.000Z',
          },
        ]}
        onStopTask={onStopTask}
      />,
    )

    expect(screen.getByTestId('auto-handled-badge').textContent).toBe('后台已自动处理')
    const stopBtn = screen.getByTestId('auto-handled-stop-btn')
    fireEvent.click(stopBtn)
    expect(onStopTask).toHaveBeenCalledWith('auto-task-1', undefined)
  })
})
