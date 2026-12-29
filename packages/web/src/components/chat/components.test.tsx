import type { ChatApprovalDecision, ChatEvent } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { chatReducer, createChatState } from '../../state/chatStore'
import { ApprovalBar } from './ApprovalBar'
import { ChatComposer } from './ChatComposer'
import { CodeBlock } from './CodeBlock'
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

  it('Antigravity 审批只给「允许一次 / 拒绝」：没有 session 选项时按钮正常排列与回传', () => {
    const onDecide = vi.fn<(requestId: string, decision: ChatApprovalDecision) => void>()
    const agyRequest: Extract<ChatEvent, { type: 'approval_req' }> = {
      type: 'approval_req',
      requestId: 'agy-perm-7',
      kind: 'file',
      tool: 'edit',
      summary: 'Antigravity 想修改 src/App.tsx',
      target: 'src/App.tsx',
      choices: ['once', 'reject'],
    }
    const { container } = render(
      <ApprovalBar approvals={[{ request: agyRequest, status: 'pending' }]} disabled={false} onDecide={onDecide} />,
    )
    const buttons = container.querySelectorAll('.capprove-actions button')
    expect([...buttons].map(button => button.textContent)).toEqual([
      CHAT_UI.approvalChoices.once,
      CHAT_UI.approvalChoices.reject,
    ])
    expect(screen.queryByRole('button', { name: CHAT_UI.approvalChoices.session })).toBeNull()
    expect(screen.getByText('src/App.tsx')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.approvalChoices.reject }))
    expect(onDecide).toHaveBeenCalledWith('agy-perm-7', 'reject')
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

  it('根据命令内容分级高危/中危：高危禁用 Y/A 快捷放行仅保留 N 拒绝，中危支持 Y/A/N（输入框内不误触发）', () => {
    const onDecide = vi.fn<(requestId: string, decision: ChatApprovalDecision) => void>()
    const dangerReq: Extract<ChatEvent, { type: 'approval_req' }> = {
      type: 'approval_req',
      requestId: 'danger-1',
      kind: 'command',
      tool: 'bash',
      summary: '执行危险清理命令',
      command: 'rm -rf /tmp/demo',
      choices: ['once', 'session', 'reject'],
    }
    const { container, rerender } = render(
      <>
        <input aria-label="draft-input" />
        <ApprovalBar approvals={[{ request: dangerReq, status: 'pending' }]} disabled={false} onDecide={onDecide} />
      </>,
    )
    expect(container.querySelector('.capprove')?.getAttribute('data-risk')).toBe('high')
    expect(screen.getByText('高风险')).toBeInTheDocument()

    // 输入框聚焦时不触发快捷键
    const input = screen.getByLabelText('draft-input')
    fireEvent.keyDown(input, { code: 'KeyN' })
    expect(onDecide).not.toHaveBeenCalled()

    // 高风险禁用 Y / A 单键放行，仅 N 拒绝生效
    fireEvent.keyDown(window, { code: 'KeyY' })
    fireEvent.keyDown(window, { code: 'KeyA' })
    fireEvent.keyDown(window, { code: 'KeyN' })
    expect(onDecide.mock.calls).toEqual([['danger-1', 'reject']])

    // 中风险正常支持 Y / A / N
    onDecide.mockClear()
    const mediumReq: Extract<ChatEvent, { type: 'approval_req' }> = {
      type: 'approval_req',
      requestId: 'med-1',
      kind: 'command',
      tool: 'bash',
      summary: '运行测试',
      command: 'pnpm test',
      choices: ['once', 'session', 'reject'],
    }
    rerender(
      <>
        <input aria-label="draft-input" />
        <ApprovalBar approvals={[{ request: mediumReq, status: 'pending' }]} disabled={false} onDecide={onDecide} />
      </>,
    )
    fireEvent.keyDown(window, { code: 'KeyY' })
    fireEvent.keyDown(window, { code: 'KeyA' })
    fireEvent.keyDown(window, { code: 'KeyN' })
    expect(onDecide.mock.calls).toEqual([
      ['med-1', 'once'],
      ['med-1', 'session'],
      ['med-1', 'reject'],
    ])
  })

  const mediumAllChoicesReq: Extract<ChatEvent, { type: 'approval_req' }> = {
    type: 'approval_req',
    requestId: 'guard-1',
    kind: 'command',
    tool: 'bash',
    summary: '运行单元测试',
    command: 'pnpm test',
    choices: ['once', 'session', 'reject'],
  }

  it.each([
    ['display: none 祖先（保活隐藏工作区）', { style: { display: 'none' as const } }],
    ['visibility: hidden 祖先', { style: { visibility: 'hidden' as const } }],
    ['opacity: 0 祖先', { style: { opacity: '0' } }],
    ['hidden 属性祖先', { hidden: true }],
    ['aria-hidden="true" 祖先', { 'aria-hidden': 'true' as const }],
  ])('容器位于 %s 中时不响应 Y/A/N，恢复可见后正常生效', (_label, wrapperProps) => {
    const onDecide = vi.fn<(requestId: string, decision: ChatApprovalDecision) => void>()
    const { rerender } = render(
      <div {...wrapperProps}>
        <ApprovalBar approvals={[{ request: mediumAllChoicesReq, status: 'pending' }]} disabled={false} onDecide={onDecide} />
      </div>,
    )
    fireEvent.keyDown(window, { code: 'KeyY' })
    fireEvent.keyDown(window, { code: 'KeyA' })
    fireEvent.keyDown(window, { code: 'KeyN' })
    expect(onDecide).not.toHaveBeenCalled()

    rerender(
      <div>
        <ApprovalBar approvals={[{ request: mediumAllChoicesReq, status: 'pending' }]} disabled={false} onDecide={onDecide} />
      </div>,
    )
    fireEvent.keyDown(window, { code: 'KeyY' })
    expect(onDecide).toHaveBeenCalledWith('guard-1', 'once')
  })

  it('原生 checkVisibility 返回 false 或真实布局引擎下零几何尺寸时拦截快捷键', () => {
    const onDecide = vi.fn<(requestId: string, decision: ChatApprovalDecision) => void>()
    const { container } = render(
      <ApprovalBar approvals={[{ request: mediumAllChoicesReq, status: 'pending' }]} disabled={false} onDecide={onDecide} />,
    )
    const bar = container.querySelector<HTMLDivElement>('.capprove')
    expect(bar).not.toBeNull()

    const checkVisibility = vi.fn(() => false)
    Object.defineProperty(bar, 'checkVisibility', { configurable: true, value: checkVisibility })
    fireEvent.keyDown(window, { code: 'KeyY' })
    expect(checkVisibility).toHaveBeenCalledWith({ checkOpacity: true, checkVisibilityCSS: true })
    expect(onDecide).not.toHaveBeenCalled()

    checkVisibility.mockReturnValue(true)
    const rootRectSpy = vi
      .spyOn(document.documentElement, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 1280, 720))
    try {
      // jsdom 中未覆写 getClientRects 时长度为 0，真实布局引擎分支应拦截
      fireEvent.keyDown(window, { code: 'KeyA' })
      expect(onDecide).not.toHaveBeenCalled()
    } finally {
      rootRectSpy.mockRestore()
    }
  })

  it('可见模态框打开或事件已被 defaultPrevented 消费时拦截快捷键，隐藏模态框不误伤', () => {
    const onDecide = vi.fn<(requestId: string, decision: ChatApprovalDecision) => void>()
    const { rerender } = render(
      <>
        <ApprovalBar approvals={[{ request: mediumAllChoicesReq, status: 'pending' }]} disabled={false} onDecide={onDecide} />
        <div role="dialog" aria-modal="true">
          前景弹窗
        </div>
      </>,
    )
    fireEvent.keyDown(window, { code: 'KeyY' })
    fireEvent.keyDown(window, { code: 'KeyA' })
    fireEvent.keyDown(window, { code: 'KeyN' })
    expect(onDecide).not.toHaveBeenCalled()

    // 隐藏态模态框不应阻断当前可见 ApprovalBar
    rerender(
      <>
        <ApprovalBar approvals={[{ request: mediumAllChoicesReq, status: 'pending' }]} disabled={false} onDecide={onDecide} />
        <div role="dialog" aria-modal="true" style={{ display: 'none' }}>
          隐藏弹窗
        </div>
      </>,
    )
    const consumedEvent = new KeyboardEvent('keydown', { code: 'KeyY', cancelable: true })
    consumedEvent.preventDefault()
    window.dispatchEvent(consumedEvent)
    expect(onDecide).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { code: 'KeyN' })
    expect(onDecide).toHaveBeenCalledWith('guard-1', 'reject')
  })
})

