import { describe, expect, it } from 'vitest'

import { computeFloatingPosition } from './floatingPosition'

describe('computeFloatingPosition 视口定位与自动翻转', () => {
  it('空间充足时默认向右下展开', () => {
    const pos = computeFloatingPosition({
      anchor: { left: 40, top: 80, right: 64, bottom: 104 },
      menuSize: { width: 220, height: 180 },
      viewport: { width: 1280, height: 800 },
    })
    expect(pos).toEqual({
      left: 40,
      top: 108,
      placement: 'bottom-start',
      maxHeight: 684,
    })
  })

  it('底部空间不足且上方空间更大时自动向上翻转', () => {
    const pos = computeFloatingPosition({
      anchor: { left: 40, top: 720, right: 120, bottom: 744 },
      menuSize: { width: 200, height: 180 },
      viewport: { width: 1280, height: 800 },
    })
    expect(pos).toEqual({
      left: 40,
      top: 536,
      placement: 'top-start',
      maxHeight: 708,
    })
  })

  it('紧邻右侧与下侧边缘时钳制到安全边距内', () => {
    const pos = computeFloatingPosition({
      anchor: { x: 1240, y: 760 },
      menuSize: { width: 220, height: 200 },
      viewport: { width: 1280, height: 800 },
      gap: 0,
      margin: 8,
    })
    expect(pos.left).toBe(1280 - 8 - 220)
    expect(pos.top).toBe(560)
  })

  it('超小视口不出现越界负坐标并按剩余空间钳制 maxHeight', () => {
    const pos = computeFloatingPosition({
      anchor: { left: 0, top: 0, right: 20, bottom: 20 },
      menuSize: { width: 240, height: 300 },
      viewport: { width: 200, height: 200 },
      margin: 8,
    })
    expect(pos.left).toBe(8)
    expect(pos.top).toBe(24)
    expect(pos.maxHeight).toBe(168)
  })

  it('兼容同时含 x/y 与 left/top/right/bottom 的 DOMRect 锚点', () => {
    const domRectLike = { x: 40, y: 80, left: 40, top: 80, right: 460, bottom: 114 }
    const pos = computeFloatingPosition({
      anchor: domRectLike,
      menuSize: { width: 420, height: 240 },
      viewport: { width: 1280, height: 800 },
    })
    expect(pos).toEqual({
      left: 40,
      top: 118,
      placement: 'bottom-start',
      maxHeight: 674,
    })
  })

  it('矮视口下按选定方向剩余空间动态钳制 maxHeight 防止溢出', () => {
    const pos = computeFloatingPosition({
      anchor: { left: 20, top: 240, right: 120, bottom: 270 },
      menuSize: { width: 220, height: 500 },
      viewport: { width: 390, height: 320 },
      placement: 'top-start',
      gap: 4,
      margin: 8,
    })
    expect(pos.placement).toBe('top-start')
    expect(pos.maxHeight).toBe(228)
    expect(pos.top).toBe(8)
  })
})
