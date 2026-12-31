import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState, type ReactNode } from 'react'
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

function TrackSwipeHarness({
  initialTab = 'chat',
  onRender,
}: {
  initialTab?: TabId
  onRender?: () => void
}): ReactNode {
  onRender?.()
  const [tab, setTab] = useState<TabId>(initialTab)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const swipe = useHorizontalTabSwipe({
    tabs: TABS,
    activeTab: tab,
    onChangeTab: setTab,
    trackMode: true,
    viewportRef,
    trackRef,
    edgeGuardPx: 0,
    rightEdgeGuardPx: 24,
  })

  return (
    <div
      ref={el => {
        viewportRef.current = el
        if (el) Object.defineProperty(el, 'clientWidth', { configurable: true, value: 338 })
      }}
      data-testid="track-viewport"
      {...swipe.bind}
    >
      <div
        ref={trackRef}
        data-testid="track-el"
        style={{ transform: swipe.trackTransform }}
      />
      <div
        ref={swipe.edgeHandleRef}
        data-testid="track-edge-handle"
        {...swipe.edgeBackBind}
      />
      <div data-testid="track-active-tab">{tab}</div>
      <div data-testid="track-drag-dir">{swipe.dragDirection ?? 'none'}</div>
    </div>
  )
}

describe('useHorizontalTabSwipe trackMode 跟手与性能契约', () => {
  it('锁轴重锚 lockX 消除起手突跳，且拖拽期间 20 次 touchmove 零 React 重渲染并直写 DOM transform', () => {
    const rafStub = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation(cb => {
        cb(performance.now())
        return 1
      })
    const onRender = vi.fn()
    render(<TrackSwipeHarness initialTab="chat" onRender={onRender} />)
    const viewport = screen.getByTestId('track-viewport')
    const track = screen.getByTestId('track-el')

    fireEvent.touchStart(viewport, { touches: [touchPoint(260, 200)] })
    // 跨过 6px 死区锁轴瞬间，lockX = 252，首帧视觉偏移为 0px（无突跳）
    fireEvent.touchMove(viewport, { touches: [touchPoint(252, 200)] })
    expect(track.style.transform).toMatch(/^translate3d\(0px, 0(?:px)?, 0(?:px)?\)$/)
    expect(screen.getByTestId('track-drag-dir')).toHaveTextContent('left')

    const rendersAfterLock = onRender.mock.calls.length
    for (let i = 1; i <= 20; i++) {
      vi.advanceTimersByTime(8)
      fireEvent.touchMove(viewport, { touches: [touchPoint(252 - i * 4, 200)] })
    }
    // 20 帧拖拽期间零额外 React 重渲染，DOM transform 1:1 实时跟手
    expect(onRender.mock.calls.length).toBe(rendersAfterLock)
    expect(track.style.transform).toMatch(/^translate3d\(-80px, 0(?:px)?, 0(?:px)?\)$/)

    fireEvent.touchEnd(viewport, { changedTouches: [touchPoint(172, 200)] })
    rafStub.mockRestore()
  })

  it.each([
    { name: '40° 斜滑（dx=-12, dy=10）成功锁水平轴并可切换', lockX: 248, lockY: 210, endX: 110, expected: 'display' as TabId },
    { name: '陡纵滑（dx=-6, dy=18）仍判垂直轴退出不切换', lockX: 254, lockY: 218, endX: 110, expected: 'chat' as TabId },
  ])('斜滑容错：$name', ({ lockX, lockY, endX, expected }) => {
    render(<TrackSwipeHarness initialTab="chat" />)
    const viewport = screen.getByTestId('track-viewport')
    fireEvent.touchStart(viewport, { touches: [touchPoint(260, 200)] })
    vi.advanceTimersByTime(16)
    fireEvent.touchMove(viewport, { touches: [touchPoint(lockX, lockY)] })
    vi.advanceTimersByTime(40)
    fireEvent.touchMove(viewport, { touches: [touchPoint(endX, lockY)] })
    fireEvent.touchEnd(viewport, { changedTouches: [touchPoint(endX, lockY)] })
    expect(screen.getByTestId('track-active-tab')).toHaveTextContent(expected)
  })

  it('末段 80ms 瞬时速度窗口：按住停顿 300ms 后短快拂可切换，拖过阈值后反向拉回则取消切换', () => {
    // 1. 按住停顿 300ms 后 50ms 内轻拂 36px（vEnd = 0.72 px/ms >= 0.32）→ 成功切换
    render(<TrackSwipeHarness initialTab="chat" />)
    const viewport = screen.getByTestId('track-viewport')
    fireEvent.touchStart(viewport, { touches: [touchPoint(260, 200)] })
    vi.advanceTimersByTime(16)
    fireEvent.touchMove(viewport, { touches: [touchPoint(252, 200)] }) // lockX=252
    vi.advanceTimersByTime(300) // 按住停顿
    fireEvent.touchMove(viewport, { touches: [touchPoint(252, 200)] })
    vi.advanceTimersByTime(50)
    fireEvent.touchMove(viewport, { touches: [touchPoint(216, 200)] }) // visualDx=-36, vEnd=-0.72
    fireEvent.touchEnd(viewport, { changedTouches: [touchPoint(216, 200)] })
    expect(screen.getByTestId('track-active-tab')).toHaveTextContent('display')

    // 2. 在 display 页右滑 125px（已超 30%≈101px），但松手前 40ms 反向左拉 24px（vEnd=-0.6）→ 取消切换回弹
    fireEvent.touchStart(viewport, { touches: [touchPoint(80, 200)] })
    vi.advanceTimersByTime(16)
    fireEvent.touchMove(viewport, { touches: [touchPoint(88, 200)] }) // lockX=88
    vi.advanceTimersByTime(120)
    fireEvent.touchMove(viewport, { touches: [touchPoint(213, 200)] }) // visualDx=+125
    vi.advanceTimersByTime(40)
    fireEvent.touchMove(viewport, { touches: [touchPoint(189, 200)] }) // 反向左拉 24px
    fireEvent.touchEnd(viewport, { changedTouches: [touchPoint(189, 200)] })
    expect(screen.getByTestId('track-active-tab')).toHaveTextContent('display')
  })

  it('原生非 passive touchmove 锁水平轴后调用 preventDefault，首槽右滑施加非线性橡皮筋阻尼，把手右滑即刻跟手', () => {
    const rafStub = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation(cb => {
        cb(performance.now())
        return 1
      })
    render(<TrackSwipeHarness initialTab="chat" />)
    const viewport = screen.getByTestId('track-viewport')
    const track = screen.getByTestId('track-el')

    fireEvent.touchStart(viewport, { touches: [touchPoint(120, 200)] })
    // 死区内不阻止默认行为
    const undecidedEv = new Event('touchmove', { bubbles: true, cancelable: true })
    Object.defineProperty(undecidedEv, 'touches', { value: [touchPoint(122, 200)] })
    act(() => {
      viewport.dispatchEvent(undecidedEv)
    })
    expect(undecidedEv.defaultPrevented).toBe(false)

    // 锁水平轴后调用 preventDefault，并验证首槽右滑橡皮筋非线性阻尼（< 0.28 * 338 ≈ 94.6px）
    const lockEv = new Event('touchmove', { bubbles: true, cancelable: true })
    Object.defineProperty(lockEv, 'touches', { value: [touchPoint(128, 200)] })
    act(() => {
      viewport.dispatchEvent(lockEv)
    })
    expect(lockEv.defaultPrevented).toBe(true)

    fireEvent.touchMove(viewport, { touches: [touchPoint(328, 200)] }) // visualDx=+200
    const match = /translate3d\(([\d.-]+)px/.exec(track.style.transform)
    expect(match).not.toBeNull()
    const rubberPx = Number(match![1])
    expect(rubberPx).toBeGreaterThan(20)
    expect(rubberPx).toBeLessThan(95)
    fireEvent.touchEnd(viewport, { changedTouches: [touchPoint(328, 200)] })

    // 切到 display 后测试槽 2 左侧把手原生非 passive 跟手右滑切回 chat
    fireEvent.touchStart(viewport, { touches: [touchPoint(260, 200)] })
    fireEvent.touchMove(viewport, { touches: [touchPoint(252, 200)] })
    vi.advanceTimersByTime(60)
    fireEvent.touchMove(viewport, { touches: [touchPoint(120, 200)] })
    fireEvent.touchEnd(viewport, { changedTouches: [touchPoint(120, 200)] })
    expect(screen.getByTestId('track-active-tab')).toHaveTextContent('display')

    const handle = screen.getByTestId('track-edge-handle')
    fireEvent.touchStart(handle, { touches: [touchPoint(60, 200)] })
    const handleMoveEv = new Event('touchmove', { bubbles: true, cancelable: true })
    Object.defineProperty(handleMoveEv, 'touches', { value: [touchPoint(190, 200)] })
    act(() => {
      handle.dispatchEvent(handleMoveEv)
    })
    expect(handleMoveEv.defaultPrevented).toBe(true)
    fireEvent.touchEnd(handle, { changedTouches: [touchPoint(190, 200)] })
    expect(screen.getByTestId('track-active-tab')).toHaveTextContent('chat')

    rafStub.mockRestore()
  })

  it('方向感知 shouldYieldHorizontalSwipe：横滚容器 scrollLeft > 1 时右滑让步，scrollLeft === 0 时右滑允许切回', () => {
    function ScrollableTrackHarness({ initialScrollLeft }: { initialScrollLeft: number }): ReactNode {
      const [tab, setTab] = useState<TabId>('display')
      const viewportRef = useRef<HTMLDivElement | null>(null)
      const trackRef = useRef<HTMLDivElement | null>(null)
      const swipe = useHorizontalTabSwipe({
        tabs: TABS,
        activeTab: tab,
        onChangeTab: setTab,
        trackMode: true,
        viewportRef,
        trackRef,
        edgeGuardPx: 0,
        rightEdgeGuardPx: 24,
      })
      return (
        <div
          ref={el => {
            viewportRef.current = el
            if (el) Object.defineProperty(el, 'clientWidth', { configurable: true, value: 338 })
          }}
          data-testid="scroll-viewport"
          {...swipe.bind}
        >
          <div ref={trackRef} style={{ transform: swipe.trackTransform }} />
          <div
            data-testid="scroll-strip"
            style={{ overflowX: 'auto' }}
            ref={el => {
              if (!el) return
              Object.defineProperty(el, 'clientWidth', { configurable: true, value: 200 })
              Object.defineProperty(el, 'scrollWidth', { configurable: true, value: 500 })
              Object.defineProperty(el, 'scrollLeft', { configurable: true, writable: true, value: initialScrollLeft })
            }}
          >
            <span data-testid="scroll-child">chip</span>
          </div>
          <div data-testid="scroll-active-tab">{tab}</div>
        </div>
      )
    }

    const { rerender } = render(<ScrollableTrackHarness initialScrollLeft={40} />)
    performSwipe(screen.getByTestId('scroll-child'), 100, 260, { durationMs: 120, steps: 4 })
    expect(screen.getByTestId('scroll-active-tab')).toHaveTextContent('display')

    rerender(<ScrollableTrackHarness initialScrollLeft={0} />)
    performSwipe(screen.getByTestId('scroll-child'), 100, 260, { durationMs: 120, steps: 4 })
    expect(screen.getByTestId('scroll-active-tab')).toHaveTextContent('chat')
  })

  it('externalSwipe 驱动器：1:1 跟手位移、data-swipe-source="iframe" 生命周期、反向拉回取消与快滑切页', () => {
    const rafStub = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation(cb => {
        cb(performance.now())
        return 1
      })
    let driverRef: ReturnType<typeof useHorizontalTabSwipe>['externalSwipe'] | null = null

    function ExternalHarness(): ReactNode {
      const [tab, setTab] = useState<TabId>('display')
      const viewportRef = useRef<HTMLDivElement | null>(null)
      const trackRef = useRef<HTMLDivElement | null>(null)
      const swipe = useHorizontalTabSwipe({
        tabs: TABS,
        activeTab: tab,
        onChangeTab: setTab,
        trackMode: true,
        viewportRef,
        trackRef,
        edgeGuardPx: 0,
      })
      driverRef = swipe.externalSwipe
      return (
        <div
          ref={el => {
            viewportRef.current = el
            if (el) Object.defineProperty(el, 'clientWidth', { configurable: true, value: 338 })
          }}
          data-testid="ext-viewport"
        >
          <div ref={trackRef} data-testid="ext-track" style={{ transform: swipe.trackTransform }} />
          <div data-testid="ext-tab">{tab}</div>
        </div>
      )
    }

    render(<ExternalHarness />)
    const viewport = screen.getByTestId('ext-viewport')
    const track = screen.getByTestId('ext-track')

    // 1. start -> move(80) -> cancel：标记 data-swipe-source="iframe" 并在 cancel 后清理
    act(() => {
      driverRef!.start()
      driverRef!.move(80)
    })
    expect(viewport).toHaveAttribute('data-swipe-source', 'iframe')
    expect(track.style.transform).toMatch(/^translate3d\(-258px, 0(?:px)?, 0(?:px)?\)$/)
    act(() => {
      driverRef!.cancel()
    })
    expect(viewport).not.toHaveAttribute('data-swipe-source')
    expect(screen.getByTestId('ext-tab')).toHaveTextContent('display')

    // 2. 拖过阈值后末段反向拉回 -> 取消切换
    act(() => {
      driverRef!.start()
      vi.advanceTimersByTime(60)
      driverRef!.move(130)
      vi.advanceTimersByTime(30)
      driverRef!.move(100)
      driverRef!.end(100)
    })
    expect(screen.getByTestId('ext-tab')).toHaveTextContent('display')

    // 3. 快滑右滑 40px / 50ms -> 切回 chat
    act(() => {
      driverRef!.start()
      vi.advanceTimersByTime(50)
      driverRef!.move(40)
      driverRef!.end(40)
    })
    expect(screen.getByTestId('ext-tab')).toHaveTextContent('chat')
    expect(viewport).not.toHaveAttribute('data-swipe-source')

    rafStub.mockRestore()
  })
})
