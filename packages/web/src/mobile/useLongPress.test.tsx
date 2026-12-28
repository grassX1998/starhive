import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_FEEDBACK_DELAY_MS,
  LongPressSurface,
} from './useLongPress'

describe('useLongPress & LongPressSurface', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('短按不触发长按，正常触发 onClick', () => {
    const onLongPress = vi.fn()
    const onClick = vi.fn()
    render(
      <LongPressSurface
        role="button"
        tabIndex={0}
        className="m-card"
        dataTestId="lp-card"
        onLongPress={onLongPress}
        onClick={onClick}
      >
        任务卡片
      </LongPressSurface>,
    )

    const card = screen.getByTestId('lp-card')
    fireEvent.touchStart(card, { touches: [{ clientX: 100, clientY: 100 }] })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    fireEvent.touchEnd(card)
    fireEvent.click(card)

    expect(onLongPress).not.toHaveBeenCalled()
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('按住 120ms 进入按压态，满 450ms 触发长按并抑制随后一次 click', () => {
    const onLongPress = vi.fn()
    const onClick = vi.fn()
    render(
      <LongPressSurface
        role="button"
        tabIndex={0}
        className="m-card"
        dataTestId="lp-card"
        onLongPress={onLongPress}
        onClick={onClick}
      >
        任务卡片
      </LongPressSurface>,
    )

    const card = screen.getByTestId('lp-card')
    fireEvent.touchStart(card, { touches: [{ clientX: 100, clientY: 100 }] })
    expect(card.className).not.toContain('is-pressing')

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_FEEDBACK_DELAY_MS + 5)
    })
    expect(card.className).toContain('is-pressing')
    expect(onLongPress).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS - LONG_PRESS_FEEDBACK_DELAY_MS)
    })
    expect(onLongPress).toHaveBeenCalledTimes(1)
    expect(card.className).not.toContain('is-pressing')

    fireEvent.touchEnd(card)
    fireEvent.click(card)
    expect(onClick).not.toHaveBeenCalled()

    // 随后的正常短按可恢复点击
    fireEvent.click(card)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('按住期间移动超过 10px 立即取消长按与按压态（不阻断滚动/滑切）', () => {
    const onLongPress = vi.fn()
    render(
      <LongPressSurface
        role="button"
        tabIndex={0}
        className="m-card"
        dataTestId="lp-card"
        onLongPress={onLongPress}
      >
        任务卡片
      </LongPressSurface>,
    )

    const card = screen.getByTestId('lp-card')
    fireEvent.touchStart(card, { touches: [{ clientX: 100, clientY: 100 }] })
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_FEEDBACK_DELAY_MS + 10)
    })
    expect(card.className).toContain('is-pressing')

    fireEvent.touchMove(card, { touches: [{ clientX: 100, clientY: 118 }] })
    expect(card.className).not.toContain('is-pressing')

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS)
    })
    expect(onLongPress).not.toHaveBeenCalled()
  })

  it('拖动超过 10px 后继续按住超过 450ms 再松手，仍抑制本次松手合成 click', () => {
    const onLongPress = vi.fn()
    const onClick = vi.fn()
    render(
      <LongPressSurface
        role="button"
        tabIndex={0}
        className="m-card"
        dataTestId="lp-card"
        onLongPress={onLongPress}
        onClick={onClick}
      >
        任务卡片
      </LongPressSurface>,
    )

    const card = screen.getByTestId('lp-card')
    fireEvent.pointerDown(card, { clientX: 100, clientY: 100, isPrimary: true, pointerId: 1 })
    fireEvent.pointerMove(card, { clientX: 100, clientY: 128, isPrimary: true, pointerId: 1 })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    fireEvent.pointerUp(card, { clientX: 100, clientY: 128, isPrimary: true, pointerId: 1 })
    fireEvent.click(card)

    expect(onLongPress).not.toHaveBeenCalled()
    expect(onClick).not.toHaveBeenCalled()
  })

  it('内部按钮 / 链接 / data-no-long-press 元素豁免长按，且自身为 button 时仍可长按', () => {
    const onLongPress = vi.fn()
    render(
      <LongPressSurface
        as="button"
        className="m-card"
        dataTestId="lp-btn-card"
        onLongPress={onLongPress}
      >
        <span>正文</span>
        <button type="button" data-testid="inner-btn">
          允许本次
        </button>
        <a href="#pr" data-testid="inner-link">
          PR
        </a>
        <span data-no-long-press="true" data-testid="inner-skip">
          跳过
        </span>
      </LongPressSurface>,
    )

    for (const id of ['inner-btn', 'inner-link', 'inner-skip']) {
      fireEvent.touchStart(screen.getByTestId(id), { touches: [{ clientX: 50, clientY: 50 }] })
      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 50)
      })
      fireEvent.touchEnd(screen.getByTestId(id))
    }
    expect(onLongPress).not.toHaveBeenCalled()

    // 长按卡片自身（button）应正常触发
    const card = screen.getByTestId('lp-btn-card')
    fireEvent.touchStart(card, { touches: [{ clientX: 50, clientY: 50 }] })
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 10)
    })
    expect(onLongPress).toHaveBeenCalledTimes(1)
  })

  it('同时收到 pointerDown + touchStart 不双触发，且拦截 contextmenu', () => {
    const onLongPress = vi.fn()
    render(
      <LongPressSurface
        role="button"
        tabIndex={0}
        className="m-card"
        dataTestId="lp-card"
        onLongPress={onLongPress}
      >
        任务卡片
      </LongPressSurface>,
    )

    const card = screen.getByTestId('lp-card')
    fireEvent.pointerDown(card, { clientX: 80, clientY: 80, isPrimary: true, pointerId: 1 })
    fireEvent.touchStart(card, { touches: [{ clientX: 80, clientY: 80 }] })
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 10)
    })
    expect(onLongPress).toHaveBeenCalledTimes(1)

    const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    card.dispatchEvent(ctxEvent)
    expect(ctxEvent.defaultPrevented).toBe(true)
  })
})
