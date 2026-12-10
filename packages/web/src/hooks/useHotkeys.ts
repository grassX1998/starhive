import { useEffect, useRef } from 'react'

export interface HotkeyContext {
  paletteOpen: boolean
  menuOpen: boolean
  modalOpen: boolean
  onEscape: () => void
  onPalette: () => void
  onSettings: () => void
  /** ⌥1–9：切到侧栏第 N 个项目。 */
  onSelectProject: (index: number) => void
  onToggleSidebar: () => void
  /** ⌥L：显隐对话列。 */
  onToggleChat: () => void
  /** ⌥I：聚焦对话输入框（折叠则先展开）。 */
  onFocusChat: () => void
  /** ⌥E：显隐文件树列。 */
  onToggleTree: () => void
  /** ⌥J：项目内显隐底部 shell；项目外保持「运行命令」原义。 */
  onToggleShell: () => void
  /** ⌥T：项目内新 shell；项目外新建会话对话框。 */
  onNewTerminal: () => void
  /** ⌥W：焦点在 shell 时收起当前 shell 标签，否则关闭当前文件子标签。 */
  onCloseActive: () => void
  /** ⌥A：跳转到下一个待处理审批/提案/入域请求。 */
  onNextAttention?: () => void
}

function targetTag(target: EventTarget | null): string {
  return target instanceof HTMLElement ? target.tagName : ''
}

function inTerminal(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.terminal-pane') !== null
}

function inEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    targetTag(target) === 'INPUT' ||
    targetTag(target) === 'TEXTAREA' ||
    targetTag(target) === 'SELECT' ||
    target.isContentEditable
  )
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Mac|iPhone|iPad/.test(navigator.platform)
}

/**
 * 全局快捷键（捕获阶段），按 §8.6 分派。
 *
 * 终端聚焦时只拦截 Alt/⌥ 组合、F1 与浮层内 Esc，其余按键留给终端；
 * Win/Linux 的 Ctrl+K 在终端里是 shell 的「删除到行尾」，也让给终端。
 */
export function useHotkeys(context: HotkeyContext): void {
  const latest = useRef(context)
  latest.current = context

  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      const ctx = latest.current
      const mac = isMacPlatform()
      const mod = mac ? event.metaKey : event.ctrlKey
      const terminal = inTerminal(event.target)
      const editable = inEditable(event.target)

      if (event.key === 'Escape') {
        if (ctx.menuOpen || ctx.paletteOpen || ctx.modalOpen) {
          event.preventDefault()
          ctx.onEscape()
        }
        return
      }

      if (event.key === 'F1') {
        event.preventDefault()
        ctx.onPalette()
        return
      }

      if (mod && event.code === 'KeyK') {
        if (!mac && terminal) return
        event.preventDefault()
        ctx.onPalette()
        return
      }

      if (mod && event.code === 'Comma') {
        event.preventDefault()
        ctx.onSettings()
        return
      }

      if (event.altKey && !event.metaKey && !event.ctrlKey) {
        const digit = /^Digit([1-9])$/.exec(event.code)
        if (digit !== null) {
          event.preventDefault()
          ctx.onSelectProject(Number(digit[1]) - 1)
          return
        }
        switch (event.code) {
          case 'KeyA':
            if (ctx.onNextAttention !== undefined) {
              event.preventDefault()
              ctx.onNextAttention()
            }
            return
          case 'KeyB':
            event.preventDefault()
            ctx.onToggleSidebar()
            return
          case 'KeyL':
            event.preventDefault()
            ctx.onToggleChat()
            return
          case 'KeyI':
            event.preventDefault()
            ctx.onFocusChat()
            return
          case 'KeyE':
            event.preventDefault()
            ctx.onToggleTree()
            return
          case 'KeyJ':
            event.preventDefault()
            ctx.onToggleShell()
            return
          case 'KeyT':
            event.preventDefault()
            ctx.onNewTerminal()
            return
          case 'KeyW':
            event.preventDefault()
            ctx.onCloseActive()
            return
          default:
            return
        }
      }

      // 编辑器内 ⌘S / Ctrl+S 由编辑器区域自己 capture 处理；其它区域不抢。
      void editable
    }
    document.addEventListener('keydown', handler, true)
    return () => document.removeEventListener('keydown', handler, true)
  }, [])
}

export function isMac(): boolean {
  return isMacPlatform()
}
