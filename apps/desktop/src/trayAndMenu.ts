import type { MenuItemConstructorOptions } from 'electron'

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:'])

/** 校验外链 URL 仅放行 http/https，严禁打开 file://、javascript:、smb:// 等危险协议。 */
export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)
  } catch {
    return false
  }
}

export interface DesktopMenuCallbacks {
  onShowWindow: () => void
  onRestartHost: () => void
  onCheckUpdates: () => void
  onQuit: () => void
}

/** 生成跨 macOS / Windows 的本地化原生应用菜单模板。 */
export function buildApplicationMenuTemplate(
  platform: NodeJS.Platform,
  callbacks: DesktopMenuCallbacks,
): MenuItemConstructorOptions[] {
  const isMac = platform === 'darwin'
  const template: MenuItemConstructorOptions[] = []

  if (isMac) {
    template.push({
      label: 'Starhive',
      submenu: [
        { role: 'about', label: '关于 Starhive' },
        { type: 'separator' },
        { label: '检查更新…', click: callbacks.onCheckUpdates },
        { label: '重启本地 Host', click: callbacks.onRestartHost },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 Starhive' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { label: '退出 Starhive', accelerator: 'Command+Q', click: callbacks.onQuit },
      ],
    })
  }

  template.push(
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新界面' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '显示主窗口', click: callbacks.onShowWindow },
        { role: 'minimize', label: '最小化' },
        { role: 'close', label: '关闭窗口' },
        ...(!isMac
          ? [
              { type: 'separator' as const },
              { label: '检查更新…', click: callbacks.onCheckUpdates },
              { label: '重启本地 Host', click: callbacks.onRestartHost },
              { label: '退出 Starhive', click: callbacks.onQuit },
            ]
          : []),
      ],
    },
  )

  return template
}

/** 根据待处理数量生成托盘提示文案。 */
export function formatTrayTooltip(attentionCount: number): string {
  const safe = Number.isFinite(attentionCount) && attentionCount > 0 ? Math.floor(attentionCount) : 0
  return safe > 0 ? `Starhive (${safe} 项待处理)` : 'Starhive'
}

/** 生成系统托盘右键菜单模板。 */
export function buildTrayMenuTemplate(
  callbacks: DesktopMenuCallbacks,
  attentionCount = 0,
): MenuItemConstructorOptions[] {
  const safe = Number.isFinite(attentionCount) && attentionCount > 0 ? Math.floor(attentionCount) : 0
  return [
    ...(safe > 0
      ? [
          {
            label: `待处理事项 (${safe})`,
            click: callbacks.onShowWindow,
          },
          { type: 'separator' as const },
        ]
      : []),
    { label: '打开 Starhive', click: callbacks.onShowWindow },
    { type: 'separator' },
    { label: '检查更新…', click: callbacks.onCheckUpdates },
    { label: '重启本地 Host', click: callbacks.onRestartHost },
    { type: 'separator' },
    { label: '退出 Starhive', click: callbacks.onQuit },
  ]
}
