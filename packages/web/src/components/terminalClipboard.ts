/** 终端剪贴板（OSC 52 / 浏览器读写兜底）、快捷键复制与鼠标滚轮桥接工具。 */

const MAX_OSC52_BASE64_LENGTH = 1_400_000

/** 远端开启鼠标上报的 DEC 私有模式：拦截后由 xterm 保留原生选区，滚轮单独转发给远端。 */
const MOUSE_TRACKING_MODES = new Set([9, 1000, 1001, 1002, 1003])
const MOUSE_ENCODING_MODES = new Set([1005, 1006, 1015, 1016])

/**
 * 解析 OSC 52 剪贴板写入序列（格式：`Ps;Pd`，如 `c;<base64>` 或 `;<base64>`）。
 *
 * - 拒绝 `?` 读取请求，避免远端程序窃取本地剪贴板；
 * - 按 UTF-8 解码 base64，确保中文与 emoji 不乱码；
 * - 限制单次负载大小，避免异常输出耗尽内存。
 */
export function decodeOsc52Text(data: string): string | null {
  const separator = data.indexOf(';')
  if (separator < 0) return null
  const payload = data.slice(separator + 1).replace(/\s+/g, '')
  if (payload.length === 0 || payload === '?' || payload.length > MAX_OSC52_BASE64_LENGTH) {
    return null
  }
  try {
    const binary = atob(payload)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return new TextDecoder('utf-8').decode(bytes)
  } catch {
    return null
  }
}

/** 兜底的同步剪贴板写入（兼容非安全上下文或拒绝异步 writeText 的浏览器）。 */
export function copyWithExecCommand(text: string): boolean {
  if (text.length === 0 || typeof document === 'undefined' || document.body === null) return false
  if (typeof document.execCommand !== 'function') return false
  const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.left = '-9999px'
  textarea.style.top = '0'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  let copied = false
  try {
    textarea.focus({ preventScroll: true })
    textarea.select()
    copied = document.execCommand('copy')
  } catch {
    copied = false
  } finally {
    textarea.remove()
    if (previousActive !== null && previousActive.isConnected) {
      previousActive.focus({ preventScroll: true })
    }
  }
  return copied
}

/**
 * 写入系统剪贴板：优先 Clipboard API，不可用或被拒时回退到 `execCommand('copy')`。
 * 在用户手势的同步调用栈内调用时，两条路径都能通过浏览器安全检查。
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (text.length === 0) return false
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  const secure = typeof window === 'undefined' || window.isSecureContext !== false
  if (secure && typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      return copyWithExecCommand(text)
    }
  }
  return copyWithExecCommand(text)
}

/** 从系统剪贴板读取纯文本（供终端右键「粘贴」使用）。 */
export async function readTextFromClipboard(): Promise<string | null> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (typeof clipboard?.readText !== 'function') return null
  try {
    return await clipboard.readText()
  } catch {
    return null
  }
}

export type TerminalShortcutAction = 'copy' | 'copy-and-clear' | 'paste-native' | null

export interface TerminalShortcutInput {
  type: string
  code: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  mac: boolean
  hasSelection: boolean
  hasPendingOscCopy: boolean
}

/**
 * 判断终端内快捷键是否由前端剪贴板逻辑接管：
 * - macOS：`⌘C` 在有本地选区或待补写 OSC 52 文本时复制；
 * - Win/Linux：`Ctrl+Shift+C` 复制并阻止浏览器打开 DevTools；
 *   `Ctrl+C` 在有选区时复制并清选区（无选区时放行发 SIGINT）；
 *   `Ctrl+Shift+V` 放行给浏览器原生 paste 事件，不向终端发送控制符。
 */
export function evaluateTerminalShortcut(input: TerminalShortcutInput): TerminalShortcutAction {
  if (input.type !== 'keydown') return null
  if (input.mac) {
    if (
      input.metaKey &&
      !input.ctrlKey &&
      !input.altKey &&
      !input.shiftKey &&
      input.code === 'KeyC' &&
      (input.hasSelection || input.hasPendingOscCopy)
    ) {
      return 'copy'
    }
    return null
  }

  if (input.ctrlKey && input.shiftKey && !input.metaKey && !input.altKey) {
    if (input.code === 'KeyC') return 'copy'
    if (input.code === 'KeyV') return 'paste-native'
  }
  if (
    input.ctrlKey &&
    !input.shiftKey &&
    !input.metaKey &&
    !input.altKey &&
    input.code === 'KeyC' &&
    input.hasSelection
  ) {
    return 'copy-and-clear'
  }
  return null
}

function extractScalarParams(params: ReadonlyArray<number | number[]>): number[] | null {
  const values: number[] = []
  for (const item of params) {
    if (Array.isArray(item)) return null
    values.push(item)
  }
  return values.length > 0 ? values : null
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)))
}

