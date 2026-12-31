import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  applyDesktopAttentionBadge,
  dispatchDesktopAttentionNotification,
  sanitizeNotificationPayload,
} from './attentionBridge.js'
import { DesktopPreferencesStore, resolveInitialWindowBounds } from './preferences.js'
import {
  buildTrayIconPng,
  buildTrayMenuTemplate,
  formatTrayTooltip,
  shouldHideWindowOnClose,
} from './trayAndMenu.js'

describe('attentionBridge & tray badge', () => {
  it('macOS 更新 Dock badge 与托盘文案，非 macOS 更新 app badge', () => {
    const setDockBadge = vi.fn()
    const setAppBadgeCount = vi.fn()
    const updateTray = vi.fn()

    expect(
      applyDesktopAttentionBadge(
        { platform: 'darwin', setDockBadge, setAppBadgeCount, updateTray },
        3,
      ),
    ).toBe(3)
    expect(setDockBadge).toHaveBeenCalledWith('3')
    expect(setAppBadgeCount).not.toHaveBeenCalled()
    expect(updateTray).toHaveBeenCalledWith('Starhive (3 项待处理)', 3)

    expect(
      applyDesktopAttentionBadge(
        { platform: 'linux', setDockBadge, setAppBadgeCount, updateTray },
        0,
      ),
    ).toBe(0)
    expect(setAppBadgeCount).toHaveBeenCalledWith(0)
    expect(formatTrayTooltip(0)).toBe('Starhive')
  })

  it('托盘菜单在存在待处理项时置顶待处理入口', () => {
    const callbacks = {
      onShowWindow: vi.fn(),
      onRestartHost: vi.fn(),
      onCheckUpdates: vi.fn(),
      onQuit: vi.fn(),
    }
    const withBadge = buildTrayMenuTemplate(callbacks, 2)
    expect(withBadge[0]?.label).toBe('待处理事项 (2)')

    const empty = buildTrayMenuTemplate(callbacks, 0)
    expect(empty[0]?.label).toBe('打开 Starhive')
  })

  it('sanitizeNotificationPayload 校验合法负载与跳转目标并拒绝空标题', () => {
    expect(sanitizeNotificationPayload(null)).toBeNull()
    expect(sanitizeNotificationPayload({ title: '   ', body: 'x' })).toBeNull()

    expect(
      sanitizeNotificationPayload({
        id: 'chat:1',
        title: '待审批 · 修复构建',
        body: 'starhive (task/1)',
        target: { kind: 'chat', projectKey: 'd1::/repo', chatId: 'c1' },
      }),
    ).toEqual({
      id: 'chat:1',
      title: '待审批 · 修复构建',
      body: 'starhive (task/1)',
      target: { kind: 'chat', projectKey: 'd1::/repo', chatId: 'c1' },
    })

    expect(
      sanitizeNotificationPayload({
        id: 'host_att:bot:scn-1',
        title: '待确认 · 发布管家',
        body: '1 项待拍板',
        channel: 'confirmations',
        badgeCount: 4,
        target: {
          kind: 'bot',
          botId: 'scn-1',
          reportSeq: 42,
          confirmationId: 'conf-42',
          chatId: 'chat-9',
        },
      }),
    ).toEqual({
      id: 'host_att:bot:scn-1',
      title: '待确认 · 发布管家',
      body: '1 项待拍板',
      channel: 'confirmations',
      badgeCount: 4,
      target: {
        kind: 'bot',
        botId: 'scn-1',
        reportSeq: 42,
        confirmationId: 'conf-42',
        chatId: 'chat-9',
      },
    })

    // 非法 channel / 非正整数 reportSeq / 空 confirmationId 应被清洗丢弃，但保留合法字段
    expect(
      sanitizeNotificationPayload({
        id: 'host_att:bot:scn-2',
        title: '待确认 · 过滤脏值',
        body: '详情',
        channel: 'invalid-channel',
        target: {
          kind: 'bot',
          botId: 'scn-2',
          reportSeq: 0,
          confirmationId: '',
          chatId: 'chat-10',
        },
      }),
    ).toEqual({
      id: 'host_att:bot:scn-2',
      title: '待确认 · 过滤脏值',
      body: '详情',
      target: {
        kind: 'bot',
        botId: 'scn-2',
        chatId: 'chat-10',
      },
    })

    expect(
      sanitizeNotificationPayload({
        id: 'host_att:bot:bad',
        title: '待确认 · 异常',
        body: '1 项待拍板',
        target: { kind: 'bot', botId: '' },
      }),
    ).toEqual({
      id: 'host_att:bot:bad',
      title: '待确认 · 异常',
      body: '1 项待拍板',
    })

    expect(
      sanitizeNotificationPayload({
        id: 'join:1',
        title: '新设备入域申请',
        body: 'SAS 123456',
        target: { kind: 'workspace-settings' },
      }),
    ).toMatchObject({
      target: { kind: 'workspace-settings' },
    })
  })

  it('buildTrayIconPng 生成合法 PNG 且待处理红点态与普通态有区分', () => {
    const normal = buildTrayIconPng({ hasAttention: false })
    const alert = buildTrayIconPng({ hasAttention: true })
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(normal.subarray(0, 8).equals(pngSig)).toBe(true)
    expect(alert.subarray(0, 8).equals(pngSig)).toBe(true)
    expect(normal.equals(alert)).toBe(false)
  })

  it('dispatchDesktopAttentionNotification 仅在窗口失焦时发原生通知，点击直达目标并同步角标', () => {
    const showNativeNotification = vi.fn((_p, onClick: () => void) => onClick())
    const onNotificationClick = vi.fn()
    const setAppBadgeCount = vi.fn()
    const updateTray = vi.fn()

    // 聚焦态：仅同步角标，不弹原生通知
    const focusedRes = dispatchDesktopAttentionNotification(
      {
        platform: 'win32',
        setAppBadgeCount,
        updateTray,
        isWindowFocused: () => true,
        isNotificationSupported: () => true,
        showNativeNotification,
        onNotificationClick,
      },
      {
        id: 'chat:1',
        title: '待审批',
        body: 'repo',
        badgeCount: 2,
        target: { kind: 'chat', projectKey: 'd1::/repo', chatId: 'c1' },
      },
    )
    expect(focusedRes).toEqual({ notified: false, badgeCount: 2 })
    expect(setAppBadgeCount).toHaveBeenCalledWith(2)
    expect(showNativeNotification).not.toHaveBeenCalled()

    // 失焦态：弹原生通知并在点击后透传目标 Task
    const blurredRes = dispatchDesktopAttentionNotification(
      {
        platform: 'win32',
        setAppBadgeCount,
        updateTray,
        isWindowFocused: () => false,
        isNotificationSupported: () => true,
        showNativeNotification,
        onNotificationClick,
      },
      {
        id: 'chat:1',
        title: '待审批',
        body: 'repo',
        badgeCount: 3,
        target: { kind: 'chat', projectKey: 'd1::/repo', chatId: 'c1' },
      },
    )
    expect(blurredRes).toEqual({ notified: true, badgeCount: 3 })
    expect(showNativeNotification).toHaveBeenCalledTimes(1)
    expect(onNotificationClick).toHaveBeenCalledWith({ kind: 'chat', projectKey: 'd1::/repo', chatId: 'c1' })

    // Bot 通知点击时完整透传 reportSeq / confirmationId / chatId 精准定位字段
    onNotificationClick.mockClear()
    const botRes = dispatchDesktopAttentionNotification(
      {
        platform: 'darwin',
        setDockBadge: vi.fn(),
        updateTray,
        isWindowFocused: () => false,
        isNotificationSupported: () => true,
        showNativeNotification,
        onNotificationClick,
      },
      {
        id: 'confirm:scn-1:task-1:12',
        title: '待确认 · 发布管家',
        body: '需要拍板',
        channel: 'confirmations',
        badgeCount: 1,
        target: {
          kind: 'bot',
          botId: 'scn-1',
          reportSeq: 12,
          confirmationId: 'conf-12',
          chatId: 'task-1',
        },
      },
    )
    expect(botRes).toEqual({ notified: true, badgeCount: 1 })
    expect(onNotificationClick).toHaveBeenCalledWith({
      kind: 'bot',
      botId: 'scn-1',
      reportSeq: 12,
      confirmationId: 'conf-12',
      chatId: 'task-1',
    })
  })

  it('shouldHideWindowOnClose 支持 macOS 与 Windows 最小化到托盘，windowBounds 持久化并过滤离屏坐标', () => {
    expect(shouldHideWindowOnClose('darwin', { isQuitting: false, hasTray: false })).toBe(true)
    expect(shouldHideWindowOnClose('win32', { isQuitting: false, hasTray: true })).toBe(true)
    expect(shouldHideWindowOnClose('win32', { isQuitting: false, hasTray: true, minimizeToTrayOnClose: false })).toBe(false)
    expect(shouldHideWindowOnClose('win32', { isQuitting: true, hasTray: true })).toBe(false)
    expect(shouldHideWindowOnClose('linux', { isQuitting: false, hasTray: true })).toBe(false)

    const dir = mkdtempSync(join(tmpdir(), 'starhive-prefs-bounds-'))
    try {
      const store = new DesktopPreferencesStore(dir)
      store.update({ windowBounds: { x: 100, y: 80, width: 1440, height: 900, isMaximized: false } })
      const loaded = store.load().windowBounds
      expect(loaded).toEqual({ x: 100, y: 80, width: 1440, height: 900, isMaximized: false })

      const display = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }]
      expect(resolveInitialWindowBounds(loaded, display)).toEqual({
        x: 100,
        y: 80,
        width: 1440,
        height: 900,
        isMaximized: false,
      })
      // 离屏坐标自动丢弃 x/y 回落居中
      expect(
        resolveInitialWindowBounds({ x: 4000, y: 2000, width: 1200, height: 800 }, display),
      ).toEqual({ width: 1200, height: 800, isMaximized: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
