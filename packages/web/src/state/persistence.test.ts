import { beforeEach, describe, expect, it } from 'vitest'

import type { EditorTab, TerminalTab, ChatTab } from './appState'
import {
  DOCK_DEFAULT_WIDTH,
  DOCK_MAX_WIDTH,
  DOCK_MIN_WIDTH,
  readDockPrefs,
  readSchemePref,
  readTabs,
  resolveScheme,
  writeDockPrefs,
  writeSchemePref,
  writeTabs,
} from './persistence'

const TABS_KEY = 'starhive.tabs'

beforeEach(() => {
  window.sessionStorage.clear()
  window.localStorage.clear()
})

describe('标签持久化', () => {
  it('旧的无 type 条目自动迁为 terminal，并允许 opencode', () => {
    window.sessionStorage.setItem(
      TABS_KEY,
      JSON.stringify([
        {
          deviceId: 'd-1',
          session: 'claude-abc123-def456',
          kind: 'claude',
          cwd: '/home/u/project',
          displayName: 'Claude · project',
        },
        {
          deviceId: 'd-1',
          session: 'opencode-abc123-def456',
          kind: 'opencode',
          cwd: '/home/u/project',
          displayName: 'OpenCode · project',
        },
      ]),
    )

    const tabs = readTabs()
    expect(tabs).toHaveLength(2)
    expect(tabs[0]).toMatchObject({ type: 'terminal', session: 'claude-abc123-def456' })
    expect(tabs[1]).toMatchObject({ type: 'terminal', kind: 'opencode' })
  })

  it('编辑器标签可写入并读回', () => {
    const tabs: EditorTab[] = [
      {
        type: 'editor',
        key: 'editor\u0000d-1\u0000/home/u/project',
        deviceId: 'd-1',
        rootPath: '/home/u/project',
        label: 'project',
      },
    ]
    writeTabs(tabs)
    expect(readTabs()).toEqual([
      {
        type: 'editor',
        deviceId: 'd-1',
        rootPath: '/home/u/project',
        label: 'project',
      },
    ])
  })

  it('三类标签混合写入，只保留可恢复字段', () => {
    const terminal: TerminalTab = {
      type: 'terminal',
      key: 'terminal\u0000d-1\u0000shell-1',
      deviceId: 'd-1',
      session: 'shell-1',
      kind: 'shell',
      cwd: '/srv',
      displayName: 'Shell · srv',
      status: 'ok',
      channel: 3,
    }
    const editor: EditorTab = {
      type: 'editor',
      key: 'editor\u0000d-1\u0000/srv',
      deviceId: 'd-1',
      rootPath: '/srv',
      label: 'srv',
    }
    const chat: ChatTab = {
      type: 'chat',
      key: 'chat\u0000d-1\u0000abcdefghijkl',
      deviceId: 'd-1',
      chatId: 'abcdefghijkl',
      engine: 'codex',
      cwd: '/srv',
      label: 'Codex · srv',
    }
    writeTabs([terminal, editor, chat])
    const restored = readTabs()
    expect(restored.map(item => item.type)).toEqual(['terminal', 'editor', 'chat'])
    expect(restored[0]).not.toHaveProperty('status')
    expect(restored[2]).toMatchObject({ engine: 'codex', chatId: 'abcdefghijkl' })
  })

  it('Antigravity（agy）对话标签可以恢复', () => {
    const chat: ChatTab = {
      type: 'chat',
      key: 'chat\u0000d-1\u0000agychat12345',
      deviceId: 'd-1',
      chatId: 'agychat12345',
      engine: 'agy',
      cwd: '/srv',
      label: 'Antigravity · srv',
    }
    writeTabs([chat])
    expect(readTabs()).toEqual([
      {
        type: 'chat',
        deviceId: 'd-1',
        chatId: 'agychat12345',
        engine: 'agy',
        cwd: '/srv',
        label: 'Antigravity · srv',
      },
    ])
  })

  it('非法条目被过滤，不拖垮整次恢复', () => {
    window.sessionStorage.setItem(
      TABS_KEY,
      JSON.stringify([
        null,
        'oops',
        { type: 'terminal', deviceId: 'd-1' },
        { type: 'editor', deviceId: 'd-1', rootPath: '/r' },
        { type: 'chat', deviceId: 'd-1', chatId: 'x', engine: 'nope', cwd: '/r', label: 'x' },
        {
          type: 'terminal',
          deviceId: 'd-1',
          session: 's',
          kind: 'shell',
          cwd: '/r',
          displayName: 'Shell',
        },
      ]),
    )
    expect(readTabs()).toEqual([
      {
        type: 'terminal',
        deviceId: 'd-1',
        session: 's',
        kind: 'shell',
        cwd: '/r',
        displayName: 'Shell',
      },
    ])
  })

  it('损坏的 JSON 返回空数组', () => {
    window.sessionStorage.setItem(TABS_KEY, '{not json')
    expect(readTabs()).toEqual([])
  })
})

describe('外观偏好', () => {
  it('默认浅色', () => {
    expect(readSchemePref()).toBe('light')
  })

  it('写入后可读回，非法值回落到浅色', () => {
    writeSchemePref('dark')
    expect(readSchemePref()).toBe('dark')
    expect(window.localStorage.getItem('starhive.appearance')).toBe('dark')

    window.localStorage.setItem('starhive.appearance', 'neon')
    expect(readSchemePref()).toBe('light')
  })

  it('跟随系统按 prefers-color-scheme 解析', () => {
    expect(resolveScheme('system', true)).toBe('dark')
    expect(resolveScheme('system', false)).toBe('light')
    expect(resolveScheme('light', true)).toBe('light')
    expect(resolveScheme('dark', false)).toBe('dark')
  })
})

describe('停靠面板偏好', () => {
  it('默认关闭，默认宽度 380', () => {
    expect(readDockPrefs('editor\u0000d-1\u0000/r')).toEqual({
      open: false,
      width: DOCK_DEFAULT_WIDTH,
    })
  })

  it('按标签单独存 localStorage，并把宽度限制在 300~560', () => {
    writeDockPrefs('tab-a', { open: true, width: 120 })
    writeDockPrefs('tab-b', { open: false, width: 999 })
    expect(readDockPrefs('tab-a')).toEqual({ open: true, width: DOCK_MIN_WIDTH })
    expect(readDockPrefs('tab-b')).toEqual({ open: false, width: DOCK_MAX_WIDTH })
    expect(window.localStorage.getItem('starhive.editorDock')).toContain('tab-a')
    expect(window.sessionStorage.getItem('starhive.editorDock')).toBeNull()
  })
})
