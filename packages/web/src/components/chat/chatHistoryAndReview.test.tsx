import type { ChatCatalogResponse, ChatStreamEvent } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { chatReducer, createChatState } from '../../state/chatStore'
import { CatalogSheet } from './CatalogSheet'
import { ChatComposer } from './ChatComposer'
import { featureSet as features, makeChatViewProps, makeComposerProps } from './chatTestHarness'
import { ChatView } from './ChatView'
import { PlanCard } from './PlanCard'
import { TaskReviewSummaryCard } from './TaskReviewSummaryCard'

const catalog: ChatCatalogResponse = {
  configRev: 1,
  features: [
    'planReview',
    'fork',
    'rewindFiles',
    'revert',
    'compact',
    'export',
    'mcpStatus',
    'mcpControl',
    'subagents',
    'childHistory',
    'queue',
    'queueCancel',
    'steer',
  ],
  commands: [],
  models: [{ id: 'group/main', label: 'main', contextWindow: 200000 }],
  current: { model: 'group/main', mode: 'plan' },
  agents: [],
  skills: [],
  mcp: [
    { name: 'github', state: 'connected', tools: 4 },
    { name: 'db', state: 'failed', error: 'spawn failed' },
    { name: 'local', state: 'disabled' },
  ],
}

const planEvent: Extract<ChatStreamEvent, { type: 'approval_req' }> = {
  type: 'approval_req',
  requestId: 'plan-1',
  kind: 'plan',
  tool: 'ExitPlanMode',
  summary: '计划待审阅',
  choices: ['once', 'reject'],
  plan: {
    text: '1. 修改 session.ts\n2. 补充单元测试',
    path: '/tmp/plans/fix.md',
    editable: true,
    ref: {
      blobId: 'b-plan',
      bytes: 64,
      sha256: 'a'.repeat(64),
      mime: 'text/markdown',
    },
  },
}

describe('chat.v3 第三批：计划审阅卡 PlanCard', () => {
  it('自动加载冻结计划 blob，支持切换执行方式、编辑后批准与要求修改', async () => {
    const loadBlob = vi.fn(async () => '1. 修改 session.ts\n2. 补充完整测试')
    const onDecide = vi.fn()
    render(
      <PlanCard
        request={planEvent}
        disabled={false}
        loadBlob={loadBlob}
        onDecide={onDecide}
      />,
    )
    await waitFor(() => expect(loadBlob).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/补充完整测试/)).toBeInTheDocument()

    // 切换批准后的执行模式为 default（执行时逐项询问）
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planExecMenu }))
    fireEvent.click(screen.getByRole('menuitem', { name: CHAT_UI.planExecDefault }))
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planApprove }))
    expect(onDecide).toHaveBeenCalledWith({
      decision: 'once',
      nextMode: 'default',
    })

    // 编辑后批准
    onDecide.mockClear()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planEditApprove }))
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '1. 修改后计划正文' },
    })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planSaveAndApprove }))
    expect(onDecide).toHaveBeenCalledWith({
      decision: 'once',
      nextMode: 'default',
      edited: { proposalId: 'plan', text: '1. 修改后计划正文' },
    })

    // 要求修改
    onDecide.mockClear()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.proposalCancel }))
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planRevise }))
    fireEvent.change(screen.getByPlaceholderText(CHAT_UI.planRevisePlaceholder), {
      target: { value: '请补充并发场景' },
    })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planReviseSend }))
    expect(onDecide).toHaveBeenCalledWith({
      decision: 'reject',
      message: '请补充并发场景',
    })
  })

  it('手动 loadFullManually 在组件卸载时中断进行中的请求', async () => {
    let manualSignal: AbortSignal | undefined
    let resolveManual: ((text: string) => void) | undefined
    const loadBlob = vi
      .fn()
      .mockRejectedValueOnce(new Error('first load failed'))
      .mockImplementationOnce(
        (_ref, _onProgress, signal?: AbortSignal) =>
          new Promise<string>(resolve => {
            manualSignal = signal
            resolveManual = resolve
          }),
      )
    const { unmount } = render(
      <PlanCard request={planEvent} disabled={false} loadBlob={loadBlob} onDecide={vi.fn()} />,
    )
    expect(await screen.findByText(CHAT_UI.toolOutputFailed)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planLoadFull }))
    expect(loadBlob).toHaveBeenCalledTimes(2)
    expect(manualSignal?.aborted).toBe(false)
    unmount()
    expect(manualSignal?.aborted).toBe(true)
    resolveManual?.('stale plan')
    await Promise.resolve()
  })

  it('PlanCard 执行模式菜单接入 FloatingMenu 支持 Esc 与外部点击关闭，TaskReviewSummaryCard 展示 Diff 规模摘要', () => {
    render(
      <>
        <PlanCard request={planEvent} disabled={false} onDecide={vi.fn()} />
        <TaskReviewSummaryCard
          baseBranch="main"
          mergeCheck={{ isAncestor: false, hasCommits: true, dirtyFiles: 2, unpushedCommits: 1, headSha: 'abc123' }}
          diffStat={{ files: 4, additions: 58, deletions: 12 }}
          merged={false}
          canLocalMerge
          hasPendingChanges={false}
          disabled={false}
          onOpenLocalMerge={vi.fn()}
          onArchive={vi.fn()}
          onDismiss={vi.fn()}
        />
      </>,
    )

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planExecMenu }))
    expect(screen.getByRole('menu', { name: CHAT_UI.planExecMenu })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: CHAT_UI.planExecMenu })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.planExecMenu }))
    expect(screen.getByRole('menu', { name: CHAT_UI.planExecMenu })).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu', { name: CHAT_UI.planExecMenu })).toBeNull()

    expect(screen.getByTestId('task-review-diff-summary')).toHaveTextContent('4 个文件 +58 / -12')
  })
})