describe('ChatComposer', () => {
  function renderComposer(overrides: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
    const props = {
      engine: 'agy' as const,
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

  it('Antigravity 的三个原生模式显示人话文案', () => {
    const props = renderComposer({ engine: 'agy', mode: 'default', modes: ['default', 'accept-edits', 'plan'] })
    const btn = screen.getByRole('button', { name: CHAT_UI.modeLabel })
    expect(btn).toHaveTextContent('默认（逐项确认）')
    fireEvent.click(btn)
    expect(screen.getByRole('menuitemradio', { name: /默认（逐项确认）/ })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: /自动接受编辑/ })).toBeInTheDocument()
    const planItem = screen.getByRole('menuitemradio', { name: /规划/ })
    expect(planItem).toBeInTheDocument()
    fireEvent.click(planItem)
    expect(props.onSetMode).toHaveBeenCalledWith('plan')
  })

  it('模式选择按引擎列出原生模式', () => {
    const props = renderComposer({ engine: 'codex', mode: 'full-access', modes: ['read-only', 'auto', 'full-access'] })
    const btn = screen.getByRole('button', { name: CHAT_UI.modeLabel })
    expect(btn).toHaveTextContent('完全访问')
    fireEvent.click(btn)
    expect(screen.getByRole('menuitemradio', { name: /只读/ })).toBeInTheDocument()
    const autoItem = screen.getByRole('menuitemradio', { name: /自动/ })
    expect(autoItem).toBeInTheDocument()
    expect(screen.getByRole('menuitemradio', { name: /完全访问/ })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(autoItem)
    expect(props.onSetMode).toHaveBeenCalledWith('auto')
  })

  it('生成中显示停止按钮，模式选择禁用', () => {
    const props = renderComposer({ busy: true })
    expect(screen.getByRole('button', { name: CHAT_UI.modeLabel })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.stop }))
    expect(props.onInterrupt).toHaveBeenCalled()
  })

  it('断线时输入与发送禁用', () => {
    renderComposer({ connectionOpen: false })
    expect(screen.getByRole('textbox')).toBeDisabled()
    expect(screen.getByRole('button', { name: CHAT_UI.send })).toBeDisabled()
  })

  function clipboard(files: File[], text = ''): Partial<DataTransfer> {
    return {
      getData: (type: string) => (type === 'text/plain' ? text : ''),
      items: files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file })) as unknown as DataTransferItemList,
      files: files as unknown as FileList,
    }
  }

  it('粘贴图片交给 onPasteImages 并阻止默认粘贴；带纯文本时按文本粘贴', () => {
    const onPasteImages = vi.fn()
    renderComposer({ onPasteImages, images: [] })
    const input = screen.getByRole('textbox')
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' })

    const imagePaste = fireEvent.paste(input, { clipboardData: clipboard([png]) })
    expect(imagePaste).toBe(false)
    expect(onPasteImages).toHaveBeenCalledWith([png])

    onPasteImages.mockClear()
    const textPaste = fireEvent.paste(input, { clipboardData: clipboard([png], '表格文字') })
    expect(textPaste).toBe(true)
    expect(onPasteImages).not.toHaveBeenCalled()
  })

  it('已上传图片可单独发送；上传中禁止发送；可移除图片', () => {
    const onRemoveImage = vi.fn()
    const uploading = renderComposer({
      images: [{ id: 'img-1', name: 'a.png', status: 'uploading' }],
      onRemoveImage,
    })
    expect(screen.getByRole('button', { name: CHAT_UI.send })).toBeDisabled()
    expect(screen.getByRole('status', { name: CHAT_UI.imageUploading })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.removeImage }))
    expect(onRemoveImage).toHaveBeenCalledWith('img-1')
    expect(uploading.onSend).not.toHaveBeenCalled()
  })

  it('只有已上传图片、没有文字时也能发送（发送空文本）', () => {
    const props = renderComposer({
      images: [
        {
          id: 'img-1',
          name: 'a.png',
          status: 'ready',
          attachment: { kind: 'image', path: '/h/a.png', mimeType: 'image/png' },
        },
      ],
    })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.send }))
    expect(props.onSend).toHaveBeenCalledWith('')
  })

  it('带 draftKey 时草稿在卸载重挂后保留，发送后清空', () => {
    window.localStorage.clear()
    const draftKey = 'd-1:chat-draft-1'
    const baseProps = {
      engine: 'agy' as const,
      mode: 'bypassPermissions' as const,
      modes: ['default', 'acceptEdits', 'plan', 'bypassPermissions'] as const,
      busy: false,
      connectionOpen: true,
      deviceOnline: true,
      attachments: [],
      draftKey,
      onAttach: vi.fn(),
      onRemoveAttachment: vi.fn(),
      onSend: vi.fn(),
      onInterrupt: vi.fn(),
      onSetMode: vi.fn(),
    }
    const first = render(<ChatComposer {...baseProps} />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '未发送的草稿' } })
    first.unmount()

    render(<ChatComposer {...baseProps} />)
    const restored = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(restored.value).toBe('未发送的草稿')

    fireEvent.keyDown(restored, { key: 'Enter' })
    expect(baseProps.onSend).toHaveBeenCalledWith('未发送的草稿')
    expect(restored.value).toBe('')
  })
})

