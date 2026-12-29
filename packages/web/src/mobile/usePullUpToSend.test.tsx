import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MobileChatComposer, type MobileChatComposerProps } from './MobileChatComposer'
import { PULL_UP_TO_SEND_STORAGE_KEY, writePullUpToSendPref } from './mobileGesturePrefs'
import { MobileSettingsView } from './MobileSettingsView'

function touchAt(clientX: number, clientY: number): { clientX: number; clientY: number } {
  return { clientX, clientY }
}

function dispatchNativeTouchMove(el: HTMLElement, clientX: number, clientY: number): Event {
  const ev = new Event('touchmove', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'touches', { value: [touchAt(clientX, clientY)] })
  act(() => {
    el.dispatchEvent(ev)
  })
  return ev
}

function mockScrollMetrics(
  el: HTMLElement,
  metrics: { scrollHeight: number; clientHeight: number; scrollTop: number },
): void {
  Object.defineProperty(el, 'scrollHeight', { value: metrics.scrollHeight, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: metrics.clientHeight, configurable: true })
  Object.defineProperty(el, 'scrollTop', {
    value: metrics.scrollTop,
    writable: true,
    configurable: true,
  })
}

function renderComposer(overrides: Partial<MobileChatComposerProps> = {}) {
  const onSend = vi.fn(async () => true)
  const onAbort = vi.fn()
  const props: MobileChatComposerProps = {
    testIdPrefix: 'mobile-chat',
    draft: '你好，帮我查下日志',
    onDraftChange: vi.fn(),
    placeholder: '输入消息…',
    textareaAriaLabel: '输入消息',
    online: true,
    isRunning: false,
    canSteer: false,
    canQueue: false,
    images: [],
    onAddImages: vi.fn(),
    onRemoveImage: vi.fn(),
    onSend,
    onAbort,
    ...overrides,
  }
  const utils = render(<MobileChatComposer {...props} />)
  return { ...utils, onSend, onAbort }
}

