import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useHorizontalTabSwipe } from './useHorizontalTabSwipe'

type TabId = 'chat' | 'display'
const TABS: readonly TabId[] = ['chat', 'display']

interface HarnessProps {
  initialTab?: TabId
  disabled?: boolean
  onSwitch?: (next: TabId, prev: TabId) => void
  showModal?: boolean
  scrollableOverflow?: boolean
}

function SwipeHarness({
  initialTab = 'chat',
  disabled = false,
  onSwitch,
  showModal = false,
  scrollableOverflow = true,
}: HarnessProps): ReactNode {
  const [tab, setTab] = useState<TabId>(initialTab)
  const swipe = useHorizontalTabSwipe({
    tabs: TABS,
    activeTab: tab,
    onChangeTab: setTab,
    disabled,
    ...(onSwitch !== undefined ? { onSwitch } : {}),
  })

  return (
    <div data-testid="swipe-root" {...swipe.bind}>
      <div data-testid="active-tab">{tab}</div>
      <div data-testid="offset-x">{swipe.offsetX}</div>
      <div data-testid="dragging">{String(swipe.dragging)}</div>
      <div data-testid="enter-dir">{swipe.enterDirection ?? 'none'}</div>
      <div data-testid="plain-area">正文内容区</div>
      <div data-testid="edge-handle" {...swipe.edgeBackBind}>边缘返回把手</div>
      <div data-testid="ignore-box" data-swipe-ignore="true">
        <textarea data-testid="composer-input" aria-label="输入" />
      </div>
      <pre
        data-testid="code-block"
        style={{ overflowX: 'auto' }}
        ref={el => {
          if (!el) return
          Object.defineProperty(el, 'clientWidth', { configurable: true, value: 300 })
          Object.defineProperty(el, 'scrollWidth', {
            configurable: true,
            value: scrollableOverflow ? 600 : 300,
          })
        }}
      >
        <code data-testid="code-inner">const x = 1</code>
      </pre>
      {showModal ? (
        <div role="dialog" aria-modal="true" data-testid="modal-overlay">
          浮层
        </div>
      ) : null}
    </div>
  )
}

function touchPoint(clientX: number, clientY = 200) {
  return { clientX, clientY }
}