describe('ChatView / MessageList', () => {
  it('断线时显示断线条，审批条仍可见但按钮禁用', () => {
    const state = createChatState({ deviceId: 'd-1', chatId: 'abc123def456', engine: 'agy', mode: 'plan' })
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

  it('用户消息里的图片按路径加载缩略图，纯图片消息不渲染空气泡', async () => {
    const loadImage = vi.fn().mockResolvedValue('blob:preview-1')
    const { container } = render(
      <MessageList
        loadImage={loadImage}
        items={[
          {
            kind: 'user',
            id: 'user-1',
            text: '',
            attachments: [{ kind: 'image', path: '/h/.cache/a.png', mimeType: 'image/png' }],
          },
        ]}
      />,
    )
    expect(loadImage).toHaveBeenCalledWith('/h/.cache/a.png', 'image/png')
    expect(await screen.findByRole('img', { name: 'a.png' })).toHaveAttribute('src', 'blob:preview-1')
    expect(container.querySelector('.cbubble')).toBeNull()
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

  it('长对话默认窗口化只渲染最新的若干条，往上滚动或点击可渐进加载更早记录', () => {
    const state = createChatState({ deviceId: 'd-1', chatId: 'long-chat', engine: 'agy', mode: 'default' })
    state.items = Array.from({ length: 65 }, (_, index) => ({
      kind: 'user' as const,
      id: `u-${index}`,
      text: `消息编号-${index}`,
    }))
    render(
      <ChatView
        state={state}
        connectionOpen
        deviceOnline
        synced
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
    // 初次打开渲染最新 40 条（25..64）。
    expect(screen.getByText('消息编号-64')).toBeInTheDocument()
    expect(screen.getByText('消息编号-25')).toBeInTheDocument()
    expect(screen.queryByText('消息编号-24')).toBeNull()
    expect(screen.queryByText('消息编号-0')).toBeNull()

    // 第一批渐进加载 20 条（看到 5..64，0..4 仍待加载）。
    fireEvent.click(screen.getByRole('button', { name: /加载更早的记录/ }))
    expect(screen.getByText('消息编号-5')).toBeInTheDocument()
    expect(screen.queryByText('消息编号-4')).toBeNull()

    // 第二批加载完剩余全部历史记录。
    fireEvent.click(screen.getByRole('button', { name: /加载更早的记录/ }))
    expect(screen.getByText('消息编号-0')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /加载更早的记录/ })).toBeNull()
  })

  it('往上滚动到顶部附近自动触发服务端更早历史分页加载（hasMoreHistory）', () => {
    const state = createChatState({ deviceId: 'd-1', chatId: 'scroll-chat', engine: 'agy', mode: 'default' })
    state.items = Array.from({ length: 8 }, (_, index) => ({
      kind: 'user' as const,
      id: `u-${index}`,
      text: `滚动消息-${index}`,
    }))
    const onLoadOlderHistory = vi.fn()
    const { container } = render(
      <ChatView
        state={state}
        connectionOpen
        deviceOnline
        synced
        hasMoreHistory
        onLoadOlderHistory={onLoadOlderHistory}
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
    expect(screen.getByRole('button', { name: /加载更早的记录/ })).toBeInTheDocument()

    const scroller = container.querySelector('.cscroll') as HTMLElement
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { value: 1400, configurable: true })
    Object.defineProperty(scroller, 'scrollTop', { value: 40, writable: true, configurable: true })
    fireEvent.scroll(scroller)

    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1)
  })

  it('batch-events 合并连续 text_delta 与同 blockId reasoning_delta 并保持最新 seq', () => {
    const initial = createChatState({ deviceId: 'd-1', chatId: 'batch-1', engine: 'agy', mode: 'default' })
    const next = chatReducer(initial, {
      type: 'batch-events',
      events: [
        { seq: 1, event: { type: 'reasoning_delta', text: '先', blockId: 'b1' } },
        { seq: 2, event: { type: 'reasoning_delta', text: '分析', blockId: 'b1' } },
        { seq: 3, event: { type: 'text_delta', text: '你' } },
        { seq: 4, event: { type: 'text_delta', text: '好，世界' } },
      ],
    })
    expect(next.lastSeq).toBe(4)
    expect(next.items).toHaveLength(2)
    expect(next.items[0]).toMatchObject({ kind: 'reasoning', text: '先分析', blockId: 'b1' })
    expect(next.items[1]).toMatchObject({ kind: 'assistant', text: '你好，世界' })
  })

  it('usage 事件分两次推送 context 与 turn 时合并保留上下文用量，不被后者清零', () => {
    let state = createChatState({ deviceId: 'd-1', chatId: 'usage-1', engine: 'agy', mode: 'default' })
    state = chatReducer(state, {
      type: 'event',
      seq: 1,
      event: {
        type: 'usage',
        context: { usedTokens: 497000, limitTokens: 1048576 },
        model: 'gemini-4-neon-high',
      },
    })
    state = chatReducer(state, {
      type: 'event',
      seq: 2,
      event: {
        type: 'usage',
        turn: { inputTokens: 2000, outputTokens: 150, totalTokens: 497000 },
        model: 'gemini-4-neon-high',
      },
    })
    expect(state.usage).toEqual({
      context: { usedTokens: 497000, limitTokens: 1048576 },
      turn: { inputTokens: 2000, outputTokens: 150, totalTokens: 497000 },
      model: 'gemini-4-neon-high',
    })
  })

  it('CodeBlock 支持 C#（csharp / c# / cs）与 C++（cpp / c++ / hpp）代码高亮', async () => {
    const cs = render(<CodeBlock language="c#" code={'public class App { int x = 1; }\n'} />)
    expect(cs.container.querySelector('.ccode-lang')).toHaveTextContent('csharp')
    await waitFor(() => expect(cs.container.querySelector('code.hljs .hljs-keyword')).toBeTruthy())
    cs.unmount()

    const cpp = render(<CodeBlock language="c++" code={'#include <vector>\nint main() { return 0; }\n'} />)
    expect(cpp.container.querySelector('.ccode-lang')).toHaveTextContent('cpp')
    await waitFor(() => expect(cpp.container.querySelector('code.hljs .hljs-keyword')).toBeTruthy())
  })

  it('每条用户与助手消息均展示上次更新相对时间，且流式增量与定稿均正确维护时间戳', () => {
    vi.useFakeTimers()
    try {
      const baseMs = Date.parse('2026-11-25T12:00:00.000Z')
      vi.setSystemTime(baseMs)

      let state = createChatState({ deviceId: 'd-1', chatId: 'time-chat', engine: 'agy', mode: 'default' })
      state = chatReducer(state, {
        type: 'event',
        seq: 1,
        event: {
          type: 'message',
          message: {
            id: 'u1',
            role: 'user',
            text: '查一下状态',
            at: new Date(baseMs - 90_000).toISOString(),
          },
        },
      })
      state = chatReducer(state, {
        type: 'event',
        seq: 2,
        at: new Date(baseMs - 12_000).toISOString(),
        event: { type: 'text_delta', text: '正在整理…' },
      })

      const { rerender } = render(<MessageList items={state.items} />)
      expect(screen.getByText('1 分钟前')).toBeInTheDocument()
      expect(screen.getByText('12 秒前')).toBeInTheDocument()

      // 定稿 message 到达后采用服务端 message.at，并在时间推进后自动更新展示。
      state = chatReducer(state, {
        type: 'event',
        seq: 3,
        event: {
          type: 'message',
          message: {
            id: 'a1',
            role: 'assistant',
            text: '状态正常。',
            at: new Date(baseMs - 3_600_000 * 2).toISOString(),
          },
        },
      })
      rerender(<MessageList items={state.items} />)
      expect(screen.getByText('2 小时前')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('空白助手消息既不入流也不渲染孤立时间戳，且不打断工具聚合', () => {
    let state = createChatState({ deviceId: 'd-1', chatId: 'empty-asst', engine: 'agy', mode: 'default' })
    state = chatReducer(state, {
      type: 'event',
      seq: 1,
      event: {
        type: 'message',
        message: { id: 'a-blank', role: 'assistant', text: '  \n\n ', at: '2026-11-25T12:00:00.000Z' },
      },
    })
    expect(state.items).toHaveLength(0)

    const { container } = render(
      <MessageList
        v3
        items={[
          { kind: 'tool', id: 't1', toolId: 't1', name: 'Read', status: 'succeeded', summary: '读取 a.ts' },
          { kind: 'assistant', id: 'a-empty', text: '   ', at: '2026-11-25T12:00:00.000Z', draft: false },
          { kind: 'tool', id: 't2', toolId: 't2', name: 'Read', status: 'succeeded', summary: '读取 b.ts' },
        ]}
      />,
    )
    expect(container.querySelectorAll('time.cmsg-time')).toHaveLength(0)
    expect(screen.getByText('读取 2 个文件')).toBeInTheDocument()
  })

  it.each(['opencode', 'omo'] as const)(
    '已下线引擎（%s）历史对话保持只读可浏览，隐藏输入区并展示下线提示',
    retiredEngine => {
      const state = createChatState({
        deviceId: 'd-1',
        chatId: `retired-${retiredEngine}`,
        engine: 'codex',
        mode: 'auto',
        summary: {
          chatId: `retired-${retiredEngine}`,
          engine: 'codex',
          retiredEngine,
          cwd: '/repo/starhive',
          mode: 'auto',
          title: `历史 ${retiredEngine} 会话`,
          turnState: 'idle',
          pendingApprovals: 0,
          createdAt: '2026-11-25T10:00:00.000Z',
          updatedAt: '2026-11-25T11:00:00.000Z',
          lastSeq: 2,
        },
      })
      state.items = [
        { kind: 'user', id: 'u-1', text: '请排查构建失败原因' },
        { kind: 'assistant', id: 'a-1', text: '已定位到依赖版本冲突。', draft: false },
      ]

      const { container } = render(
        <ChatView
          state={state}
          connectionOpen
          deviceOnline
          synced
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

      expect(screen.getByText('请排查构建失败原因')).toBeInTheDocument()
      expect(screen.getByText('已定位到依赖版本冲突。')).toBeInTheDocument()
      expect(container.querySelector('textarea')).toBeNull()
      expect(screen.queryByRole('button', { name: CHAT_UI.send })).toBeNull()
      const notice = screen.getByRole('status')
      expect(notice.textContent).toContain('已下线')
      expect(notice.textContent).toContain(retiredEngine)
    },
  )
})
