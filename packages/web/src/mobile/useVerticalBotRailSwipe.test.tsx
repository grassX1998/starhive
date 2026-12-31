import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN,
  useVerticalBotRailSwipe,
  type UseVerticalBotRailSwipeOptions,
} from './useVerticalBotRailSwipe'

const BOT_IDS = ['bot:starhive', 'bot-alpha', 'bot-beta', 'bot-gamma'] as const

interface HarnessProps extends Omit<UseVerticalBotRailSwipeOptions, 'listRef' | 'spacerRef'> {
  overflowed?: boolean
  onItemClick?: (botId: string) => void
}

function SwipeHarness(props: HarnessProps): ReactNode {
  const { overflowed = false, onItemClick, ...hookOpts } = props
  const listRef = useRef<HTMLDivElement | null>(null)
  const spacerRef = useRef<HTMLDivElement | null>(null)
  const { dragging, previewBotId, overscrollY, shouldSuppressClick, bind } =
    useVerticalBotRailSwipe({
      ...hookOpts,
      listRef,
      spacerRef,
    })

  return (
    <div
      data-testid="harness-state"
      data-dragging={dragging ? 'true' : 'false'}
      data-preview={previewBotId ?? ''}
      data-overscroll={String(overscrollY)}
    >
      <div
        ref={el => {
          listRef.current = el
          if (el !== null) {
            Object.defineProperty(el, 'clientHeight', { configurable: true, value: 400 })
            Object.defineProperty(el, 'scrollHeight', {
              configurable: true,
              value: overflowed ? 720 : 240,
            })
          }
        }}
        data-testid="list"
        {...bind}
      >
        {hookOpts.botIds.map(id => (
          <button
            key={id}
            type="button"
            data-testid={`item-${id}`}
            onClick={() => {
              if (shouldSuppressClick()) return
              onItemClick?.(id)
            }}
          >
            {id}
          </button>
        ))}
        <div ref={spacerRef} data-testid="spacer" />
      </div>
    </div>
  )
}

function swipe(
  target: Element,
  points: ReadonlyArray<{ x: number; y: number }>,
): void {
  const first = points[0]!
  const last = points[points.length - 1]!
  fireEvent.touchStart(target, { touches: [{ clientX: first.x, clientY: first.y }] })
  for (let i = 1; i < points.length; i += 1) {
    const p = points[i]!
    fireEvent.touchMove(target, { touches: [{ clientX: p.x, clientY: p.y }] })
  }
  fireEvent.touchEnd(target, { changedTouches: [{ clientX: last.x, clientY: last.y }] })
}

