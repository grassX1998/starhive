import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../copy'
import { MobileChatComposer, resolveMobileComposerPlaceholder } from './MobileChatComposer'

afterEach(() => {
  cleanup()
})

function renderComposer(
  overrides: Partial<Parameters<typeof MobileChatComposer>[0]> = {},
): ReturnType<typeof render> {
  return render(
    <MobileChatComposer
      testIdPrefix="mobile-bot"
      draft=""
      onDraftChange={vi.fn()}
      placeholder="向 Alpha 助手 发送指令…"
      textareaAriaLabel="Bot 对话输入框"
      online
      canWrite
      isRunning={false}
      canSteer
      canQueue
      images={[]}
      onAddImages={vi.fn()}
      onRemoveImage={vi.fn()}
      onSend={vi.fn(async () => true)}
      onAbort={vi.fn()}
      {...overrides}
    />,
  )
}

describe('MobileChatComposer 运行中插话/排队引导提示', () => {
  it.each([
    {
      name: '运行中支持插话与排队',
      online: true,
      canWrite: true,
      isRunning: true,
      canSteer: true,
      canQueue: true,
      placeholder: '向 Alpha 助手 发送指令…',
      expected: '运行中，输入后可插话或排队…',
    },
    {
      name: '运行中仅支持插话',
      online: true,
      canWrite: true,
      isRunning: true,
      canSteer: true,
      canQueue: false,
      placeholder: '给 Agent 发送指令…',
      expected: '运行中，输入后可插话…',
    },
    {
      name: '运行中仅支持排队',
      online: true,
      canWrite: true,
      isRunning: true,
      canSteer: false,
      canQueue: true,
      placeholder: '给 Agent 发送指令…',
      expected: '运行中，输入后可排队…',
    },
    {
      name: '运行中不支持队列时保留自定义 placeholder',
      online: true,
      canWrite: true,
      isRunning: true,
      canSteer: false,
      canQueue: false,
      placeholder: '向 Alpha 助手 发送指令…',
      expected: '向 Alpha 助手 发送指令…',
    },
    {
      name: '空闲态保留自定义 placeholder',
      online: true,
      canWrite: true,
      isRunning: false,
      canSteer: true,
      canQueue: true,
      placeholder: '向 Alpha 助手 发送指令…',
      expected: '向 Alpha 助手 发送指令…',
    },
    {
      name: '离线态保留离线 placeholder',
      online: false,
      canWrite: true,
      isRunning: true,
      canSteer: true,
      canQueue: true,
      placeholder: '宿主离线，可先编写草稿…',
      expected: '宿主离线，可先编写草稿…',
    },
    {
      name: '无写权限时保留原 placeholder',
      online: true,
      canWrite: false,
      isRunning: true,
      canSteer: true,
      canQueue: true,
      placeholder: '向 Alpha 助手 发送指令…',
      expected: '向 Alpha 助手 发送指令…',
    },
  ])('$name', ({ online, canWrite, isRunning, canSteer, canQueue, placeholder, expected }) => {
    expect(
      resolveMobileComposerPlaceholder({
        placeholder,
        online,
        canWrite,
        isRunning,
        canSteer,
        canQueue,
      }),
    ).toBe(expected)

    renderComposer({ online, canWrite, isRunning, canSteer, canQueue, placeholder })
    const input = screen.getByTestId('mobile-bot-composer-input')
    expect(input).toHaveAttribute('placeholder', expected)
    expect(input).toHaveAttribute('aria-label', 'Bot 对话输入框')
  })

  it('运行中空输入显示引导提示与停止按钮，输入非空文本后切换为双行插话/排队/SVG停止钮', () => {
    const { rerender } = renderComposer({
      testIdPrefix: 'mobile-bot',
      draft: '',
      isRunning: true,
      canSteer: true,
      canQueue: true,
    })

    const input = screen.getByTestId('mobile-bot-composer-input')
    expect(input).toHaveAttribute('placeholder', '运行中，输入后可插话或排队…')
    expect(screen.getByTestId('mobile-bot-stop-btn')).toHaveTextContent('停止')
    expect(screen.queryByTestId('mobile-bot-steer-btn')).toBeNull()
    expect(screen.getByTestId('mobile-bot-composer-shell')).not.toHaveClass('is-running-split')

    rerender(
      <MobileChatComposer
        testIdPrefix="mobile-bot"
        draft="先查一下日志"
        onDraftChange={vi.fn()}
        placeholder="向 Alpha 助手 发送指令…"
        textareaAriaLabel="Bot 对话输入框"
        online
        canWrite
        isRunning
        canSteer
        canQueue
        images={[]}
        onAddImages={vi.fn()}
        onRemoveImage={vi.fn()}
        onSend={vi.fn(async () => true)}
        onAbort={vi.fn()}
      />,
    )

    expect(screen.getByTestId('mobile-bot-steer-btn')).toHaveTextContent(CHAT_UI.sendSteer)
    expect(screen.getByTestId('mobile-bot-queue-btn')).toHaveTextContent(CHAT_UI.sendQueue)
    const stopBtn = screen.getByTestId('mobile-bot-stop-icon-btn')
    expect(stopBtn).toHaveAttribute('aria-label', '停止')
    expect(stopBtn.querySelector('svg')).not.toBeNull()
    expect(screen.getByTestId('mobile-bot-composer-shell')).toHaveClass('is-running-split')
  })

  it('图标按钮均渲染线性 SVG 且不包含原生 Emoji，空闲发送钮随内容状态切换可用态', () => {
    const { rerender } = renderComposer({ testIdPrefix: 'mobile-bot', draft: '', isRunning: false })
    const attachBtn = screen.getByTestId('mobile-bot-attach-btn')
    const sendBtn = screen.getByTestId('mobile-bot-send-btn')
    expect(attachBtn.querySelector('svg')).not.toBeNull()
    expect(attachBtn.textContent).toBe('')
    expect(sendBtn.querySelector('svg')).not.toBeNull()
    expect(sendBtn).toHaveAttribute('aria-label', '发送')
    expect(sendBtn).toBeDisabled()

    rerender(
      <MobileChatComposer
        testIdPrefix="mobile-bot"
        draft="你好"
        onDraftChange={vi.fn()}
        placeholder="向 Alpha 助手 发送指令…"
        textareaAriaLabel="Bot 对话输入框"
        online
        canWrite
        isRunning={false}
        canSteer
        canQueue
        images={[]}
        onAddImages={vi.fn()}
        onRemoveImage={vi.fn()}
        onSend={vi.fn(async () => true)}
        onAbort={vi.fn()}
      />,
    )
    expect(screen.getByTestId('mobile-bot-send-btn')).not.toBeDisabled()
    expect(screen.getByTestId('mobile-bot-send-btn')).toHaveClass('is-ready')
  })
})
