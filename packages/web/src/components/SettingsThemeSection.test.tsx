import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { APPEARANCE_UI } from '../copy'
import { initAppearance } from '../state/appearance'
import { SettingsThemeSection } from './SettingsThemeSection'

const FORBIDDEN_WORDS = ['conngen', 'configrev', 'phase', 'updateid', 'channel']

function expectNoForbiddenWords(): void {
  const text = (document.body.textContent ?? '').toLowerCase()
  for (const word of FORBIDDEN_WORDS) {
    expect(text).not.toContain(word)
  }
}

describe('SettingsThemeSection 外观与主题插件界面', () => {
  it('可切换内置扩展主题、导入自定义 JSON 主题、报错提示不包含内部词汇', () => {
    initAppearance()
    render(<SettingsThemeSection />)
    expectNoForbiddenWords()

    // 切换浅色扩展主题 GitHub Light
    fireEvent.click(screen.getByRole('button', { name: 'GitHub Light' }))
    expect(document.documentElement.dataset.theme).toBe('github-light')
    expect(document.documentElement.style.getPropertyValue('--pri')).toBe('#0969da')

    // 切换到深色并验证默认深色主题（VS Code Dark Modern）与 Catppuccin Mocha
    fireEvent.click(screen.getByRole('button', { name: APPEARANCE_UI.dark }))
    expect(document.documentElement.dataset.theme).toBe('starhive-dark')
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#181818')
    expect(document.documentElement.style.getPropertyValue('--pri')).toBe('#0078d4')
    expect(screen.queryByRole('button', { name: '暖琥珀纸墨' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '柔和暖烟灰' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Catppuccin Mocha' }))
    expect(document.documentElement.dataset.scheme).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('catppuccin-mocha')
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#181825')

    // 导出当前 JSON
    fireEvent.click(screen.getByRole('button', { name: APPEARANCE_UI.exportJson }))
    expect(screen.getByRole('status')).toHaveTextContent('Catppuccin Mocha')

    // 展开导入并输入非法 JSON -> 显示校验错误
    fireEvent.click(screen.getByRole('button', { name: APPEARANCE_UI.importJson }))
    const textarea = screen.getByLabelText(APPEARANCE_UI.importLabel)
    fireEvent.change(textarea, { target: { value: '{ invalid' } })
    fireEvent.click(screen.getByRole('button', { name: APPEARANCE_UI.importApply }))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expectNoForbiddenWords()

    // 输入合法自定义深色主题 JSON -> 自动选中应用
    fireEvent.change(textarea, {
      target: {
        value: JSON.stringify({
          schemaVersion: 1,
          meta: { id: 'midnight-teal', name: '午夜青岚', appearance: 'dark' },
          palette: {
            surface: { bg: '#0f172a' },
            interaction: { pri: '#2dd4bf' },
          },
        }),
      },
    })
    fireEvent.click(screen.getByRole('button', { name: APPEARANCE_UI.importApply }))
    expect(document.documentElement.dataset.theme).toBe('midnight-teal')
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#0f172a')
    expect(screen.getByRole('status')).toHaveTextContent('午夜青岚')
    expectNoForbiddenWords()

    // 删除自定义主题后自动回落默认深色
    fireEvent.click(screen.getByRole('button', { name: APPEARANCE_UI.deleteTheme('午夜青岚') }))
    expect(document.documentElement.dataset.theme).toBe('starhive-dark')

    // 默认图标主题为「精密星盘」，可切换为「星曜微光」并同步更新页面 Favicon 与持久化
    expect(document.documentElement.dataset.iconTheme).toBe('orbital')
    const luminousBtn = screen.getByRole('button', {
      name: new RegExp(APPEARANCE_UI.iconThemeLuminous),
    })
    fireEvent.click(luminousBtn)
    expect(document.documentElement.dataset.iconTheme).toBe('luminous')
    expect(luminousBtn).toHaveAttribute('aria-pressed', 'true')
    expect(localStorage.getItem('starhive.iconTheme')).toBe('luminous')
    const favicon = document.getElementById('starhive-favicon') as HTMLLinkElement | null
    expect(favicon?.href).toContain('data:image/svg+xml')
    const decodedFavicon = decodeURIComponent(favicon?.href ?? '')
    expect(decodedFavicon).toContain('#141e3b')
    expect(decodedFavicon).toContain('#38bdf8')
    expectNoForbiddenWords()
  })
})
