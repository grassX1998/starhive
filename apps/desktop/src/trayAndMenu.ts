import { deflateSync } from 'node:zlib'

import type { MenuItemConstructorOptions } from 'electron'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

/** 生成 32x32 正式托盘图标 PNG（支持待处理红点态），避免 `nativeImage.createEmpty()` 空白托盘。 */
export function buildTrayIconPng(options: { hasAttention: boolean; size?: number }): Buffer {
  const size = options.size ?? 32
  const stride = size * 4 + 1
  const raw = Buffer.alloc(stride * size)
  const cx = (size - 1) / 2
  const cy = (size - 1) / 2
  const outerR = size * 0.41
  const innerR = size * 0.17
  const dotCx = size * 0.77
  const dotCy = size * 0.23
  const dotR = size * 0.18

  const setPx = (x: number, y: number, r: number, g: number, b: number, a: number): void => {
    const off = y * stride + 1 + x * 4
    raw[off] = r
    raw[off + 1] = g
    raw[off + 2] = b
    raw[off + 3] = a
  }

  for (let y = 0; y < size; y += 1) {
    raw[y * stride] = 0
    for (let x = 0; x < size; x += 1) {
      const dx = x - cx
      const dy = y - cy
      const dist = Math.hypot(dx, dy)
      const hexDist = Math.max(Math.abs(dx) * 0.866 + Math.abs(dy) * 0.5, Math.abs(dy))
      const star = Math.abs(dx) + Math.abs(dy) <= innerR * 2.1 || dist <= innerR
      if (hexDist <= outerR) {
        if (star) {
          setPx(x, y, 255, 255, 255, 255)
        } else {
          setPx(x, y, 99, 102, 241, 255)
        }
      }
      if (options.hasAttention) {
        const dDot = Math.hypot(x - dotCx, y - dotCy)
        if (dDot <= dotR) {
          setPx(x, y, 239, 68, 68, 255)
        } else if (dDot <= dotR + 1.5) {
          setPx(x, y, 255, 255, 255, 255)
        }
      }
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** 判断点击窗口关闭按钮时是否应隐藏到系统托盘（macOS 常驻 + Windows 最小化到托盘）。 */
export function shouldHideWindowOnClose(
  platform: NodeJS.Platform,
  options: { isQuitting: boolean; hasTray: boolean; minimizeToTrayOnClose?: boolean },
): boolean {
  if (options.isQuitting) return false
  if (platform === 'darwin') return true
  if (platform === 'win32' && options.hasTray && options.minimizeToTrayOnClose !== false) return true
  return false
}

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
