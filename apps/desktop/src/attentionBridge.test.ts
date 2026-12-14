import { describe, expect, it, vi } from 'vitest'

import { applyDesktopAttentionBadge, sanitizeNotificationPayload } from './attentionBridge.js'
import { buildTrayMenuTemplate, formatTrayTooltip } from './trayAndMenu.js'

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
        target: { kind: 'bot', botId: 'scn-1' },
      }),
    ).toEqual({
      id: 'host_att:bot:scn-1',
      title: '待确认 · 发布管家',
      body: '1 项待拍板',
      target: { kind: 'bot', botId: 'scn-1' },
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
})