describe('chat.v3 第三批：消息操作菜单、暂存回退横幅与子会话下钻', () => {
  it('按消息 actions 与 catalog.features 渲染分叉/回退，回退需二次确认并带 Bash 提示', () => {
    const onUserAction = vi.fn()
    const onRevertClear = vi.fn()
    let state = createChatState({
      deviceId: 'd-1',
      chatId: 'abc123def456',
      engine: 'agy',
      mode: 'default',
    })
    state = chatReducer(state, {
      type: 'event',
      seq: 1,
      event: {
        type: 'message',
        message: {
          id: 'u-1',
          role: 'user',
          text: '修复登录竞态',
          at: '2026-11-22T00:00:00.000Z',
          actions: ['fork', 'rewindFiles', 'forkAndRewind'],
        },
      },
    })
    state = chatReducer(state, {
      type: 'event',
      seq: 2,
      event: {
        type: 'revert_state',
        staged: true,
        version: 2,
        messageId: 'u-1',
        files: ['src/session.ts'],
      },
    })

    render(
      <ChatView
        {...makeChatViewProps(state, {
          v3: true,
          catalog,
          catalogStatus: 'ready',
          onUserAction,
          onRevertClear,
        })}
      />,
    )

    // 暂存回退横幅与恢复按钮
    expect(screen.getByText(CHAT_UI.revertBanner(1))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.revertRestore }))
    expect(onRevertClear).toHaveBeenCalledTimes(1)

    // 打开用户消息操作菜单
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.msgActions }))
    expect(screen.getByText(CHAT_UI.msgBashWarn)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(CHAT_UI.msgRewindFiles) }))

    // 二次确认视图
    expect(screen.getByText(CHAT_UI.msgConfirmRewind)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.msgConfirmYes }))
    expect(onUserAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u-1', text: '修复登录竞态' }),
      'rewindFiles',
    )
  })

  it('compaction completed 后清除旧消息的锚点 actions，并支持子会话只读进入与返回', () => {
    const onOpenChildSession = vi.fn()
    const onCloseChildSession = vi.fn()
    let state = createChatState({
      deviceId: 'd-1',
      chatId: 'abc123def456',
      engine: 'codex',
      mode: 'auto',
    })
    state = chatReducer(state, {
      type: 'event',
      seq: 1,
      event: {
        type: 'message',
        message: {
          id: 'u-1',
          role: 'user',
          text: '旧消息',
          at: '2026-11-22T00:00:00.000Z',
          actions: ['fork', 'revert'],
        },
      },
    })
    state = chatReducer(state, {
      type: 'event',
      seq: 2,
      event: {
        type: 'compaction',
        phase: 'completed',
        trigger: 'manual',
      },
    })
    const userAfterCompact = state.items.find(item => item.kind === 'user')
    expect(userAfterCompact?.kind === 'user' ? userAfterCompact.actions : undefined).toBeUndefined()

    state = chatReducer(state, {
      type: 'event',
      seq: 3,
      event: {
        type: 'tool_call',
        id: 'tool-sub',
        name: 'subagent',
        status: 'succeeded',
        summary: '子代理：查代码',
        kind: 'task',
        childRef: 'ses_child_1',
      },
    })

    const baseProps = makeChatViewProps(state, {
      v3: true,
      catalog,
      catalogStatus: 'ready',
      onOpenChildSession,
      onCloseChildSession,
    })
    const { rerender } = render(<ChatView {...baseProps} />)
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.childEnter }))
    expect(onOpenChildSession).toHaveBeenCalledWith('ses_child_1', '子代理：查代码')

    rerender(
      <ChatView
        {...baseProps}
        childView={{
          childRef: 'ses_child_1',
          title: '子代理：查代码',
          items: [{ kind: 'assistant', id: 'ca-1', text: '子会话结论', draft: false }],
          loading: false,
        }}
      />,
    )
    expect(screen.getByText(CHAT_UI.childBanner('子代理：查代码'))).toBeInTheDocument()
    expect(screen.getByPlaceholderText(CHAT_UI.childReadonlyPlaceholder)).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.childBack }))
    expect(onCloseChildSession).toHaveBeenCalledTimes(1)
  })

  it('已关闭对话在 catalog 不可用时仍保留带 childRef 子代理卡片的查看详情入口', () => {
    const onOpenChildSession = vi.fn()
    let state = createChatState({
      deviceId: 'dev-1',
      chatId: 'chat-closed',
      engine: 'agy',
      summary: {
        chatId: 'chat-closed',
        engine: 'agy',
        cwd: '/repo',
        mode: 'bypassPermissions',
        turnState: 'idle',
        pendingApprovals: 0,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-02T00:00:00Z',
        closedAt: '2026-12-02T00:00:00Z',
        lastSeq: 1,
      },
    })
    state = chatReducer(state, {
      type: 'event',
      seq: 1,
      event: {
        type: 'tool_call',
        id: 'call_m7',
        name: 'invoke_subagent',
        status: 'succeeded',
        summary: '委派子任务 M7 Reviewer',
        kind: 'task',
        detail: { description: 'M7 Reviewer', subagentType: 'phase-reviewer' },
        childRef: '5b4557f0-8a71-4deb-814d-a5032c8319cf',
      },
    })

    render(
      <ChatView
        {...makeChatViewProps(state, {
          v3: false,
          catalog: null,
          catalogStatus: 'device-unsupported',
          onOpenChildSession,
          onCloseChildSession: vi.fn(),
        })}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.childEnter }))
    expect(onOpenChildSession).toHaveBeenCalledWith(
      '5b4557f0-8a71-4deb-814d-a5032c8319cf',
      'phase-reviewer：M7 Reviewer',
    )
  })
})

