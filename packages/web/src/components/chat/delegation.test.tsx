import type { ChatCatalogFeature } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI, DELEGATION_UI } from '../../copy'
import type { ChatItem, ChatState, ChatToolItem } from '../../state/chatStore'
import { BackgroundTasksBar } from './BackgroundTasksBar'
import { buildAgentRuntimeSnapshot } from './buildAgentRuntimeSnapshot'
import { DelegationToolCard } from './DelegationToolCard'
import {
  classifyDelegationToolName,
  delegationBadgeLabel,
  isDelegationToolName,
  parseDelegationPayload,
} from './delegationTool'
import { MessageList, computeVisualBlockStarts } from './MessageList'
import type { BlobLoader } from './ToolBlobOutput'
import { inferToolKind, subagentDisplayTitle, summarizeSubagentChildren } from './toolKind'

function tool(overrides: Partial<ChatToolItem> = {}): ChatToolItem {
  return {
    kind: 'tool',
    id: 'tool-1',
    toolId: 'toolu_1',
    name: 'Read',
    toolKind: 'read',
    status: 'succeeded',
    summary: '读取 a.ts',
    ...overrides,
  }
}

const FEATURES_V3 = new Set<ChatCatalogFeature>([
  'reasoningEnd',
  'subagents',
  'toolOutput',
  'childHistory',
])

describe('Subtask 与委派类工具识别与解析', () => {
  it('准确识别各类委派 / Subtask 工具（含 MCP 前缀），不误判普通工具与查询/发消息工具', () => {
    const expectedCategories = [
      ['delegate_to_project_host', 'project_host'],
      ['mcp__host__delegate_to_project_host', 'project_host'],
      ['create_subtask', 'create_subtask'],
      ['mcp__starhive-tasks__create_subtask', 'create_subtask'],
      ['mcp_starhive-tasks_create_subtask', 'create_subtask'],
      ['starhive-tasks:create_subtask', 'create_subtask'],
      ['create_task', 'create_task'],
      ['dispatch_task', 'create_task'],
      ['approve_proposal', 'create_task'],
      ['send_to_task', 'steer_task'],
      ['steer_task', 'steer_task'],
      ['delegate_task', 'delegate'],
      ['invoke_subagent', 'subagent'],
      ['spawn_agent', 'subagent'],
      ['Agent', 'subagent'],
    ] as const

    for (const [name, category] of expectedCategories) {
      expect(isDelegationToolName(name)).toBe(true)
      expect(classifyDelegationToolName(name)).toBe(category)
    }

    expect(inferToolKind('mcp__starhive-tasks__create_subtask')).toBe('delegation')
    expect(inferToolKind('create_task')).toBe('delegation')
    expect(inferToolKind('delegate_to_project_host')).toBe('delegation')
    expect(inferToolKind('send_to_task')).toBe('delegation')
    expect(inferToolKind('steer_task')).toBe('delegation')
    expect(inferToolKind('invoke_subagent')).toBe('agent')

    for (const nonDelegation of [
      'Read',
      'Edit',
      'Write',
      'Bash',
      'Grep',
      'list_subtasks',
      'mcp__starhive-tasks__list_subtasks',
      'get_subtask_detail',
      'mcp__starhive-tasks__get_subtask_detail',
      'list_tasks',
      'get_task_detail',
      'manage_subagents',
      'manage_task',
      'send_message',
      'SendMessage',
      'send_to_subtask',
      'mcp__starhive-tasks__send_to_subtask',
    ]) {
      expect(isDelegationToolName(nonDelegation)).toBe(false)
    }
  })

  it('从入参和返回值中正确提取项目路径、任务标题、chatId、分支、引擎与指令正文', () => {
    const subtaskPayload = parseDelegationPayload(
      JSON.stringify({
        nodeId: 'node-2',
        projectPath: '/workspace/starhive-api',
        title: '补充协议字段',
        prompt: '在 protocol 中新增字段并补充单测',
        engine: 'agy',
        branch: 'feat/add-field',
      }),
      JSON.stringify({
        linkId: 'sub_abc123',
        chatId: 'chat_sub_99',
        branch: 'feat/add-field',
      }),
    )

    expect(subtaskPayload).toMatchObject({
      title: '补充协议字段',
      projectPath: '/workspace/starhive-api',
      projectName: 'starhive-api',
      targetChatId: 'chat_sub_99',
      linkId: 'sub_abc123',
      nodeId: 'node-2',
      engine: 'agy',
      branch: 'feat/add-field',
      instruction: '在 protocol 中新增字段并补充单测',
      outputIsJson: true,
    })

    const hostPayload = parseDelegationPayload(
      JSON.stringify({
        projectPath: '/workspace/payments',
        instruction: '检查最近一次发版失败原因',
      }),
      '已排查：流水线缺少签名环境变量。',
    )
    expect(hostPayload).toMatchObject({
      projectPath: '/workspace/payments',
      projectName: 'payments',
      instruction: '检查最近一次发版失败原因',
      outputIsJson: false,
      prettyOutput: '已排查：流水线缺少签名环境变量。',
    })

    expect(delegationBadgeLabel('approve_proposal', 'create_task')).toBe(
      DELEGATION_UI.badgeApproveProposal,
    )
    expect(delegationBadgeLabel('steer_task', 'steer_task')).toBe(DELEGATION_UI.badgeSteerTask)
    expect(delegationBadgeLabel('send_to_task', 'steer_task')).toBe(DELEGATION_UI.badgeSendTask)
  })
})

