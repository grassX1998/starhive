import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { act, render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { Icon } from '../icons'
import { initAppearance, setIconTheme } from '../state/appearance'
import {
  ORBITAL_ECLIPSE_CRESCENT_PATH,
  buildFaviconDataUrl,
  buildFaviconSvg,
} from '../theme/favicon'
import {
  CometTaskGlyph,
  PlanetProjectGlyph,
  StarDeviceGlyph,
  StarhiveBrandMark,
} from './CelestialIcons'

describe('CelestialIcons 两套天体图标主题', () => {
  it('默认渲染精密星盘（orbital），切换为星曜微光（luminous）后全站响应', () => {
    initAppearance()
    const { container } = render(
      <div>
        <StarhiveBrandMark size="md" />
        <StarDeviceGlyph status="online" />
        <Icon name="project" />
        <Icon name="worktree" />
      </div>,
    )

    expect(container.querySelector('[data-brand-theme="orbital"]')).not.toBeNull()
    expect(container.querySelectorAll('svg.i[data-icon-theme="orbital"]').length).toBe(3)

    act(() => {
      setIconTheme('luminous')
    })

    expect(container.querySelector('[data-brand-theme="luminous"]')).not.toBeNull()
    expect(container.querySelectorAll('svg.i[data-icon-theme="luminous"]').length).toBe(3)
    // 星曜微光每个渐变图标使用独立渐变 ID，避免多实例冲突
    const gradientIds = [...container.querySelectorAll('linearGradient, radialGradient')].map(
      el => el.id,
    )
    expect(gradientIds.length).toBeGreaterThanOrEqual(8)
    expect(new Set(gradientIds).size).toBe(gradientIds.length)
  })

  it('支持显式 theme 覆盖用于设置页双主题并排预览', () => {
    initAppearance()
    const { container } = render(
      <div>
        <StarhiveBrandMark size="sm" theme="orbital" />
        <StarhiveBrandMark size="sm" theme="luminous" />
        <PlanetProjectGlyph theme="luminous" />
        <CometTaskGlyph theme="orbital" />
      </div>,
    )
    expect(container.querySelector('[data-brand-theme="orbital"]')).not.toBeNull()
    expect(container.querySelector('[data-brand-theme="luminous"]')).not.toBeNull()
    expect(container.querySelector('svg.i[data-icon-theme="luminous"]')).not.toBeNull()
    expect(container.querySelector('svg.i[data-icon-theme="orbital"]')).not.toBeNull()
  })

  it('buildFaviconSvg 与 index.html 均使用 09 · 银翼星环单一矢量源生成合法静态 SVG Data URL', () => {
    const orbitalLight = buildFaviconSvg('orbital', 'light')
    const orbitalDark = buildFaviconSvg('orbital', 'dark')
    const luminousDark = buildFaviconSvg('luminous', 'dark')

    expect(orbitalLight).toContain('#141e3b')
    expect(orbitalLight).toContain(ORBITAL_ECLIPSE_CRESCENT_PATH)
    expect(orbitalDark).toContain('#1d2a4d')
    expect(luminousDark).toContain('#141e3b')
    expect(luminousDark).toContain('#38bdf8')

    const expectedDataUrl = buildFaviconDataUrl('orbital', 'light')
    expect(expectedDataUrl.startsWith('data:image/svg+xml,')).toBe(true)

    const indexHtml = readFileSync(resolve(process.cwd(), 'packages/web/index.html'), 'utf8')
    expect(indexHtml).toContain(`href="${expectedDataUrl}"`)
  })
})