describe('useVerticalBotRailSwipe', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('默认方向常量为下滑=下一个（DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN = true）', () => {
    expect(DEFAULT_RAIL_SWIPE_NEXT_ON_DOWN).toBe(true)
  })

  it.each([
    { nextOnDown: true, startBot: 'bot-alpha', dy: 48, expected: 'bot-beta', label: '默认下滑切下一个' },
    { nextOnDown: true, startBot: 'bot-alpha', dy: -48, expected: 'bot:starhive', label: '默认上滑切上一个' },
    { nextOnDown: false, startBot: 'bot-alpha', dy: -48, expected: 'bot-beta', label: '反向配置上滑切下一个' },
    { nextOnDown: false, startBot: 'bot-alpha', dy: 48, expected: 'bot:starhive', label: '反向配置下滑切上一个' },
  ])('方向映射：$label', ({ nextOnDown, startBot, dy, expected }) => {
    const onSelectBot = vi.fn()
    render(
      <SwipeHarness
        botIds={BOT_IDS}
        activeBotId={startBot}
        nextOnDown={nextOnDown}
        onSelectBot={onSelectBot}
      />,
    )
    const spacer = screen.getByTestId('spacer')
    swipe(spacer, [
      { x: 26, y: 300 },
      { x: 26, y: 300 + dy },
    ])
    expect(onSelectBot).toHaveBeenCalledTimes(1)
    expect(onSelectBot).toHaveBeenCalledWith(expected)
  })

  it('连续按住步进每 44px 更新预览与轻震，松手仅一次性提交 onSelectBot', () => {
    const onSelectBot = vi.fn()
    const onStepPreview = vi.fn()
    render(
      <SwipeHarness
        botIds={BOT_IDS}
        activeBotId="bot:starhive"
        onSelectBot={onSelectBot}
        onStepPreview={onStepPreview}
      />,
    )
    const spacer = screen.getByTestId('spacer')
    const state = screen.getByTestId('harness-state')

    fireEvent.touchStart(spacer, { touches: [{ clientX: 26, clientY: 200 }] })
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 244 }] })
    expect(state).toHaveAttribute('data-dragging', 'true')
    expect(state).toHaveAttribute('data-preview', 'bot-alpha')
    expect(onSelectBot).not.toHaveBeenCalled()

    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 292 }] })
    expect(state).toHaveAttribute('data-preview', 'bot-beta')
    expect(onStepPreview).toHaveBeenNthCalledWith(1, 'bot-alpha', 'next')
    expect(onStepPreview).toHaveBeenNthCalledWith(2, 'bot-beta', 'next')
    expect(onSelectBot).not.toHaveBeenCalled()

    fireEvent.touchEnd(spacer, { changedTouches: [{ clientX: 26, clientY: 292 }] })
    expect(state).toHaveAttribute('data-dragging', 'false')
    expect(state).toHaveAttribute('data-preview', '')
    expect(onSelectBot).toHaveBeenCalledTimes(1)
    expect(onSelectBot).toHaveBeenCalledWith('bot-beta')
  })

  it('快速轻拂（>=28px 且高速）在未满 44px 步长时仍补切 1 个 Bot', () => {
    let now = 1000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const onSelectBot = vi.fn()
    render(<SwipeHarness botIds={BOT_IDS} activeBotId="bot:starhive" onSelectBot={onSelectBot} />)
    const spacer = screen.getByTestId('spacer')

    fireEvent.touchStart(spacer, { touches: [{ clientX: 26, clientY: 300 }] })
    now += 30
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 332 }] })
    now += 20
    fireEvent.touchEnd(spacer, { changedTouches: [{ clientX: 26, clientY: 332 }] })

    expect(onSelectBot).toHaveBeenCalledTimes(1)
    expect(onSelectBot).toHaveBeenCalledWith('bot-alpha')
  })

  it('single 模式下长距离拖动至多切换 1 个 Bot', () => {
    const onSelectBot = vi.fn()
    render(
      <SwipeHarness
        botIds={BOT_IDS}
        activeBotId="bot:starhive"
        mode="single"
        onSelectBot={onSelectBot}
      />,
    )
    swipe(screen.getByTestId('spacer'), [
      { x: 26, y: 200 },
      { x: 26, y: 380 },
    ])
    expect(onSelectBot).toHaveBeenCalledTimes(1)
    expect(onSelectBot).toHaveBeenCalledWith('bot-alpha')
  })

  it('到顶/到底阻止循环，施加渐进阻尼位移（默认上限 ±10px）且边界回调每次仅触发 1 次', () => {
    const onSelectBot = vi.fn()
    const onBoundaryHit = vi.fn()
    render(
      <SwipeHarness
        botIds={BOT_IDS}
        activeBotId="bot:starhive"
        onSelectBot={onSelectBot}
        onBoundaryHit={onBoundaryHit}
      />,
    )
    const spacer = screen.getByTestId('spacer')
    const state = screen.getByTestId('harness-state')

    fireEvent.touchStart(spacer, { touches: [{ clientX: 26, clientY: 300 }] })
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 260 }] })
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 200 }] })
    expect(state).toHaveAttribute('data-preview', 'bot:starhive')
    const damped = Number(state.getAttribute('data-overscroll'))
    expect(damped).toBeLessThan(0)
    expect(damped).toBeGreaterThanOrEqual(-10)
    expect(onBoundaryHit).toHaveBeenCalledTimes(1)
    expect(onBoundaryHit).toHaveBeenCalledWith('start')

    fireEvent.touchEnd(spacer, { changedTouches: [{ clientX: 26, clientY: 200 }] })
    expect(state).toHaveAttribute('data-overscroll', '0')
    expect(onSelectBot).not.toHaveBeenCalled()
  })

  it('48px 物理 Pitch 与中线滞回：过半+滞回进格后微回 6px 不回跳，回退超回差带才退格，连滑 3 格精准落点', () => {
    const onSelectBot = vi.fn()
    render(<SwipeHarness botIds={BOT_IDS} activeBotId="bot:starhive" onSelectBot={onSelectBot} />)
    const spacer = screen.getByTestId('spacer')
    const state = screen.getByTestId('harness-state')

    fireEvent.touchStart(spacer, { touches: [{ clientX: 26, clientY: 200 }] })
    // 锁轴（slop=6）并前进 30px（effectiveDy=30 > 48*0.62=29.76）进入第 1 格
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 207 }] })
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 236 }] })
    expect(state).toHaveAttribute('data-preview', 'bot-alpha')

    // 临界点微回 6px（effectiveDy=24 > 48*0.38=18.24）：滞回保护绝不回跳
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 230 }] })
    expect(state).toHaveAttribute('data-preview', 'bot-alpha')

    // 继续回退至回差带外（effectiveDy=16 < 18.24）：干净退回第 0 格
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 222 }] })
    expect(state).toHaveAttribute('data-preview', 'bot:starhive')

    // 连滑 3 格（6 + 144 = 150px）：精准落第 3 格（bot-gamma）不累积滑多
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 350 }] })
    expect(state).toHaveAttribute('data-preview', 'bot-gamma')
    fireEvent.touchEnd(spacer, { changedTouches: [{ clientX: 26, clientY: 350 }] })
    expect(onSelectBot).toHaveBeenCalledWith('bot-gamma')
  })

  it('严格 WYSIWYG：已步进至第 2 格后高速松手仍 100% 提交当前预览项，绝不叠加惯性步数', () => {
    let now = 2000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const onSelectBot = vi.fn()
    render(<SwipeHarness botIds={BOT_IDS} activeBotId="bot:starhive" onSelectBot={onSelectBot} />)
    const spacer = screen.getByTestId('spacer')

    fireEvent.touchStart(spacer, { touches: [{ clientX: 26, clientY: 200 }] })
    now += 15
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 240 }] })
    now += 15
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 290 }] })
    expect(screen.getByTestId('harness-state')).toHaveAttribute('data-preview', 'bot-beta')
    now += 10
    fireEvent.touchEnd(spacer, { changedTouches: [{ clientX: 26, clientY: 300 }] })

    expect(onSelectBot).toHaveBeenCalledTimes(1)
    expect(onSelectBot).toHaveBeenCalledWith('bot-beta')
  })

  it('停顿后末段 60ms 瞬时速度轻拂：按下停顿 250ms 后 40ms 内快拂 22px 仍正确补切 1 格', () => {
    let now = 3000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const onSelectBot = vi.fn()
    render(<SwipeHarness botIds={BOT_IDS} activeBotId="bot:starhive" onSelectBot={onSelectBot} />)
    const spacer = screen.getByTestId('spacer')

    fireEvent.touchStart(spacer, { touches: [{ clientX: 26, clientY: 300 }] })
    now += 250
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 307 }] })
    now += 40
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 324 }] })
    fireEvent.touchEnd(spacer, { changedTouches: [{ clientX: 26, clientY: 329 }] })

    expect(onSelectBot).toHaveBeenCalledTimes(1)
    expect(onSelectBot).toHaveBeenCalledWith('bot-alpha')
  })

  it('onVisualFrame 驱动连续视觉帧且拖拽小步位移期间零 React 重渲染', () => {
    const frames: Array<{ visualIndex: number; overscrollY: number; dragging: boolean }> = []
    let renders = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      cb(performance.now())
      return 1
    })

    function CountedHarness(): ReactNode {
      renders += 1
      return (
        <SwipeHarness
          botIds={BOT_IDS}
          activeBotId="bot:starhive"
          onSelectBot={vi.fn()}
          onVisualFrame={frame => frames.push(frame)}
        />
      )
    }

    render(<CountedHarness />)
    const spacer = screen.getByTestId('spacer')
    fireEvent.touchStart(spacer, { touches: [{ clientX: 26, clientY: 200 }] })
    fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 207 }] })
    const rendersAfterLock = renders

    // 连续 8 帧小步移动（未跨过 0.62 滞回阈值）：零 React 重渲染，但视觉帧连续递增
    for (let step = 1; step <= 8; step += 1) {
      fireEvent.touchMove(spacer, { touches: [{ clientX: 26, clientY: 207 + step * 2 }] })
    }
    expect(renders).toBe(rendersAfterLock)
    expect(frames.length).toBeGreaterThanOrEqual(8)
    expect(frames[frames.length - 1]!.visualIndex).toBeGreaterThan(frames[0]!.visualIndex)
  })

  it('水平滑动让步（避开 Android 边缘返回），多指与激活模态框直接禁用', () => {
    const onSelectBot = vi.fn()
    render(
      <>
        <SwipeHarness botIds={BOT_IDS} activeBotId="bot:starhive" onSelectBot={onSelectBot} />
      </>,
    )
    const spacer = screen.getByTestId('spacer')

    // 水平滑动
    swipe(spacer, [
      { x: 10, y: 300 },
      { x: 40, y: 315 },
      { x: 80, y: 380 },
    ])
    expect(onSelectBot).not.toHaveBeenCalled()

    // 多指触摸取消
    fireEvent.touchStart(spacer, {
      touches: [
        { clientX: 20, clientY: 200 },
        { clientX: 30, clientY: 220 },
      ],
    })
    fireEvent.touchMove(spacer, { touches: [{ clientX: 20, clientY: 280 }] })
    fireEvent.touchEnd(spacer, { changedTouches: [{ clientX: 20, clientY: 280 }] })
    expect(onSelectBot).not.toHaveBeenCalled()

    // 激活模态框禁用
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.appendChild(dialog)
    try {
      swipe(spacer, [
        { x: 26, y: 200 },
        { x: 26, y: 260 },
      ])
      expect(onSelectBot).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
    }
  })

  it('列表未溢出时图标区可兜底滑切并抑制紧随 click；溢出时图标区完全让步原生滚动', () => {
    const onSelectBot = vi.fn()
    const onItemClick = vi.fn()
    const { rerender } = render(
      <SwipeHarness
        botIds={BOT_IDS}
        activeBotId="bot:starhive"
        overflowed={false}
        onSelectBot={onSelectBot}
        onItemClick={onItemClick}
      />,
    )

    const item = screen.getByTestId('item-bot:starhive')
    swipe(item, [
      { x: 26, y: 80 },
      { x: 26, y: 132 },
    ])
    fireEvent.click(item)
    expect(onSelectBot).toHaveBeenCalledTimes(1)
    expect(onSelectBot).toHaveBeenCalledWith('bot-alpha')
    expect(onItemClick).not.toHaveBeenCalled()

    onSelectBot.mockClear()
    rerender(
      <SwipeHarness
        botIds={BOT_IDS}
        activeBotId="bot:starhive"
        overflowed
        onSelectBot={onSelectBot}
        onItemClick={onItemClick}
      />,
    )

    swipe(screen.getByTestId('item-bot:starhive'), [
      { x: 26, y: 80 },
      { x: 26, y: 180 },
    ])
    expect(onSelectBot).not.toHaveBeenCalled()
  })
})
