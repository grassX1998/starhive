import { describe, expect, it } from 'vitest'

import {
  extractChangelogSection,
  formatCommitsAsChangelog,
  normalizeVersion,
  prependChangelogSection,
  selectPreviousTag,
} from './generate-changelog.mjs'

describe('generate-changelog', () => {
  it('normalizes leading v prefix', () => {
    expect(normalizeVersion('v0.2.0')).toBe('0.2.0')
    expect(normalizeVersion('V1.0.0-rc.1')).toBe('1.0.0-rc.1')
    expect(normalizeVersion('0.1.0')).toBe('0.1.0')
  })

  it('extracts matching version section from CHANGELOG.md', () => {
    const text = `# Changelog

## [Unreleased]

- WIP

## [0.2.0] - 2026-11-26

### 新特性
- 支持 GitHub Release 自动推送

## [0.1.0] - 2026-11-25

### 新特性
- 初始版本
`
    expect(extractChangelogSection(text, 'v0.2.0')).toBe('### 新特性\n- 支持 GitHub Release 自动推送')
    expect(extractChangelogSection(text, '0.1.0')).toBe('### 新特性\n- 初始版本')
    expect(extractChangelogSection(text, '0.3.0')).toBeUndefined()
  })

  it('groups conventional commits into changelog sections', () => {
    const notes = formatCommitsAsChangelog([
      { hash: '1234567890', subject: 'feat(gateway): 支持 GitHub Release 同步' },
      { hash: 'abcdef1234', subject: 'fix(web): 修复更新提示未清除' },
      { hash: 'deadbeef00', subject: 'refactor(broker): 精简下载逻辑' },
      { hash: '0000111122', subject: 'Merge branch main into feat' },
      { hash: '9999888877', subject: 'misc update' },
    ])
    expect(notes).toContain('### 新特性\n- **gateway**: 支持 GitHub Release 同步 (12345678)')
    expect(notes).toContain('### 问题修复\n- **web**: 修复更新提示未清除 (abcdef12)')
    expect(notes).toContain('### 优化与重构\n- **broker**: 精简下载逻辑 (deadbeef)')
    expect(notes).toContain('### 其他变更\n- misc update (99998888)')
    expect(notes).not.toContain('Merge branch')
  })

  it('prepends new section below Unreleased', () => {
    const base = `# Changelog

## [Unreleased]

## [0.1.0] - 2026-11-25

- init
`
    const updated = prependChangelogSection(base, 'v0.2.0', '2026-11-26', '### 新特性\n- 自动更新')
    expect(updated.indexOf('## [0.2.0] - 2026-11-26')).toBeGreaterThan(
      updated.indexOf('## [Unreleased]'),
    )
    expect(updated.indexOf('## [0.2.0] - 2026-11-26')).toBeLessThan(
      updated.indexOf('## [0.1.0] - 2026-11-25'),
    )
  })

  it('selects highest previous SemVer tag excluding current version', () => {
    expect(selectPreviousTag(['v0.2.3', 'v0.10.0', 'v0.9.9', 'v0.10.1'], 'v0.10.1')).toBe('v0.10.0')
    expect(selectPreviousTag(['v0.2.3-rc.1', 'v0.2.3', 'v0.2.2'], 'v0.2.4')).toBe('v0.2.3')
    expect(selectPreviousTag(['v0.2.3'], '0.2.3')).toBeUndefined()
  })
})
