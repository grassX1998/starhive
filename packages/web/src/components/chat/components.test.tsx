import type { ChatApprovalDecision, ChatEvent } from '@starhive/protocol'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { createChatState } from '../../state/chatStore'
import { ApprovalBar } from './ApprovalBar'
import { ChatComposer } from './ChatComposer'
import { ChatView } from './ChatView'
import { MarkdownView } from './MarkdownView'
import { MessageList } from './MessageList'

const request: Extract<ChatEvent, { type: 'approval_req' }> = {
  type: 'approval_req',
  requestId: 'host1234-1',
  kind: 'command',
  tool: 'Bash',
  summary: 'Claude 想在 starhive 中运行测试命令',
  command: 'pnpm test',
  choices: ['once', 'reject'],
}

describe('MarkdownView', () => {
  it('渲染 GFM 表格与代码块，但不渲染原始 HTML', () => {
    const { container } = render(
      <MarkdownView
        text={'| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```ts\nconst x = 1\n```\n\n<b>不该加粗</b>\n<div>块级 HTML</div>'}
      />,
    )
    expect(container.querySelector('table')).not.toBeNull()
    expect(container.querySelector('pre code')?.textContent).toContain('const x = 1')
    // 原始 HTML 标签不生成元素（内容按纯文本处理），不会被注入执行。
    expect(container.querySelector('b')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
  })
})

describe('ApprovalBar', () => {
  it('只按 choices 显示实际提供的选项', () => {
    render(
      <ApprovalBar
        approvals={[{ request, status: 'pending' }]}
        disabled={false}
        onDecide={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: CHAT_UI.approvalChoices.once })).toBeEnabled()
    expect(screen.getByRole('button', { name: CHAT_UI.approvalChoices.reject })).toBeEnabled()
    expect(screen.queryByRole('button', { name: CHAT_UI.approvalChoices.session })).toBeNull()
  })

  it('断线时保持可见但所有按钮禁用', () => {
    render(
      <ApprovalBar
        approvals={[{ request, status: 'pending' }]}
        disabled
        onDecide={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: CHAT_UI.approvalChoices.once })).toBeDisabled()
    expect(screen.getByText(CHAT_UI.approvalOffline)).toBeInTheDocument()
  })

  it('已失效显示「已失效」而不是拒绝', () => {
    render(
      <ApprovalBar
        approvals={[]}
        expired={{ request, status: 'expired' }}
        disabled={false}
        onDecide={vi.fn()}
      />,
    )
    expect(screen.getByText(CHAT_UI.approvalExpiredHint)).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.approvalExpired)).toBeInTheDocument()
  })

  it('点击决策回传 requestId 与 choice', () => {
    const onDecide = vi.fn<(requestId: string, decision: ChatApprovalDecision) => void>()
    render(
      <ApprovalBar approvals={[{ request, status: 'pending' }]} disabled={false} onDecide={onDecide} />,
    )
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.approvalChoices.once }))
    expect(onDecide).toHaveBeenCalledWith('host1234-1', 'once')
  })
})

describe('ChatComposer', () => {
  function renderComposer(overrides: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
    const props = {
      engine: 'claude' as const,
      mode: 'bypassPermissions' as const,
      modes: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] as const,
      busy: false,
      connectionOpen: true,
      deviceOnline: true,
      attachments: [],
      onAttach: vi.fn(),
      onRemoveAttachment: vi.fn(),
      onSend: vi.fn(),
      onInterrupt: vi.fn(),
      onSetMode: vi.fn(),
      ...overrides,
    }
    render(<ChatComposer {...props} />)
    return props
  }

  it('Enter 发送、Shift+Enter 换行', () => {
    const props = renderComposer()
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '你好' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(props.onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(props.onSend).toHaveBeenCalledWith('你好')
    expect((input as HTMLTextAreaElement).value).toBe('')
  })

  it('模式选择按引擎列出原生模式', () => {
    const props = renderComposer({ engine: 'codex', mode: 'full-access', modes: ['read-only', 'auto', 'full-access'] })
    const select = screen.getByRole('combobox', { name: CHAT_UI.modeLabel })
    expect(select).toHaveValue('full-access')
    expect(screen.getByRole('option', { name: '只读' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: '自动' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: '完全访问' })).toBeInTheDocument()
    fireEvent.change(select, { target: { value: 'auto' } })
    expect(props.onSetMode).toHaveBeenCalledWith('auto')
  })

  it('生成中显示停止按钮，模式选择禁用', () => {
    const props = renderComposer({ busy: true })
    expect(screen.getByRole('combobox', { name: CHAT_UI.modeLabel })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.stop }))
    expect(props.onInterrupt).toHaveBeenCalled()
  })

  it('断线时输入与发送禁用', () => {
    renderComposer({ connectionOpen: false })
    expect(screen.getByRole('textbox')).toBeDisabled()
    expect(screen.getByRole('button', { name: CHAT_UI.send })).toBeDisabled()
  })
})

describe('ChatView / MessageList', () => {
  it('断线时显示断线条，审批条仍可见但按钮禁用', () => {
    const state = createChatState({ deviceId: 'd-1', chatId: 'abc123def456', engine: 'claude', mode: 'plan' })
    state.approvals = [{ request, status: 'pending' }]
    render(
      <ChatView
        state={state}
        connectionOpen={false}
        deviceOnline
        synced={false}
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
    expect(screen.getByText(CHAT_UI.reconnectBar)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: CHAT_UI.approvalChoices.once })).toBeDisabled()
  })

  it('用户卡片显示引用芯片，工具卡默认折叠单行', () => {
    render(
      <MessageList
        items={[
          {
            kind: 'user',
            id: 'user-1',
            text: '看一下',
            attachments: [{ kind: 'selection', path: '/r/a.ts', startLine: 2, endLine: 4, text: 'x' }],
          },
          {
            kind: 'tool',
            id: 'tool-1',
            toolId: 'toolu_1',
            name: 'Bash',
            status: 'succeeded',
            summary: '运行命令 pnpm test',
            input: 'pnpm test',
            output: 'ok',
          },
        ]}
      />,
    )
    expect(screen.getByText('看一下')).toBeInTheDocument()
    expect(screen.getByText('a.ts · L2–4')).toBeInTheDocument()
    expect(screen.getByText('运行命令 pnpm test')).toBeInTheDocument()
    expect(screen.queryByText('pnpm test')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /运行命令 pnpm test/ }))
    expect(screen.getByText('pnpm test')).toBeInTheDocument()
  })
})
