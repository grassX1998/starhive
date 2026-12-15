import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { projectKey } from './projects'
import {
  ACTIVE_KEY,
  MIGRATION_MARKER_KEY,
  PROJECT_HINTS_KEY,
  PersistenceError,
  V1_DOCK_KEY,
  V1_TABS_KEY,
  WORKSPACE_KEY_PREFIX,
  patchWorkspace,
  readActive,
  readMigrationMarker,
  readProjectHints,
  readV1Dock,
  readV1Tabs,
  readWorkspace,
  readWorkspaces,
  workspaceStorageKey,
  writeActive,
  writeMigrationMarker,
  writeProjectHints,
  writeWorkspace,
} from './persistence'
import {
  createWorkspaceState,
  toSerializableWorkspace,
  type SerializableWorkspace,
} from './workspaceState'

const KEY_A = projectKey('d-1', '/home/u/a')
const KEY_B = projectKey('d-1', '/home/u/b')

function workspace(overrides: Partial<SerializableWorkspace> = {}): SerializableWorkspace {
  return { ...toSerializableWorkspace(createWorkspaceState()), ...overrides }
}

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('v2 现场：按项目分键', () => {
  it('不同项目各占一个键，字段级 patch 互不覆盖', () => {
    writeWorkspace(KEY_A, workspace({ layout: { ...workspace().layout, chatWidth: 420 } }))
    writeWorkspace(KEY_B, workspace({ layout: { ...workspace().layout, treeWidth: 200 } }))

    expect(window.localStorage.getItem(workspaceStorageKey(KEY_A))).not.toBeNull()
    expect(window.localStorage.getItem(workspaceStorageKey(KEY_B))).not.toBeNull()
    expect(workspaceStorageKey(KEY_A)).toContain(WORKSPACE_KEY_PREFIX)

    const patched = patchWorkspace(KEY_A, { layout: { treeWidth: 300 } })
    expect(patched.layout).toMatchObject({ chatWidth: 420, treeWidth: 300 })

    expect(readWorkspace(KEY_A)?.layout).toMatchObject({ chatWidth: 420, treeWidth: 300 })
    expect(readWorkspace(KEY_B)?.layout).toMatchObject({ treeWidth: 200 })
    expect(Object.keys(readWorkspaces()).sort()).toEqual([KEY_A, KEY_B].sort())
  })

  it('坏数据逐项跳过：合法字段保留，坏字段回落默认值', () => {
    window.localStorage.setItem(
      workspaceStorageKey(KEY_A),
      JSON.stringify({
        openFiles: [{ path: '/a.ts' }, { path: 7 }, {}, null],
        activeFile: 7,
        treeView: 'bogus',
        layout: { chatWidth: 'wide', treeWidth: 999 },
        hiddenShells: [{ name: 's', createdAt: 't' }, { name: '' }, 'nope'],
        activeShell: { name: 's' },
        activeChatId: 'chat-1',
      }),
    )

    expect(readWorkspace(KEY_A)).toMatchObject({
      openFiles: [{ path: '/a.ts' }],
      activeFile: null,
      treeView: 'files',
      hiddenShells: [{ name: 's', createdAt: 't' }],
      activeShell: null,
      activeChatId: 'chat-1',
    })
    expect(readWorkspace(KEY_A)?.layout.chatWidth).toBe(565)
    expect(readWorkspace(KEY_A)?.layout.treeWidth).toBe(360)

    window.localStorage.setItem(workspaceStorageKey(KEY_A), '{not json')
    expect(readWorkspace(KEY_A)).toBeUndefined()
  })

  it('旧版未标 customized 的默认布局自动升级到新默认比例，手动调过的保留自定义', () => {
    window.localStorage.setItem(
      workspaceStorageKey(KEY_A),
      JSON.stringify({
        openFiles: [],
        activeFile: null,
        treeView: 'files',
        layout: {
          chatWidth: 520,
          chatCollapsed: false,
          treeWidth: 236,
          treeCollapsed: false,
          shellHeight: 220,
          shellCollapsed: false,
        },
        hiddenShells: [],
        activeShell: null,
        activeChatId: null,
      }),
    )
    const migrated = readWorkspace(KEY_A)
    expect(migrated?.layout).toEqual({
      chatWidth: 565,
      chatCollapsed: false,
      treeWidth: 360,
      treeCollapsed: false,
      shellHeight: 220,
      shellCollapsed: false,
    })

    window.localStorage.setItem(
      workspaceStorageKey(KEY_B),
      JSON.stringify({
        openFiles: [],
        activeFile: null,
        treeView: 'files',
        layout: {
          chatWidth: 430,
          chatCollapsed: false,
          treeWidth: 310,
          treeCollapsed: false,
          shellHeight: 220,
          shellCollapsed: false,
        },
        hiddenShells: [],
        activeShell: null,
        activeChatId: null,
      }),
    )
    const custom = readWorkspace(KEY_B)
    expect(custom?.layout).toEqual({
      chatWidth: 430,
      chatCollapsed: false,
      treeWidth: 310,
      treeCollapsed: false,
      shellHeight: 220,
      shellCollapsed: false,
      customized: { chatWidth: true, treeWidth: true },
    })
  })

  it('存储配额/禁用错误向上报告，而不是静默吞掉', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded')
    })
    try {
      expect(() => writeWorkspace(KEY_A, workspace())).toThrow(PersistenceError)
      expect(() => patchWorkspace(KEY_A, { activeFile: '/a.ts' })).toThrow(PersistenceError)
    } finally {
      setItem.mockRestore()
    }

    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    try {
      expect(() => readWorkspace(KEY_A)).toThrow(PersistenceError)
      expect(() => readActive()).toThrow(PersistenceError)
    } finally {
      getItem.mockRestore()
    }
  })
})