export interface TerminalMouseBridge {
  /** 供 `registerCsiHandler({ prefix: '?', final: 'h' })` 使用。 */
  handlePrivateModeSet(params: ReadonlyArray<number | number[]>): boolean
  /** 供 `registerCsiHandler({ prefix: '?', final: 'l' })` 使用。 */
  handlePrivateModeReset(params: ReadonlyArray<number | number[]>): boolean
  /** 断线重连 `terminal.reset()` 时同步清空鼠标模式状态。 */
  reset(): void
  /** 远端（tmux 或 TUI）当前是否开启了鼠标上报。 */
  isRemoteMouseActive(): boolean
  /**
   * 当远端开启鼠标上报时，把浏览器的 wheel 事件编码为 SGR（或 X10）滚轮序列。
   * - 返回 `null`：远端未开启鼠标上报，交给 xterm 原生滚动；
   * - 返回 `''`：触控板微小位移尚未累积满 1 步，消费事件但暂不发包；
   * - 返回非空字符串：需发给远端 PTY 的鼠标滚轮转义序列。
   */
  encodeWheelEvent(
    event: Pick<
      WheelEvent,
      'deltaY' | 'deltaMode' | 'clientX' | 'clientY' | 'shiftKey' | 'altKey' | 'ctrlKey'
    >,
    hostRect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
    cols: number,
    rows: number,
  ): string | null
}

/**
 * 拦截 tmux / TUI 发来的鼠标追踪模式（DECSET 1000/1002/1003），使 xterm 始终保持原生鼠标选区
 * （拖选保留高亮、双击选词、三击选行、右键菜单不触发 tmux 字符菜单），同时通过滚轮桥接
 * 把鼠标滚轮继续按 SGR 鼠标协议发给 tmux 翻阅历史。
 */
export function createTerminalMouseBridge(): TerminalMouseBridge {
  const trackingModes = new Set<number>()
  let sgrEncoding = false
  let wheelPartialScroll = 0

  const handlePrivateModeSet = (params: ReadonlyArray<number | number[]>): boolean => {
    const values = extractScalarParams(params)
    if (values === null) return false
    const allMouse = values.every(
      code => MOUSE_TRACKING_MODES.has(code) || MOUSE_ENCODING_MODES.has(code),
    )
    if (!allMouse) {
      if (values.includes(1006)) sgrEncoding = true
      return false
    }
    for (const code of values) {
      if (MOUSE_TRACKING_MODES.has(code)) trackingModes.add(code)
      if (code === 1006) sgrEncoding = true
    }
    return true
  }

  const handlePrivateModeReset = (params: ReadonlyArray<number | number[]>): boolean => {
    const values = extractScalarParams(params)
    if (values === null) return false
    const allMouse = values.every(
      code => MOUSE_TRACKING_MODES.has(code) || MOUSE_ENCODING_MODES.has(code),
    )
    if (!allMouse) {
      if (values.includes(1006)) sgrEncoding = false
      return false
    }
    for (const code of values) {
      trackingModes.delete(code)
      if (code === 1006) sgrEncoding = false
    }
    return true
  }

  const reset = (): void => {
    trackingModes.clear()
    sgrEncoding = false
    wheelPartialScroll = 0
  }

  const isRemoteMouseActive = (): boolean => trackingModes.size > 0

  const encodeWheelEvent: TerminalMouseBridge['encodeWheelEvent'] = (
    event,
    hostRect,
    cols,
    rows,
  ) => {
    if (trackingModes.size === 0) return null
    if (event.deltaY === 0 || event.shiftKey) return ''

    const safeCols = Math.max(1, Math.floor(cols))
    const safeRows = Math.max(1, Math.floor(rows))
    const cellHeight = hostRect.height > 0 ? hostRect.height / safeRows : 16
    const multiplier = event.altKey || event.ctrlKey ? 5 : 1
    const rawDelta = event.deltaY * multiplier

    let steps: number
    if (event.deltaMode === 0) {
      // DOM_DELTA_PIXEL：对齐 xterm 自身 consumeWheelEvent，平滑处理触控板像素滚动。
      let lines = rawDelta / cellHeight
      if (Math.abs(event.deltaY) < 50) lines *= 0.3
      wheelPartialScroll += lines
      steps = Math.trunc(wheelPartialScroll)
      wheelPartialScroll -= steps
    } else if (event.deltaMode === 2) {
      // DOM_DELTA_PAGE
      steps = rawDelta * safeRows
    } else {
      // DOM_DELTA_LINE
      steps = rawDelta
    }
    if (steps === 0) return ''

    const col =
      hostRect.width > 0
        ? clampInt(((event.clientX - hostRect.left) / hostRect.width) * safeCols + 1, 1, safeCols)
        : 1
    const row =
      hostRect.height > 0
        ? clampInt(((event.clientY - hostRect.top) / hostRect.height) * safeRows + 1, 1, safeRows)
        : 1

    const modifierBits = (event.altKey ? 8 : 0) | (event.ctrlKey ? 16 : 0)
    const button = (steps < 0 ? 64 : 65) | modifierBits

    if (sgrEncoding) {
      return `\x1b[<${button};${col};${row}M`
    }
    const clampedCol = Math.min(col, 223)
    const clampedRow = Math.min(row, 223)
    return `\x1b[M${String.fromCharCode(32 + button, 32 + clampedCol, 32 + clampedRow)}`
  }

  return {
    handlePrivateModeSet,
    handlePrivateModeReset,
    reset,
    isRemoteMouseActive,
    encodeWheelEvent,
  }
}