describe('chat.v3 第三批：排队项 replace、主动压缩、MCP 控制与改动导出抽屉', () => {
  it('排队项支持行内编辑（replace）与主动上下文压缩', async () => {
    const onQueueEdit = vi.fn(async () => true)
    const onCompact = vi.fn()
    render(
      <ChatComposer
        {...makeComposerProps(catalog, {
          engine: 'codex',
          mode: 'auto',
          modes: ['read-only', 'auto', 'full-access'],
          busy: true,
          features: features('queue', 'queueCancel', 'steer', 'compact', 'usage'),
          usage: {
            turn: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
            context: { usedTokens: 120000, limitTokens: 200000 },
          },
          queue: [
            {
              clientMessageId: 'q-1',
              preview: '原排队内容',
              delivery: 'queue',
              state: 'queued',
              version: 1,
              actions: ['cancel', 'steer', 'replace'],
            },
          ],
          onQueueEdit,
          onCompact,
        })}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueEdit }))
    const editInput = screen.getByRole('textbox', { name: CHAT_UI.queueEdit })
    fireEvent.change(editInput, { target: { value: '替换后的排队内容' } })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueEditSave }))
    await waitFor(() =>
      expect(onQueueEdit).toHaveBeenCalledWith('q-1', 1, 'replace', '替换后的排队内容'),
    )

    // 打开 ContextRing 并点击「立即压缩」
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.contextTitle }))
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.contextCompact }))
    expect(onCompact).toHaveBeenCalledTimes(1)
  })

  it('CatalogSheet 支持 MCP 启停/重连与改动对比/会话导出', () => {
    const onMcpAction = vi.fn()
    const onChangesScope = vi.fn()
    const onExport = vi.fn()
    const { rerender } = render(
      <CatalogSheet
        kind="mcp"
        catalog={catalog}
        features={features('mcpStatus', 'mcpControl', 'export')}
        onMcpAction={onMcpAction}
        onClose={vi.fn()}
      />,
    )

    fireEvent.click(screen.getAllByRole('button', { name: CHAT_UI.mcpDisconnect })[0]!)
    expect(onMcpAction).toHaveBeenCalledWith('toggle', 'github', false)
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.mcpReconnect }))
    expect(onMcpAction).toHaveBeenCalledWith('reconnect', 'db')
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.mcpConnect }))
    expect(onMcpAction).toHaveBeenCalledWith('toggle', 'local', true)

    rerender(
      <CatalogSheet
        kind="changes"
        catalog={catalog}
        features={features('mcpStatus', 'mcpControl', 'export')}
        changesScope="chat"
        changesDiff={{
          patch: '@@ -1 +1 @@\n-old\n+new',
          added: 1,
          removed: 1,
          loading: false,
        }}
        onChangesScope={onChangesScope}
        onExport={onExport}
        onClose={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.changesScopeTurn }))
    expect(onChangesScope).toHaveBeenCalledWith('turn')
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.exportMarkdown }))
    expect(onExport).toHaveBeenCalledWith('markdown')
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.exportJson }))
    expect(onExport).toHaveBeenCalledWith('json')
  })
})