describe('消息流分组拆分与独立委派卡片渲染', () => {
  it('把委派/Subtask 工具从思考过程与普通工具折叠块中拆出，严格保持前后时序与普通工具聚合', () => {
    const items: ChatItem[] = [
      { kind: 'reasoning', id: 'r1', text: '先检查当前项目文件', draft: false, durationMs: 4_000 },
      tool({ id: 't1', toolId: 't1', name: 'Read', toolKind: 'read', input: '{"file_path":"a.ts"}' }),
      tool({ id: 't2', toolId: 't2', name: 'Read', toolKind: 'read', input: '{"file_path":"b.ts"}' }),
      tool({
        id: 'd1',
        toolId: 'd1',
        name: 'mcp__starhive-tasks__create_subtask',
        toolKind: 'other',
        status: 'succeeded',
        summary: '调用 create_subtask',
        input: JSON.stringify({
          projectPath: '/workspace/backend',
          title: '调整接口返回结构',
          prompt: '将响应字段统一为 camelCase',
          engine: 'codex',
        }),
        output: JSON.stringify({
          linkId: 'sub_001',
          chatId: 'chat_backend_42',
          branch: 'task/sub-001',
        }),
      }),
      tool({ id: 't3', toolId: 't3', name: 'Read', toolKind: 'read', input: '{"file_path":"c.ts"}' }),
      tool({ id: 't4', toolId: 't4', name: 'Edit', toolKind: 'edit', input: '{"file_path":"d.ts"}' }),
    ]

    expect(computeVisualBlockStarts(items, true, true, true)).toEqual([0, 3, 4])

    const onOpenTask = vi.fn()
    const { container } = render(
      <MessageList items={items} v3 features={FEATURES_V3} onOpenTask={onOpenTask} />,
    )

    const log = container.querySelector('.cmessages')
    expect(log?.children).toHaveLength(3)
    expect(log?.children[0]?.classList.contains('cwork')).toBe(true)
    expect(log?.children[1]?.classList.contains('cdeleg')).toBe(true)
    expect(log?.children[2]?.classList.contains('ctool-group')).toBe(true)

    expect(screen.getByText(CHAT_UI.toolGroupSummary(2, 0))).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.toolGroupSummary(1, 0, 0, 0, 1))).toBeInTheDocument()
    expect(screen.getByText(DELEGATION_UI.badgeCreateSubtask)).toBeInTheDocument()
    expect(screen.getByText('调整接口返回结构')).toBeInTheDocument()
    expect(screen.getByText('backend')).toBeInTheDocument()
    expect(screen.getByText('#chat_backend_42')).toBeInTheDocument()

    // 快捷跳转任务
    fireEvent.click(screen.getByRole('button', { name: DELEGATION_UI.openTask }))
    expect(onOpenTask).toHaveBeenCalledWith({
      chatId: 'chat_backend_42',
      projectPath: '/workspace/backend',
      linkId: 'sub_001',
    })

    // 点击卡片头展开指令与返回结果
    expect(screen.queryByText('将响应字段统一为 camelCase')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /调整接口返回结构/ }))
    expect(screen.getByText('将响应字段统一为 camelCase')).toBeInTheDocument()
    expect(screen.getByText(/"chatId": "chat_backend_42"/)).toBeInTheDocument()
  })

  it('单条思考紧跟 delegate_to_project_host 时不会合并进同一个折叠块，且支持快捷打开项目', () => {
    const items: ChatItem[] = [
      { kind: 'reasoning', id: 'r1', text: '把需求转给 starhive-web', draft: false, durationMs: 2_000 },
      tool({
        id: 'd-host',
        toolId: 'd-host',
        name: 'delegate_to_project_host',
        toolKind: 'other',
        status: 'running',
        summary: '委派 starhive-web',
        input: JSON.stringify({
          projectPath: '/workspace/starhive-web',
          instruction: '排查首页白屏并汇报原因',
        }),
      }),
    ]

    expect(computeVisualBlockStarts(items, true, true, true)).toEqual([0, 1])

    const onOpenProject = vi.fn()
    const { container } = render(
      <MessageList items={items} v3 features={FEATURES_V3} onOpenProject={onOpenProject} />,
    )

    expect(container.querySelectorAll('.cwork')).toHaveLength(0)
    expect(container.querySelectorAll('.cdeleg.tone-run')).toHaveLength(1)
    expect(screen.getByText(DELEGATION_UI.badgeProjectHost)).toBeInTheDocument()
    expect(screen.getByText(DELEGATION_UI.statusRunning)).toBeInTheDocument()
    expect(screen.getByText('starhive-web')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: DELEGATION_UI.openProject }))
    expect(onOpenProject).toHaveBeenCalledWith('/workspace/starhive-web', undefined)
  })

  it('失败态默认展开错误信息；仅有 inputRef 时支持点击懒加载参数并解析指令正文', async () => {
    const loadBlob = vi.fn<BlobLoader>().mockResolvedValue(
      JSON.stringify({
        chatId: 'chat_target_7',
        delivery: 'steer',
        text: '请把错误提示改成中文',
      }),
    )

    const { rerender } = render(
      <DelegationToolCard
        item={tool({
          id: 'd-fail',
          toolId: 'd-fail',
          name: 'send_to_task',
          status: 'failed',
          summary: '发送任务指令',
          input: JSON.stringify({ chatId: 'chat_dead', text: '补充单测' }),
          output: '目标任务已归档，无法继续发送指令',
        })}
        v3
      />,
    )

    expect(screen.getByText(DELEGATION_UI.statusFailed)).toBeInTheDocument()
    expect(screen.getByText('目标任务已归档，无法继续发送指令')).toBeInTheDocument()
    expect(screen.getByText('补充单测')).toBeInTheDocument()

    rerender(
      <DelegationToolCard
        key="lazy"
        item={tool({
          id: 'd-lazy',
          toolId: 'd-lazy',
          name: 'steer_task',
          status: 'succeeded',
          summary: '纠偏任务',
          inputRef: { blobId: 'blob-deleg-1', bytes: 2048, sha256: 'b'.repeat(64), mime: 'application/json' },
        })}
        v3
        loadBlob={loadBlob}
      />,
    )

    expect(loadBlob).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /纠偏任务/ }))
    await waitFor(() => expect(screen.getByText('请把错误提示改成中文')).toBeInTheDocument())
    expect(screen.getByText('#chat_target_7')).toBeInTheDocument()
  })

  it('cancelled 态渲染中性灰样式且默认不展开，4 处步数口径统一取 Math.max(detail.stepCount, children.length)', () => {
    const cancelledSub = tool({
      id: 'sub-cancel',
      toolId: 'sub-cancel',
      name: 'invoke_subagent',
      toolKind: 'task',
      status: 'cancelled',
      summary: '委派子任务 Worker 1',
      childRef: 'conv-worker-1',
      detail: { description: 'Worker 1', subagentType: 'worker', stepCount: 9 },
      output: '已完成调研并发布到讨论板',
    })
    const childTool = tool({
      id: 'sub-child-1',
      toolId: 'sub-child-1',
      parentId: 'sub-cancel',
      name: 'Read',
      toolKind: 'read',
      status: 'succeeded',
      summary: '读取 a.ts',
    })

    // 1. summarizeSubagentChildren
    expect(summarizeSubagentChildren([childTool], cancelledSub.detail).stepCount).toBe(9)
    expect(summarizeSubagentChildren([childTool, childTool], { description: 'x', stepCount: 1 }).stepCount).toBe(2)

    // 2. MessageList + DelegationToolCard（中性灰 tone-muted，默认折叠不展示正文，底部显示 9 步）
    const { container } = render(
      <MessageList
        items={[cancelledSub, childTool]}
        v3
        features={FEATURES_V3}
        onOpenChildSession={() => undefined}
      />,
    )
    expect(container.querySelector('.cdeleg.tone-muted')).not.toBeNull()
    expect(container.querySelector('.cdeleg.tone-err')).toBeNull()
    expect(screen.getByText(DELEGATION_UI.statusCancelled)).toBeInTheDocument()
    expect(screen.getByText('子会话已结束 · 共 9 步')).toBeInTheDocument()
    expect(screen.queryByText('已完成调研并发布到讨论板')).not.toBeInTheDocument()

    // 3. buildAgentRuntimeSnapshot
    const runningSub = { ...cancelledSub, id: 'sub-run', toolId: 'sub-run', status: 'running' as const }
    const snapshot = buildAgentRuntimeSnapshot({
      deviceId: 'dev-1',
      chatId: 'chat12345678',
      engine: 'agy',
      summary: {
        chatId: 'chat12345678',
        engine: 'agy',
        cwd: '/tmp/repo',
        mode: 'bypassPermissions',
        turnState: 'running',
        pendingApprovals: 0,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
        lastSeq: 1,
      },
      state: {
        items: [runningSub],
        approvals: [],
        turnState: 'running',
        lastSeq: 1,
      } as unknown as ChatState,
      catalog: null,
      v3Ready: true,
      synced: true,
      connectionOpen: true,
      deviceOnline: true,
    })
    expect(snapshot.subagentStats?.['sub-run']?.stepCount).toBe(9)

    // 4. BackgroundTasksBar
    render(<BackgroundTasksBar tasks={[runningSub]} allItems={[runningSub]} v3 />)
    expect(screen.getByText(CHAT_UI.bgTaskSteps(9))).toBeInTheDocument()
  })

  it('消除「委派子任务 子代理任务」三重重复，且 buildAgentRuntimeSnapshot 按 childRef 去重 runningSubagents', () => {
    // 1. 无 subagentType 时也剥离「委派子任务 / 子代理：」前缀；占位文案优雅回退
    expect(
      subagentDisplayTitle({ summary: '委派子任务 代码审查', detail: undefined, input: undefined }),
    ).toEqual({ description: '代码审查', fullTitle: '代码审查' })
    expect(
      subagentDisplayTitle({
        summary: '委派子任务 子代理任务',
        detail: { description: '子代理任务' },
        input: JSON.stringify({ Prompt: '# 排查超时原因\n详情' }),
      }),
    ).toEqual({ description: '排查超时原因', fullTitle: '排查超时原因' })
    expect(
      subagentDisplayTitle({
        summary: '委派子任务 子代理任务',
        detail: { description: '子代理任务' },
        input: undefined,
        childRef: '9f86db8f-a5f3-4884-bb0f-97f5e0165b48',
      }),
    ).toEqual({ description: '子会话 9f86db8f', fullTitle: '子会话 9f86db8f' })

    // 2. DelegationToolCard 对脏历史数据不渲染「委派子任务 子代理任务」
    render(
      <DelegationToolCard
        item={tool({
          id: 'dirty-sub',
          toolId: 'dirty-sub',
          name: 'invoke_subagent',
          toolKind: 'task',
          status: 'succeeded',
          summary: '委派子任务 子代理任务',
          detail: { description: '子代理任务' },
          childRef: '9f86db8f-a5f3-4884-bb0f-97f5e0165b48',
        })}
        v3
      />,
    )
    expect(screen.queryByText(/委派子任务\s+子代理任务/)).toBeNull()
    expect(screen.getByText('子会话 9f86db8f')).toBeInTheDocument()

    // 3. buildAgentRuntimeSnapshot 同一 childRef 两条 running 子代理只计为 1
    const dupA = tool({
      id: 'agy-subagent-dup1',
      toolId: 'agy-subagent-dup1',
      name: 'invoke_subagent',
      toolKind: 'task',
      status: 'running',
      summary: '子会话 dup1',
      childRef: 'dup-child-ref-1',
    })
    const dupB = tool({
      id: 'call_real_dup1',
      toolId: 'call_real_dup1',
      name: 'invoke_subagent',
      toolKind: 'task',
      status: 'running',
      summary: '架构调研',
      childRef: 'dup-child-ref-1',
    })
    const snap = buildAgentRuntimeSnapshot({
      deviceId: 'dev-1',
      chatId: 'chat-dedup',
      engine: 'agy',
      summary: {
        chatId: 'chat-dedup',
        engine: 'agy',
        cwd: '/repo',
        mode: 'bypassPermissions',
        turnState: 'idle',
        pendingApprovals: 0,
        createdAt: '2026-12-30T00:00:00Z',
        updatedAt: '2026-12-30T00:00:00Z',
        lastSeq: 2,
      },
      state: {
        items: [dupA, dupB],
        approvals: [],
        turnState: 'idle',
        lastSeq: 2,
      } as unknown as ChatState,
      catalog: null,
      v3Ready: true,
      synced: true,
      connectionOpen: true,
      deviceOnline: true,
    })
    expect(snap.runningSubagents).toBe(1)
  })
})
