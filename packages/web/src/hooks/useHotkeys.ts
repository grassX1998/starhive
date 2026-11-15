import { useEffect, useRef } from 'react'

export interface HotkeyContext {
  paletteOpen: boolean
  menuOpen: boolean
  modalOpen: boolean
  onEscape: () => void
  onPalette: () => void
  onNewSession: () => void
  onCloseTab: () => void
  onTogglePanel: () => void
  onToggleSidebar: () => void
  onSettings: () => void
  onSelectTab: (index: number) => void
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
 * 全局快捷键（捕获阶段）。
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
        if (event.code === 'KeyT') {
          event.preventDefault()
          ctx.onNewSession()
          return
        }
        if (event.code === 'KeyW') {
          event.preventDefault()
          ctx.onCloseTab()
          return
        }
        if (event.code === 'KeyJ') {
          event.preventDefault()
          ctx.onTogglePanel()
          return
        }
        if (event.code === 'KeyB') {
          event.preventDefault()
          ctx.onToggleSidebar()
          return
        }
        if (digit !== null) {
          event.preventDefault()
          ctx.onSelectTab(Number(digit[1]) - 1)
        }
        return
      }
    }
    document.addEventListener('keydown', handler, true)
    return () => document.removeEventListener('keydown', handler, true)
  }, [])
}

export function isMac(): boolean {
  return isMacPlatform()
}
