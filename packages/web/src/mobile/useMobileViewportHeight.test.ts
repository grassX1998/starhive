import { afterEach, describe, expect, it } from 'vitest'

import {
  computeMobileViewportMetrics,
  resolveMobileTextareaMaxHeight,
} from './useMobileViewportHeight'

describe('useMobileViewportHeight 移动端视口与软键盘高度预算', () => {
  const originalInnerHeight = window.innerHeight
  const originalVisualViewport = window.visualViewport

  afterEach(() => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: originalVisualViewport,
    })
    document.documentElement.style.removeProperty('--ime-inset-bottom')
  })

  it.each([
    { usableHeight: 792, expected: 112 },
    { usableHeight: 460, expected: 112 },
    { usableHeight: 420, expected: 84 },
    { usableHeight: 328, expected: 72 },
    { usableHeight: 180, expected: 44 },
  ])('usableHeight=$usableHeight 时 textarea 最大高度为 $expected px', ({ usableHeight, expected }) => {
    expect(resolveMobileTextareaMaxHeight(usableHeight)).toBe(expected)
  })

  it('合并 visualViewport 与 Android --ime-inset-bottom 时取较大值而不双算', () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: { height: 544, offsetTop: 0 },
    })
    document.documentElement.style.setProperty('--ime-inset-bottom', '320px')

    const metrics = computeMobileViewportMetrics()
    expect(metrics.imeEffective).toBe(320)
    expect(metrics.usableHeight).toBe(844 - 320 - 52)
  })

  it('仅 visualViewport 收缩（浏览器软键盘）时正确算出有效键盘高度与可用高度', () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: { height: 420, offsetTop: 0 },
    })

    const metrics = computeMobileViewportMetrics()
    expect(metrics.imeEffective).toBe(424)
    expect(metrics.usableHeight).toBe(844 - 424 - 52)
    expect(resolveMobileTextareaMaxHeight(metrics.usableHeight)).toBeLessThanOrEqual(84)
  })
})