describe('MobileChatComposer 上拉输入框直接发送手势', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
    delete window.__STARHIVE_ANDROID__
    vi.restoreAllMocks()
  })

  it('上拉超过阈值时跟手位移、越阈高亮并触发 medium 触感，松手发送并复位', () => {
    const haptic = vi.fn()
    window.__STARHIVE_ANDROID__ = { haptic } as unknown as typeof window.__STARHIVE_ANDROID__
    const { onSend } = renderComposer()

    const shell = screen.getByTestId('mobile-chat-composer-shell')
    const textarea = screen.getByTestId('mobile-chat-composer-input')
    expect(screen.getByTestId('mobile-chat-pull-send-handle')).toBeInTheDocument()

    // 1. 起手并上拉未达阈值（slop 8 + 30 < 56）
    fireEvent.touchStart(textarea, { touches: [touchAt(120, 700)] })
    const moveMid = dispatchNativeTouchMove(shell, 120, 662)
    expect(moveMid.defaultPrevented).toBe(true)

    const hint = screen.getByTestId('mobile-chat-pull-send-hint')
    expect(hint).toHaveTextContent('上拉发送')
    expect(hint).toHaveAttribute('data-pull-armed', 'false')
    expect(haptic).not.toHaveBeenCalled()

    // 2. 继续上拉越过 56px 阈值（700 -> 630, pullPx = 62）
    dispatchNativeTouchMove(shell, 120, 630)
    expect(hint).toHaveTextContent('松手发送')
    expect(hint).toHaveAttribute('data-pull-armed', 'true')
    expect(shell.className).toContain('is-pull-armed')
    expect(haptic).toHaveBeenCalledTimes(1)
    expect(haptic).toHaveBeenCalledWith('medium')

    // 3. 松手发送并弹性归位
    fireEvent.touchEnd(shell, { changedTouches: [touchAt(120, 630)] })
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith(undefined, expect.any(String))
    expect(screen.queryByTestId('mobile-chat-pull-send-hint')).toBeNull()
    expect(shell.style.transform).toBe('')
  })

  it('越阈后再往下拉回低于滞回阈值（< 46px）松手取消，不误发', () => {
    const { onSend } = renderComposer()
    const shell = screen.getByTestId('mobile-chat-composer-shell')
    const textarea = screen.getByTestId('mobile-chat-composer-input')

    fireEvent.touchStart(textarea, { touches: [touchAt(100, 700)] })
    dispatchNativeTouchMove(shell, 100, 625) // pullPx = 67 -> armed
    expect(screen.getByTestId('mobile-chat-pull-send-hint')).toHaveAttribute('data-pull-armed', 'true')

    // 下拉回原位附近（pullPx = 22 < 46 -> 取消武装）
    dispatchNativeTouchMove(shell, 100, 670)
    expect(screen.getByTestId('mobile-chat-pull-send-hint')).toHaveAttribute('data-pull-armed', 'false')

    fireEvent.touchEnd(shell, { changedTouches: [touchAt(100, 670)] })
    expect(onSend).not.toHaveBeenCalled()
    expect(screen.queryByTestId('mobile-chat-pull-send-hint')).toBeNull()
  })

  it('斜滑或横滑立即放弃手势，不误发', () => {
    const { onSend } = renderComposer()
    const shell = screen.getByTestId('mobile-chat-composer-shell')
    const textarea = screen.getByTestId('mobile-chat-composer-input')

    fireEvent.touchStart(textarea, { touches: [touchAt(100, 700)] })
    // 横向偏移 24px、纵向 12px，不满足纵向斜率 1.35
    dispatchNativeTouchMove(shell, 124, 688)
    dispatchNativeTouchMove(shell, 124, 600)
    fireEvent.touchEnd(shell, { changedTouches: [touchAt(124, 600)] })

    expect(screen.queryByTestId('mobile-chat-pull-send-hint')).toBeNull()
    expect(onSend).not.toHaveBeenCalled()
  })

  it.each([
    { label: '空内容', overrides: { draft: '   ' } },
    { label: '发送中', overrides: { sending: true } },
    { label: '离线态', overrides: { online: false } },
    { label: '运行中且不支持插话/排队', overrides: { isRunning: true, canSteer: false, canQueue: false } },
  ])('护栏拦截：$label 时禁用上拉发送且隐藏顶部抓手', ({ overrides }) => {
    const { onSend } = renderComposer(overrides)
    const shell = screen.getByTestId('mobile-chat-composer-shell')
    const textarea = screen.getByTestId('mobile-chat-composer-input')

    expect(shell).toHaveAttribute('data-pull-send-enabled', 'false')
    expect(screen.queryByTestId('mobile-chat-pull-send-handle')).toBeNull()

    fireEvent.touchStart(textarea, { touches: [touchAt(100, 700)] })
    dispatchNativeTouchMove(shell, 100, 600)
    fireEvent.touchEnd(shell, { changedTouches: [touchAt(100, 600)] })
    expect(onSend).not.toHaveBeenCalled()
  })

  it('存在文本框选区或从发送/附件按钮起手时不触发上拉发送', () => {
    const { onSend } = renderComposer()
    const shell = screen.getByTestId('mobile-chat-composer-shell')
    const textarea = screen.getByTestId('mobile-chat-composer-input') as HTMLTextAreaElement
    const attachBtn = screen.getByTestId('mobile-chat-attach-btn')

    // 1. textarea 存在选区
    textarea.setSelectionRange(0, 3)
    fireEvent.touchStart(textarea, { touches: [touchAt(100, 700)] })
    dispatchNativeTouchMove(shell, 100, 600)
    fireEvent.touchEnd(shell, { changedTouches: [touchAt(100, 600)] })
    expect(onSend).not.toHaveBeenCalled()

    // 2. 清除选区，但从附件按钮起手
    textarea.setSelectionRange(0, 0)
    fireEvent.touchStart(attachBtn, { touches: [touchAt(24, 700)] })
    dispatchNativeTouchMove(shell, 24, 600)
    fireEvent.touchEnd(shell, { changedTouches: [touchAt(24, 600)] })
    expect(onSend).not.toHaveBeenCalled()
  })

  it('AI 运行中优先走 steer（插话），仅支持排队时走 queue（排队）并展示对应文案', () => {
    // 1. 同时支持 steer + queue -> 优先 steer
    const steerCase = renderComposer({ isRunning: true, canSteer: true, canQueue: true })
    const shell1 = screen.getByTestId('mobile-chat-composer-shell')
    const ta1 = screen.getByTestId('mobile-chat-composer-input')

    fireEvent.touchStart(ta1, { touches: [touchAt(120, 700)] })
    dispatchNativeTouchMove(shell1, 120, 625)
    expect(screen.getByTestId('mobile-chat-pull-send-hint')).toHaveTextContent('松手插话')
    fireEvent.touchEnd(shell1, { changedTouches: [touchAt(120, 625)] })
    expect(steerCase.onSend).toHaveBeenCalledWith('steer', expect.any(String))

    cleanup()

    // 2. 仅支持 queue -> 走 queue
    const queueCase = renderComposer({ isRunning: true, canSteer: false, canQueue: true })
    const shell2 = screen.getByTestId('mobile-chat-composer-shell')
    const ta2 = screen.getByTestId('mobile-chat-composer-input')

    fireEvent.touchStart(ta2, { touches: [touchAt(120, 700)] })
    dispatchNativeTouchMove(shell2, 120, 625)
    expect(screen.getByTestId('mobile-chat-pull-send-hint')).toHaveTextContent('松手排队')
    fireEvent.touchEnd(shell2, { changedTouches: [touchAt(120, 625)] })
    expect(queueCase.onSend).toHaveBeenCalledWith('queue', expect.any(String))
  })

  it('长文本受 max-height 溢出滚动时：未滚底让步给原生滚动，滚到底后可续拉发送，顶部抓手随时直拉', () => {
    const { onSend } = renderComposer({ draft: 'line1\nline2\nline3\nline4\nline5\nline6\nline7' })
    const shell = screen.getByTestId('mobile-chat-composer-shell')
    const textarea = screen.getByTestId('mobile-chat-composer-input')
    const handle = screen.getByTestId('mobile-chat-pull-send-handle')

    // 模拟限高 84px（任意动态 max-height，零硬编码）且内容 240px，当前 scrollTop=20 未滚到底
    mockScrollMetrics(textarea, { scrollHeight: 240, clientHeight: 84, scrollTop: 20 })

    // 1. 在 textarea 内上滑 -> 让步给原生滚动，不触发发送
    fireEvent.touchStart(textarea, { touches: [touchAt(120, 700)] })
    dispatchNativeTouchMove(shell, 120, 600)
    fireEvent.touchEnd(shell, { changedTouches: [touchAt(120, 600)] })
    expect(onSend).not.toHaveBeenCalled()

    // 2. 仍在未滚底状态，直接按住顶部抓手上拉 -> 立即触发发送
    fireEvent.touchStart(handle, { touches: [touchAt(120, 640)] })
    dispatchNativeTouchMove(shell, 120, 560)
    expect(screen.getByTestId('mobile-chat-pull-send-hint')).toHaveTextContent('松手发送')
    fireEvent.touchEnd(shell, { changedTouches: [touchAt(120, 560)] })
    expect(onSend).toHaveBeenCalledTimes(1)

    // 3. 将 textarea 滚到底部（scrollTop = 156, 156 + 84 = 240），在 textarea 内继续上拉 -> 触发发送
    mockScrollMetrics(textarea, { scrollHeight: 240, clientHeight: 84, scrollTop: 156 })
    fireEvent.touchStart(textarea, { touches: [touchAt(120, 700)] })
    dispatchNativeTouchMove(shell, 120, 620)
    fireEvent.touchEnd(shell, { changedTouches: [touchAt(120, 620)] })
    expect(onSend).toHaveBeenCalledTimes(2)
  })

  it('设置页关闭「上拉输入框发送」开关后持久化并立即禁用手势与顶部抓手', () => {
    const onToast = vi.fn()
    const api = {
      getWorkspaceStatus: vi.fn().mockResolvedValue({
        workspaceId: 'ws_1',
        deviceId: 'dev-1',
        role: 'root',
        canWrite: true,
        isRoot: true,
        configEpoch: 1,
        memberCount: 1,
        revokedCount: 0,
        pendingJoinCount: 0,
        members: [],
        pendingRequests: [],
      }),
    } as never

    const { onSend } = renderComposer()
    render(
      <MobileSettingsView
        api={api}
        gatewayInfo={{ version: '0.189.2' } as never}
        canWrite
        now={Date.now()}
        onToast={onToast}
        onLogout={vi.fn()}
      />,
    )

    const toggle = screen.getByTestId('mobile-pull-up-send-toggle')
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('mobile-chat-pull-send-handle')).toBeInTheDocument()

    // 关闭开关
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(localStorage.getItem(PULL_UP_TO_SEND_STORAGE_KEY)).toBe('0')
    expect(onToast).toHaveBeenCalledWith('已关闭上拉输入框发送')
    expect(screen.queryByTestId('mobile-chat-pull-send-handle')).toBeNull()

    // 手势失效
    const shell = screen.getByTestId('mobile-chat-composer-shell')
    const textarea = screen.getByTestId('mobile-chat-composer-input')
    fireEvent.touchStart(textarea, { touches: [touchAt(120, 700)] })
    dispatchNativeTouchMove(shell, 120, 600)
    fireEvent.touchEnd(shell, { changedTouches: [touchAt(120, 600)] })
    expect(onSend).not.toHaveBeenCalled()

    // 重新开启恢复生效
    act(() => {
      writePullUpToSendPref(true)
    })
    expect(screen.getByTestId('mobile-chat-pull-send-handle')).toBeInTheDocument()
  })
})
