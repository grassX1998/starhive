import type { ChatBlobRef, ChatCatalogFeature } from '@starhive/protocol'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { chatReducer, createChatState, type ChatToolItem } from '../../state/chatStore'
import { ChatView } from './ChatView'
import { ChatInteractionDock } from './ChatInteractionDock'
import { ContextRing } from './ContextRing'
import { MessageList } from './MessageList'
import { TodoBar } from './TodoBar'
import { ToolBlobOutput } from './ToolBlobOutput'

const blobRef: ChatBlobRef = {
  blobId: 'blob-1',
  bytes: 12,
  sha256: 'a'.repeat(64),
  mime: 'text/plain',
}

function tool(overrides: Partial<ChatToolItem>): ChatToolItem {
  return {
    kind: 'tool',
    id: 'tool-1',
    toolId: 'tool-1',
    name: 'Read',
    status: 'succeeded',
    summary: '读取文件',
    ...overrides,
  }
}

describe('chat.v3 展示组件', () => {
  it('待办条显示进度与当前项，展开后列出全部条目', () => {
    render(
      <TodoBar
        todo={{
          items: [
            { text: '复现白屏', status: 'completed' },
            { text: '修复刷新竞态', status: 'in_progress' },
            { text: '跑全量测试', status: 'pending' },
          ],
        }}
      />,
    )
    expect(screen.getByText(CHAT_UI.todoTitle(1, 3))).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.todoNow('修复刷新竞态'))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: new RegExp(CHAT_UI.todoTitle(1, 3)) }))
    expect(screen.getByText('复现白屏')).toBeInTheDocument()
    expect(screen.getByText('跑全量测试')).toBeInTheDocument()
  })

  it('上下文环 <50% 不显示百分比；详情含各项 token、上限与费用估算', () => {
    render(
      <ContextRing
        usage={{
          context: { usedTokens: 52000, limitTokens: 200000 },
          turn: {
            inputTokens: 1200,
            outputTokens: 300,
            thinkingTokens: 80,
            cacheReadTokens: 900,
            cacheWriteTokens: 40,
          },
          costUsd: 0.42,
        }}
      />,
    )
    expect(screen.queryByText('26%')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.contextTitle }))
    expect(screen.getByText(CHAT_UI.contextUsage(26))).toBeInTheDocument()
    expect(screen.getByText('1.2k')).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.contextCostValue(0.42))).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.contextCostNote)).toBeInTheDocument()
  })

  it('上限未知时只显示 token 数，详情标注未知', () => {
    render(<ContextRing usage={{ context: { usedTokens: 12300 } }} />)
    expect(screen.getByText('12.3k tokens')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.contextTitle }))
    expect(screen.getByText(CHAT_UI.contextLimitUnknown)).toBeInTheDocument()
  })

  it('ContextRing 展示 DCP 自动压缩段数与估算节省 Token', () => {
    render(
      <ContextRing
        usage={{ context: { usedTokens: 64000, limitTokens: 200000 } }}
        compaction={{ compressedSpans: 3, savedTokens: 48000 }}
      />,
    )
    fireEvent.click(screen.getByTestId('context-ring-trigger'))
    expect(screen.getByTestId('context-ring-compressed-spans')).toHaveTextContent('3 段')
    expect(screen.getByTestId('context-ring-saved-tokens')).toHaveTextContent('~48.0k')
  })

  it('ChatInteractionDock 同时存在多张待决策卡片时以单焦点卡片栈渲染并支持切换', () => {
    render(
      <ChatInteractionDock
        visible
        engine="claude"
        v3
        offline={false}
        synced
        reconnected={false}
        features={new Set()}
        bgTasks={[]}
        question={{
          status: 'pending',
          request: {
            type: 'question_req',
            requestId: 'q-1',
            ownerRef: 'main',
            questions: [
              {
                key: 'plan-choice',
                header: '方案',
                question: '选择哪个方案？',
                multiSelect: false,
                allowOther: false,
                required: true,
                options: [{ value: 'a', label: '方案 A', description: '推荐' }],
              },
            ],
          },
        }}
        plan={{
          status: 'pending',
          request: {
            type: 'approval_req',
            requestId: 'p-1',
            kind: 'plan',
            tool: 'ExitPlanMode',
            summary: '实施计划',
            choices: ['once', 'reject'],
            plan: { text: '1. 第一步', editable: false },
          },
        }}
        pendingApprovals={[]}
        submittingApproval={null}
        onFocusTool={vi.fn()}
        onDecide={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    )

    // 默认聚焦提问，计划卡不叠加渲染
    expect(screen.getByTestId('interaction-dock-stack-bar')).toHaveTextContent('待决策 1/2')
    expect(screen.getByText('选择哪个方案？')).toBeInTheDocument()
    expect(screen.queryByText('第一步')).toBeNull()

    // 切换到计划审阅
    fireEvent.click(screen.getByTestId('interaction-dock-tab-plan'))
    expect(screen.getByTestId('interaction-dock-stack-bar')).toHaveTextContent('待决策 2/2')
    expect(screen.getByText('第一步')).toBeInTheDocument()
    expect(screen.queryByText('选择哪个方案？')).toBeNull()
  })

  it('ChatInteractionDock 连续切换不同 requestId 的 ProposalCard 与 PlanCard 时重置内部编辑态', () => {
    const onDecideProposal = vi.fn()
    const onDecidePlan = vi.fn()
    const baseProps = {
      visible: true,
      engine: 'claude' as const,
      v3: true,
      offline: false,
      synced: true,
      reconnected: false,
      features: new Set<ChatCatalogFeature>(['proposalReview', 'proposalEdit', 'planReview']),
      bgTasks: [],
      pendingApprovals: [],
      submittingApproval: null,
      onFocusTool: vi.fn(),
      onDecide: vi.fn(),
      onOpenDiff: vi.fn(),
      onDecideProposal,
      onDecidePlan,
    }
    const { rerender } = render(
      <ChatInteractionDock
        {...baseProps}
        proposal={{
          status: 'pending',
          request: {
            type: 'approval_req',
            requestId: 'prop-1',
            kind: 'edit',
            tool: 'Edit',
            summary: '提案 1',
            choices: ['once', 'reject'],
            proposal: { proposalId: 'p-1', path: '/r/a.ts', added: 1, removed: 0, preview: '+old', baseState: 'present', editable: true },
          },
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.proposalEditAccept }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '旧提案编辑内容' } })

    rerender(
      <ChatInteractionDock
        {...baseProps}
        proposal={{
          status: 'pending',
          request: {
            type: 'approval_req',
            requestId: 'prop-2',
            kind: 'edit',
            tool: 'Edit',
            summary: '提案 2',
            choices: ['once', 'reject'],
            proposal: { proposalId: 'p-2', path: '/r/b.ts', added: 1, removed: 0, preview: '+new', baseState: 'present', editable: true },
          },
        }}
      />,
    )
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.proposalAccept }))
    expect(onDecideProposal).toHaveBeenCalledWith('prop-2', { decision: 'once', proposalId: 'p-2' })

    rerender(
      <ChatInteractionDock
        {...baseProps}
        plan={{
          status: 'pending',
          request: {
            type: 'approval_req',
            requestId: 'plan-1',
            kind: 'plan',
            tool: 'ExitPlanMode',
            summary: '计划 1',
            choices: ['once', 'reject'],
            plan: { text: '计划一', editable: true },
          },
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planEditApprove }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '旧计划编辑内容' } })

    rerender(
      <ChatInteractionDock
        {...baseProps}
        plan={{
          status: 'pending',
          request: {
            type: 'approval_req',
            requestId: 'plan-2',
            kind: 'plan',
            tool: 'ExitPlanMode',
            summary: '计划 2',
            choices: ['once', 'reject'],
            plan: { text: '计划二', editable: true },
          },
        }}
      />,
    )
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planApprove }))
    expect(onDecidePlan).toHaveBeenCalledWith('plan-2', { decision: 'once', nextMode: 'acceptEdits' })
  })

  it('子代理工具的子调用默认折叠在父卡内，展开后缩进显示', () => {
    const { container } = render(
      <MessageList
        v3
        features={new Set<ChatCatalogFeature>(['subagents'])}
        items={[
          tool({
            id: 'parent',
            toolId: 'parent',
            name: 'Task',
            toolKind: 'task',
            summary: '子代理 explorer · 定位白屏',
            detail: { description: '定位白屏', subagentType: 'explorer' },
          }),
          tool({
            id: 'child',
            toolId: 'child',
            name: 'Read',
            toolKind: 'read',
            parentId: 'parent',
            summary: '读取 Router.tsx',
            detail: { path: '/r/Router.tsx' },
          }),
        ]}
      />,
    )
    expect(screen.queryByText('读取 Router.tsx')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /explorer：定位白屏/ }))
    expect(screen.getByText('读取 Router.tsx')).toBeInTheDocument()
    expect(container.querySelector('.ctool-children')).not.toBeNull()
  })

  it('工具卡用 reasoning_end 的真实时长替换估算', () => {
    render(
      <MessageList
        v3
        features={new Set<ChatCatalogFeature>(['reasoningEnd'])}
        items={[
          {
            kind: 'reasoning',
            id: 'r1',
            text: '先看刷新逻辑',
            draft: false,
            blockId: 'b1',
            durationMs: 6200,
          },
        ]}
      />,
    )
    expect(screen.getByText(CHAT_UI.reasoned(6))).toBeInTheDocument()
  })

  it('catalog 没有 subagents 时子调用平铺显示，不折叠进父卡', () => {
    const { container } = render(
      <MessageList
        v3
        features={new Set<ChatCatalogFeature>()}
        items={[
          tool({ id: 'parent', toolId: 'parent', name: 'Task', toolKind: 'task', summary: '子代理 explorer' }),
          tool({
            id: 'child',
            toolId: 'child',
            name: 'Read',
            toolKind: 'read',
            parentId: 'parent',
            summary: '读取 Router.tsx',
          }),
        ]}
      />,
    )
    expect(screen.getByText('读取 Router.tsx')).toBeInTheDocument()
    expect(container.querySelector('.ctool-children')).toBeNull()
  })

  it('没有 reasoningEnd 能力时不显示真实思考时长', () => {
    render(
      <MessageList
        v3
        features={new Set<ChatCatalogFeature>()}
        items={[
          {
            kind: 'reasoning',
            id: 'r1',
            text: '先看刷新逻辑',
            draft: false,
            blockId: 'b1',
            durationMs: 6200,
          },
        ]}
      />,
    )
    expect(screen.queryByText(CHAT_UI.reasoned(6))).not.toBeInTheDocument()
  })

  it('tool_output 只在 catalog 含 toolOutput 时追加到工具卡输出', () => {
    const item = tool({
      id: 'bash',
      toolId: 'bash',
      name: 'Bash',
      toolKind: 'shell',
      summary: '运行命令 pnpm test',
      streamOutput: 'ok\ndone',
    })
    const { rerender } = render(<MessageList v3 features={new Set<ChatCatalogFeature>(['toolOutput'])} items={[item]} />)
    fireEvent.click(screen.getByRole('button', { name: /运行命令 pnpm test/ }))
    expect(screen.getByText(/ok\s+done/)).toBeInTheDocument()

    rerender(<MessageList v3 features={new Set<ChatCatalogFeature>()} items={[item]} />)
    expect(screen.queryByText(/ok\s+done/)).not.toBeInTheDocument()
  })

  it('没有 compaction 能力时压缩线不显示', () => {
    const { container } = render(
      <MessageList
        v3
        features={new Set<ChatCatalogFeature>()}
        items={[{ kind: 'compaction', id: 'c1', phase: 'completed', trigger: 'auto' }]}
      />,
    )
    expect(container.querySelector('.ccompact')).toBeNull()
  })

  it('edit 请求显示提案卡而不是通用审批按钮；plan 仍只给不可操作提示', () => {
    let state = createChatState({ deviceId: 'd-1', chatId: 'abc123def456', engine: 'claude', mode: 'default' })
    state = chatReducer(state, {
      type: 'event',
      seq: 1,
      event: {
        type: 'approval_req',
        requestId: 'edit-1',
        kind: 'edit',
        tool: 'Edit',
        summary: '修改文件',
        choices: ['once', 'reject'],
        proposal: {
          proposalId: 'p-1',
          path: '/r/a.ts',
          added: 1,
          removed: 0,
          preview: '+x',
          baseState: 'present',
          editable: true,
        },
      },
    })
    render(
      <ChatView
        state={state}
        connectionOpen
        deviceOnline
        synced
        v3
        catalog={{
          configRev: 1,
          features: ['usage', 'todo', 'proposalReview', 'proposalEdit', 'question'],
          commands: [],
          models: [],
          current: { model: 'claude-sonnet' },
          agents: [],
          skills: [],
          mcp: [],
        }}
        catalogStatus="ready"
        attachments={[]}
        submittingApproval={null}
        onAttach={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSend={vi.fn()}
        onInterrupt={vi.fn()}
        onDecide={vi.fn()}
        onSetMode={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    )
    expect(screen.getByText(CHAT_UI.proposalAccept)).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.proposalEditAccept)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CHAT_UI.approvalChoices.once })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CHAT_UI.approvalChoices.reject })).not.toBeInTheDocument()
  })

  it('todo / usage / compaction 仅在 catalog 公布对应能力时显示', () => {
    let state = createChatState({ deviceId: 'd-1', chatId: 'abc123def456', engine: 'claude', mode: 'default' })
    state = chatReducer(state, {
      type: 'event',
      seq: 1,
      event: { type: 'todo', items: [{ text: '跑全量测试', status: 'in_progress' }] },
    })
    state = chatReducer(state, {
      type: 'event',
      seq: 2,
      event: { type: 'usage', context: { usedTokens: 52000, limitTokens: 200000 } },
    })
    state = chatReducer(state, {
      type: 'event',
      seq: 3,
      event: { type: 'compaction', phase: 'completed', trigger: 'auto' },
    })

    const props = {
      state,
      connectionOpen: true,
      deviceOnline: true,
      synced: true,
      v3: true,
      catalogStatus: 'ready' as const,
      attachments: [],
      submittingApproval: null,
      onAttach: vi.fn(),
      onRemoveAttachment: vi.fn(),
      onSend: vi.fn(),
      onInterrupt: vi.fn(),
      onDecide: vi.fn(),
      onSetMode: vi.fn(),
      onOpenDiff: vi.fn(),
    }
    const emptyCatalog = {
      configRev: 1,
      features: [] as string[],
      commands: [],
      models: [{ id: 'claude-sonnet', label: 'Claude Sonnet', contextWindow: 200000 }],
      current: { model: 'claude-sonnet' },
      agents: [],
      skills: [],
      mcp: [],
    }
    const { container, rerender } = render(<ChatView {...props} catalog={emptyCatalog} />)
    expect(screen.queryByText(CHAT_UI.todoTitle(0, 1))).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: CHAT_UI.contextTitle })).not.toBeInTheDocument()
    expect(container.querySelector('.ccompact')).toBeNull()

    rerender(
      <ChatView
        {...props}
        catalog={{ ...emptyCatalog, features: ['todo', 'usage', 'compaction'] }}
      />,
    )
    expect(screen.getByText(CHAT_UI.todoTitle(0, 1))).toBeInTheDocument()
    expect(screen.getByRole('button', { name: CHAT_UI.contextTitle })).toBeInTheDocument()
    expect(container.querySelector('.ccompact')).not.toBeNull()
  })

  it('完整输出按块加载显示进度，取消后回到按钮', async () => {
    const load = vi.fn((_ref: ChatBlobRef, onProgress: (a: number, b: number) => void) => {
      onProgress(6, 12)
      return new Promise<string>(() => undefined)
    })
    render(<ToolBlobOutput blobRef={blobRef} load={load} />)
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.toolOutputFull }))
    expect(await screen.findByText(CHAT_UI.toolOutputLoading(50))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.toolOutputCancel }))
    expect(await screen.findByRole('button', { name: CHAT_UI.toolOutputFull })).toBeInTheDocument()
  })

  it('旧 host 限制态显示原型文案', () => {
    const state = createChatState({ deviceId: 'd-1', chatId: 'abc123def456', engine: 'claude' })
    render(
      <ChatView
        state={state}
        connectionOpen
        deviceOnline
        synced
        catalogStatus="host-unsupported"
        attachments={[]}
        submittingApproval={null}
        onAttach={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSend={vi.fn()}
        onInterrupt={vi.fn()}
        onDecide={vi.fn()}
        onSetMode={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    )
    expect(screen.getByText(CHAT_UI.catalogReopen)).toBeInTheDocument()
    expect(screen.queryByText(CHAT_UI.todoDone)).not.toBeInTheDocument()
  })
})