describe('本窗口 active', () => {
  it('项目、Bot 与游离会话选中都可读写，隐藏工作区与坏数据回落到 null', () => {
    writeActive({ type: 'bot', botId: 'bot:starhive' })
    expect(readActive()).toEqual({ type: 'bot', botId: 'bot:starhive' })

    writeActive({ type: 'project', key: KEY_A })
    expect(readActive()).toEqual({ type: 'project', key: KEY_A })

    writeActive({ type: 'loose', deviceId: 'd-1', session: 'loose-1' })
    expect(readActive()).toEqual({ type: 'loose', deviceId: 'd-1', session: 'loose-1' })

    writeActive({
      type: 'project',
      key: projectKey('d-1', '/home/user/.local/share/starhive-broker2/state/device-workspace'),
    })
    expect(readActive()).toBeNull()

    window.sessionStorage.setItem(ACTIVE_KEY, JSON.stringify({ type: 'project', key: '' }))
    expect(readActive()).toBeNull()
    window.sessionStorage.setItem(ACTIVE_KEY, '{bad')
    expect(readActive()).toBeNull()
  })
})

describe('项目提示与迁移标记', () => {
  it('忽略的建议去重并跳过坏条目', () => {
    window.localStorage.setItem(
      PROJECT_HINTS_KEY,
      JSON.stringify(['d-1\u0000/a', 7, 'd-1\u0000/a', '', null]),
    )
    expect(readProjectHints()).toEqual(['d-1\u0000/a'])

    writeProjectHints(['d-1\u0000/a', 'd-1\u0000/a', 'd-1\u0000/b'])
    expect(readProjectHints()).toEqual(['d-1\u0000/a', 'd-1\u0000/b'])
  })

  it('迁移完成标记写本窗口 sessionStorage', () => {
    expect(readMigrationMarker()).toBe(false)
    writeMigrationMarker()
    expect(readMigrationMarker()).toBe(true)
    expect(window.sessionStorage.getItem(MIGRATION_MARKER_KEY)).toBe('1')
  })

  it('v1 旧键只读保留，v2 写入不会删除它们', () => {
    window.sessionStorage.setItem(V1_TABS_KEY, JSON.stringify([]))
    window.localStorage.setItem(V1_DOCK_KEY, JSON.stringify({ tab: { open: true, width: 360 } }))
    writeWorkspace(KEY_A, workspace())

    expect(readV1Tabs()).toEqual([])
    expect(readV1Dock()).toEqual({ tab: { open: true, width: 360 } })
    expect(window.sessionStorage.getItem(V1_TABS_KEY)).not.toBeNull()
    expect(window.localStorage.getItem(V1_DOCK_KEY)).not.toBeNull()
  })
})