function performSwipe(
  el: HTMLElement,
  startX: number,
  endX: number,
  opts?: { startY?: number; endY?: number; durationMs?: number; steps?: number },
): void {
  const startY = opts?.startY ?? 200
  const endY = opts?.endY ?? startY
  const durationMs = opts?.durationMs ?? 250
  const steps = opts?.steps ?? 2

  fireEvent.touchStart(el, { touches: [touchPoint(startX, startY)] })
  for (let i = 1; i <= steps; i++) {
    vi.advanceTimersByTime(Math.round(durationMs / steps))
    const ratio = i / steps
    const x = startX + (endX - startX) * ratio
    const y = startY + (endY - startY) * ratio
    fireEvent.touchMove(el, { touches: [touchPoint(x, y)] })
  }
  fireEvent.touchEnd(el, { changedTouches: [touchPoint(endX, endY)] })
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('useHorizontalTabSwipe', () => {
  it.each([
    { name: '对话页左滑超过 64px 切至展示区', initial: 'chat' as TabId, startX: 260, endX: 160, durationMs: 300, expected: 'display' as TabId },
    { name: '展示区右滑超过 64px 切回对话页', initial: 'display' as TabId, startX: 120, endX: 220, durationMs: 300, expected: 'chat' as TabId },
    { name: '对话页右滑（越界方向）保持在对话页', initial: 'chat' as TabId, startX: 120, endX: 240, durationMs: 250, expected: 'chat' as TabId },
    { name: '展示区左滑（越界方向）保持在展示区', initial: 'display' as TabId, startX: 260, endX: 140, durationMs: 250, expected: 'display' as TabId },
    { name: '慢速短滑（45px / 300ms）未达门限不切换', initial: 'chat' as TabId, startX: 220, endX: 175, durationMs: 300, expected: 'chat' as TabId },
    { name: '快速轻拂（40px / 60ms, v≈0.67px/ms）触发切换', initial: 'chat' as TabId, startX: 220, endX: 180, durationMs: 60, expected: 'display' as TabId },
    { name: '极短位移（20px / 30ms）不触发轻拂切换', initial: 'chat' as TabId, startX: 220, endX: 200, durationMs: 30, expected: 'chat' as TabId },
  ])('$name', ({ initial, startX, endX, durationMs, expected }) => {
    render(<SwipeHarness initialTab={initial} />)
    performSwipe(screen.getByTestId('plain-area'), startX, endX, { durationMs })
    expect(screen.getByTestId('active-tab')).toHaveTextContent(expected)
  })

  it.each([
    { name: '左侧 28px 边缘热区（clientX=10）忽略', initial: 'display' as TabId, startX: 10, endX: 140, expected: 'display' as TabId },
    { name: '左侧边界内（clientX=27）忽略', initial: 'display' as TabId, startX: 27, endX: 150, expected: 'display' as TabId },
    { name: '右侧 28px 边缘热区（clientX=380）忽略', initial: 'chat' as TabId, startX: 380, endX: 240, expected: 'chat' as TabId },
    { name: '右侧边界内（clientX=363）忽略', initial: 'chat' as TabId, startX: 363, endX: 240, expected: 'chat' as TabId },
    { name: '安全区起点（clientX=28）允许右滑切换', initial: 'display' as TabId, startX: 28, endX: 140, expected: 'chat' as TabId },
    { name: '安全区起点（clientX=362）允许左滑切换', initial: 'chat' as TabId, startX: 362, endX: 250, expected: 'display' as TabId },
  ])('Android 边缘返回保护：$name', ({ initial, startX, endX, expected }) => {
    render(<SwipeHarness initialTab={initial} />)
    performSwipe(screen.getByTestId('plain-area'), startX, endX)
    expect(screen.getByTestId('active-tab')).toHaveTextContent(expected)
  })

  it('锁定水平后施加 0.22x 阻尼偏移（上限 ±36px），边界方向不偏移，松手归零并触发入场方向', () => {
    const onSwitch = vi.fn()
    render(<SwipeHarness initialTab="chat" onSwitch={onSwitch} />)
    const area = screen.getByTestId('plain-area')

    // 有效方向：左滑 100px -> -22px；左滑 300px -> 钳制 -36px
    fireEvent.touchStart(area, { touches: [touchPoint(300, 200)] })
    fireEvent.touchMove(area, { touches: [touchPoint(200, 200)] })
    expect(screen.getByTestId('dragging')).toHaveTextContent('true')
    expect(screen.getByTestId('offset-x')).toHaveTextContent('-22')

    fireEvent.touchMove(area, { touches: [touchPoint(0, 200)] })
    expect(screen.getByTestId('offset-x')).toHaveTextContent('-36')

    // 越界方向：拖回超过起点右侧 -> 偏移钳制为 0
    fireEvent.touchMove(area, { touches: [touchPoint(350, 200)] })
    expect(screen.getByTestId('offset-x')).toHaveTextContent('0')

    // 回到有效触发位置并松手
    fireEvent.touchMove(area, { touches: [touchPoint(210, 200)] })
    fireEvent.touchEnd(area, { changedTouches: [touchPoint(210, 200)] })

    expect(screen.getByTestId('active-tab')).toHaveTextContent('display')
    expect(screen.getByTestId('offset-x')).toHaveTextContent('0')
    expect(screen.getByTestId('dragging')).toHaveTextContent('false')
    expect(screen.getByTestId('enter-dir')).toHaveTextContent('from-right')
    expect(onSwitch).toHaveBeenCalledWith('display', 'chat')

    // 入场动效结束后自动清空
    act(() => {
      vi.advanceTimersByTime(250)
    })
    expect(screen.getByTestId('enter-dir')).toHaveTextContent('none')
  })

  it.each([
    { name: '纯纵向滚动锁轴不切换', startX: 200, endX: 192, startY: 300, endY: 160 },
    { name: '斜向滚动（|dx|=50, |dy|=45, 斜率 1.11 < 1.35）锁纵退出不切换', startX: 240, endX: 190, startY: 200, endY: 155 },
  ])('纵滑锁轴：$name', ({ startX, endX, startY, endY }) => {
    render(<SwipeHarness initialTab="chat" />)
    performSwipe(screen.getByTestId('plain-area'), startX, endX, { startY, endY })
    expect(screen.getByTestId('active-tab')).toHaveTextContent('chat')
  })

  it('锁定纵向后即使后续大幅横滑也不会误切', () => {
    render(<SwipeHarness initialTab="chat" />)
    const area = screen.getByTestId('plain-area')
    fireEvent.touchStart(area, { touches: [touchPoint(260, 200)] })
    fireEvent.touchMove(area, { touches: [touchPoint(255, 180)] }) // 锁纵
    fireEvent.touchMove(area, { touches: [touchPoint(100, 180)] }) // 后续大幅左滑
    fireEvent.touchEnd(area, { changedTouches: [touchPoint(100, 180)] })
    expect(screen.getByTestId('active-tab')).toHaveTextContent('chat')
  })

  it('内部可横滚祖先（scrollWidth > clientWidth + 1）让步，未溢出时允许滑切', () => {
    const { rerender } = render(<SwipeHarness initialTab="chat" scrollableOverflow />)
    performSwipe(screen.getByTestId('code-inner'), 260, 140)
    expect(screen.getByTestId('active-tab')).toHaveTextContent('chat')

    rerender(<SwipeHarness initialTab="chat" scrollableOverflow={false} />)
    performSwipe(screen.getByTestId('code-inner'), 260, 140)
    expect(screen.getByTestId('active-tab')).toHaveTextContent('display')
  })

  it('data-swipe-ignore="true" 区域（如输入栏）直接让步', () => {
    render(<SwipeHarness initialTab="chat" />)
    performSwipe(screen.getByTestId('composer-input'), 260, 120)
    expect(screen.getByTestId('active-tab')).toHaveTextContent('chat')
  })

  it('多指触摸、非空文本选区、disabled 及 aria-modal 浮层一律禁用', () => {
    // 1. 多指 touchstart / touchmove 中途加入第二指
    const { rerender } = render(<SwipeHarness initialTab="chat" />)
    const area = screen.getByTestId('plain-area')
    fireEvent.touchStart(area, { touches: [touchPoint(260), touchPoint(200)] })
    fireEvent.touchMove(area, { touches: [touchPoint(120), touchPoint(100)] })
    fireEvent.touchEnd(area, { changedTouches: [touchPoint(120)] })
    expect(screen.getByTestId('active-tab')).toHaveTextContent('chat')

    fireEvent.touchStart(area, { touches: [touchPoint(260)] })
    fireEvent.touchMove(area, { touches: [touchPoint(200)] })
    fireEvent.touchMove(area, { touches: [touchPoint(160), touchPoint(180)] })
    fireEvent.touchEnd(area, { changedTouches: [touchPoint(160)] })
    expect(screen.getByTestId('active-tab')).toHaveTextContent('chat')

    // 2. 非空文本选区
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => '选中文本',
    } as unknown as Selection)
    performSwipe(area, 260, 120)
    expect(screen.getByTestId('active-tab')).toHaveTextContent('chat')
    vi.restoreAllMocks()

    // 3. aria-modal 浮层开启
    rerender(<SwipeHarness initialTab="chat" showModal />)
    performSwipe(screen.getByTestId('plain-area'), 260, 120)
    expect(screen.getByTestId('active-tab')).toHaveTextContent('chat')

    // 4. disabled=true
    rerender(<SwipeHarness initialTab="chat" disabled />)
    performSwipe(screen.getByTestId('plain-area'), 260, 120)
    expect(screen.getByTestId('active-tab')).toHaveTextContent('chat')
  })

  it('滑切成功时自动 blur 当前聚焦的输入元素以收起软键盘', () => {
    render(<SwipeHarness initialTab="chat" />)
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement
    input.focus()
    expect(document.activeElement).toBe(input)

    // 在正文区左滑切换
    performSwipe(screen.getByTestId('plain-area'), 260, 130)
    expect(screen.getByTestId('active-tab')).toHaveTextContent('display')
    expect(document.activeElement).not.toBe(input)
  })

  it('P2-10: 边缘返回把手鼠标拖拽中卸载组件时自动清理 window mousemove/mouseup 监听', () => {
    const onSwitch = vi.fn()
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const { unmount } = render(<SwipeHarness initialTab="display" onSwitch={onSwitch} />)

    fireEvent.mouseDown(screen.getByTestId('edge-handle'), { button: 0, clientX: 8, clientY: 200 })
    const moveAdded = addSpy.mock.calls.filter(([type]) => type === 'mousemove')
    const upAdded = addSpy.mock.calls.filter(([type]) => type === 'mouseup')
    expect(moveAdded).toHaveLength(1)
    expect(upAdded).toHaveLength(1)

    // 拖拽途中直接卸载组件（未触发 mouseup）
    unmount()

    expect(removeSpy).toHaveBeenCalledWith('mousemove', moveAdded[0]![1])
    expect(removeSpy).toHaveBeenCalledWith('mouseup', upAdded[0]![1])

    // 卸载后再派发 mousemove / mouseup 不应触发回调
    fireEvent.mouseMove(window, { clientX: 200, clientY: 200 })
    fireEvent.mouseUp(window, { clientX: 200, clientY: 200 })
    expect(onSwitch).not.toHaveBeenCalled()
  })
})
