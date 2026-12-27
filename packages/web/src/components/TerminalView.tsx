import '../styles/xterm-vendor.css'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminal } from '@xterm/xterm'
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'

import type { ConnectionEvent } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { isMac } from '../hooks/useHotkeys'
import { useActiveTheme } from '../hooks/useScheme'
import type { TerminalTab } from '../state/appState'
import { ContextMenu, type MenuState } from './ContextMenu'
import {
  copyTextToClipboard,
  createTerminalMouseBridge,
  decodeOsc52Text,
  evaluateTerminalShortcut,
  readTextFromClipboard,
} from './terminalClipboard'
import { xtermThemeFor } from './terminalTheme'

export interface TerminalViewProps {
  tab: TerminalTab
  active: boolean
  connection: UiConnection
  /**
   * 显式请求聚焦（递增即聚焦一次）。与 active 分开：重连或重新可见不抢焦点，
   * 只有用户明确选中/展开时才传入新的值。
   */
  focusRequest?: number
}

/** xterm + fit：二进制帧收发、resize 防抖、本地选区复制、OSC 52 与右键菜单。 */
export function TerminalView({ tab, active, connection, focusRequest = 0 }: TerminalViewProps): ReactNode {
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const pendingOscCopyRef = useRef<string | null>(null)
  const [contextMenu, setContextMenu] = useState<MenuState | null>(null)
  const statusRef = useRef(tab.status)
  statusRef.current = tab.status
  const activeRef = useRef(active)
  activeRef.current = active
  const activeTheme = useActiveTheme()
  const activeThemeRef = useRef(activeTheme)
  activeThemeRef.current = activeTheme

  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const terminal = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 5000,
      theme: xtermThemeFor(activeThemeRef.current),
      // 浅色档下 TUI 常输出浅灰/浅黄，尽量把 16 色拉到可读对比度。
      minimumContrastRatio: 4.5,
      // 即使遇到未拦截的混合鼠标序列，macOS 仍允许 Option+拖拽强制使用本地选区。
      macOptionClickForcesSelection: true,
      allowProposedApi: true,
      // FitAddon 会给未启用的 overview ruler 固定预留 14px，导致右侧多出一块空白。
      // 我们不用 overview ruler，用极小宽度让它按真实内容区计算列数。
      overviewRuler: { width: 0.01 },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    // xterm 默认按 Unicode 6 算字符宽度，与设备上 tmux（按系统新版 Unicode）不一致，
    // emoji 和 TUI 常用符号会让整行错位；切到 Unicode 11 宽度表对齐 tmux。
    terminal.loadAddon(new Unicode11Addon())
    terminal.unicode.activeVersion = '11'
    terminal.open(host)
    terminalRef.current = terminal
    fitRef.current = fit
    pendingOscCopyRef.current = null

    const mouseBridge = createTerminalMouseBridge()

    // tmux attach 会下发 DA1 (\x1b[c) / DA2 (\x1b[>c) 查询并设 5 秒超时（TTY_REQUEST_TIMEOUT）；
    // 浏览器后台标签页节流 setTimeout、弱网重连或重复应答会让 xterm 回发的 \x1b[?1;2c / \x1b[>0;276;0c
    // 迟到或重复，被 tmux 原样透传进 shell 命令行（出现 0;276;0c）。
    // broker 已通过 TERM=xterm-256color 与 tmux terminal-features 显式声明能力，无需跨网回发 DA1/DA2；
    // OSC 10/11 配色查询由 tmux 始终吞掉，保留不受影响。
    const da1Subscription = terminal.parser?.registerCsiHandler({ final: 'c' }, () => true)
    const da2Subscription = terminal.parser?.registerCsiHandler(
      { prefix: '>', final: 'c' },
      () => true,
    )
    // 拦截远端（tmux mouse on）的鼠标追踪模式，使鼠标拖拽始终使用 xterm 本地选区
    // （松手保留高亮、按 ⌘C / Ctrl+Shift+C 或右键再复制），滚轮由下方自定义处理器继续发给 tmux 翻历史。
    const mouseSetSubscription = terminal.parser?.registerCsiHandler(
      { prefix: '?', final: 'h' },
      params => mouseBridge.handlePrivateModeSet(params),
    )
    const mouseResetSubscription = terminal.parser?.registerCsiHandler(
      { prefix: '?', final: 'l' },
      params => mouseBridge.handlePrivateModeReset(params),
    )
    // 接收 tmux copy-mode 或 TUI（如 vim / opencode）发出的 OSC 52 剪贴板写入。
    const osc52Subscription = terminal.parser?.registerOscHandler?.(52, data => {
      const text = decodeOsc52Text(data)
      if (text === null) return true
      pendingOscCopyRef.current = text
      void copyTextToClipboard(text).then(copied => {
        if (copied && pendingOscCopyRef.current === text) {
          pendingOscCopyRef.current = null
        }
      })
      return true
    })

    terminal.attachCustomWheelEventHandler?.(event => {
      const encoded = mouseBridge.encodeWheelEvent(
        event,
        host.getBoundingClientRect(),
        terminal.cols,
        terminal.rows,
      )
      if (encoded === null) return true
      event.preventDefault()
      if (encoded.length > 0 && statusRef.current === 'ok') {
        connection.writeTerminal(tab.key, encoded)
      }
      return false
    })

    terminal.attachCustomKeyEventHandler?.(event => {
      const hasSelection = typeof terminal.hasSelection === 'function' && terminal.hasSelection()
      const action = evaluateTerminalShortcut({
        type: event.type,
        code: event.code,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        mac: isMac(),
        hasSelection,
        hasPendingOscCopy: pendingOscCopyRef.current !== null,
      })
      if (action === 'copy' || action === 'copy-and-clear') {
        event.preventDefault()
        const selected =
          hasSelection && typeof terminal.getSelection === 'function' ? terminal.getSelection() : ''
        const text = selected.length > 0 ? selected : (pendingOscCopyRef.current ?? '')
        if (text.length > 0) {
          if (selected.length === 0 && pendingOscCopyRef.current === text) {
            pendingOscCopyRef.current = null
          }
          void copyTextToClipboard(text)
        }
        if (action === 'copy-and-clear' && typeof terminal.clearSelection === 'function') {
          terminal.clearSelection()
        }
        return false
      }
      if (action === 'paste-native') return false
      return true
    })

    const dataSubscription = terminal.onData(data => {
      if (statusRef.current !== 'ok') return
      connection.writeTerminal(tab.key, data)
    })

    let hasAttachedOnce = false
    let needsResetOnNextOk = false
    let boundChannel: number | null = null
    const handleTerminalEvent = (event: ConnectionEvent): void => {
      if (event.type !== 'terminal' || event.key !== tab.key) return
      // 同步更新状态，避免 React 重渲染前把 tmux 首屏能力查询应答（如 OSC 配色查询）误拦截。
      statusRef.current = event.status
      if (event.status === 'ok') {
        const nextChannel = event.channel ?? null
        const channelChanged =
          boundChannel !== null && nextChannel !== null && boundChannel !== nextChannel
        if (needsResetOnNextOk || channelChanged) {
          // 重连或重新 attach 拿到新通道前清空旧屏幕与滚动区（DECSTBM），防止新旧画面叠影。
          if (typeof terminal.reset === 'function') terminal.reset()
          mouseBridge.reset()
        }
        hasAttachedOnce = true
        needsResetOnNextOk = false
        boundChannel = nextChannel
      } else if (hasAttachedOnce) {
        needsResetOnNextOk = true
      }
    }

    const hasDirectData = typeof connection.subscribeTerminalData === 'function'
    const dataStreamUnsubscribe = hasDirectData
      ? connection.subscribeTerminalData(tab.key, data => {
          terminal.write(data)
        })
      : undefined
    const eventUnsubscribe = connection.subscribe(event => {
      handleTerminalEvent(event)
      if (!hasDirectData && event.type === 'terminal-data' && event.key === tab.key) {
        terminal.write(event.data)
      }
    })

    const fitNow = (forceResize = false): boolean => {
      const currentHost = hostRef.current
      if (!activeRef.current || currentHost === null) return false
      // 被 display:none 隐藏（offsetParent 为 null）或尺寸为 0 时不要 fit：
      // 否则 xterm 会把一个极小的尺寸发给 tmux 共享窗口，影响其他可见客户端。
      if (currentHost.offsetParent === null) return false
      const rect = currentHost.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      try {
        fit.fit()
      } catch {
        return false
      }
      if (forceResize) {
        connection.resizeTerminal(tab.key, terminal.cols, terminal.rows, { force: true })
      } else {
        connection.resizeTerminal(tab.key, terminal.cols, terminal.rows)
      }
      return true
    }

    // 订阅就绪后先同步测量真实容器尺寸，再发起 attach：
    // 避免 term.open 先以硬编码 80x24 挤压 tmux 共享窗口，随后又立刻 resize 导致 TUI 重绘叠影。
    const fittedInitially = fitNow()
    connection.attachTerminal(tab.key)

    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleFit = (): void => {
      if (resizeTimer !== undefined) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        resizeTimer = undefined
        fitNow()
      }, 120)
    }

    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleFit)
      observer.observe(host)
    }
    window.addEventListener('resize', scheduleFit)
    // tmux window-size=latest：终端被用户点中时重新按当前容器 fit 并上报尺寸，
    // 让正在使用的窗口夺回尺寸控制权。
    const handleFocus = (): void => {
      fitNow(true)
    }
    // 浏览器菜单「编辑→复制」或同步 copy 事件兜底：无本地选区时补写待复制的 OSC 52 文本。
    const handleCopy = (event: ClipboardEvent): void => {
      const hasSelection = typeof terminal.hasSelection === 'function' && terminal.hasSelection()
      if (hasSelection) return
      const pending = pendingOscCopyRef.current
      if (pending === null || pending.length === 0) return
      if (event.clipboardData !== null) {
        event.clipboardData.setData('text/plain', pending)
        event.preventDefault()
        pendingOscCopyRef.current = null
      }
    }
    host.addEventListener('focusin', handleFocus)
    host.addEventListener('copy', handleCopy)
    const initial = fittedInitially ? undefined : setTimeout(() => fitNow(), 0)

    return () => {
      if (initial !== undefined) clearTimeout(initial)
      if (resizeTimer !== undefined) clearTimeout(resizeTimer)
      observer?.disconnect()
      window.removeEventListener('resize', scheduleFit)
      host.removeEventListener('focusin', handleFocus)
      host.removeEventListener('copy', handleCopy)
      // 解绑只归还 channel，不结束设备上的 tmux 会话。
      connection.detachTerminal(tab.key)
      dataStreamUnsubscribe?.()
      eventUnsubscribe()
      dataSubscription.dispose()
      da1Subscription?.dispose()
      da2Subscription?.dispose()
      mouseSetSubscription?.dispose()
      mouseResetSubscription?.dispose()
      osc52Subscription?.dispose()
      terminal.dispose()
      terminalRef.current = null
      fitRef.current = null
      pendingOscCopyRef.current = null
    }
  }, [connection, tab.key])

  useEffect(() => {
    const terminal = terminalRef.current
    // 测试替身可能没有 options；真实 xterm 上始终存在。
    if (terminal !== null && terminal.options !== undefined) {
      terminal.options.theme = xtermThemeFor(activeTheme)
    }
  }, [activeTheme])

  useEffect(() => {
    if (!active) setContextMenu(null)
  }, [active, tab.key])

  // 从隐藏切回可见时重新按容器尺寸 fit；首次挂载已由主 effect 完成。
  const prevActiveRef = useRef(active)
  useEffect(() => {
    const wasActive = prevActiveRef.current
    prevActiveRef.current = active
    if (!active || wasActive) return
    const timer = setTimeout(() => {
      const terminal = terminalRef.current
      const fit = fitRef.current
      const host = hostRef.current
      if (terminal === null || fit === null || host === null) return
      if (host.offsetParent === null) return
      const rect = host.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      try {
        fit.fit()
      } catch {
        // 容器不可见时忽略。
      }
      connection.resizeTerminal(tab.key, terminal.cols, terminal.rows)
    }, 0)
    return () => clearTimeout(timer)
  }, [active, connection, tab.key])

  // 只在用户显式选中/新建终端（active 变 true）时聚焦；重连成功不会再触发。
  useEffect(() => {
    if (!active) return
    const timer = setTimeout(() => {
      terminalRef.current?.focus()
    }, 0)
    return () => clearTimeout(timer)
  }, [active, connection, tab.key])

  // 可见期间再次请求聚焦（如在标签上再次点击）；挂载时的初始化不重复聚焦。
  const lastFocusRequest = useRef(focusRequest)
  useEffect(() => {
    if (focusRequest === lastFocusRequest.current) return
    lastFocusRequest.current = focusRequest
    if (!active) return
    const timer = setTimeout(() => {
      terminalRef.current?.focus()
    }, 0)
    return () => clearTimeout(timer)
  }, [active, focusRequest])

  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    const terminal = terminalRef.current
    const selected =
      terminal !== null &&
      typeof terminal.hasSelection === 'function' &&
      terminal.hasSelection() &&
      typeof terminal.getSelection === 'function'
        ? terminal.getSelection()
        : ''
    const copyCandidate = selected.length > 0 ? selected : (pendingOscCopyRef.current ?? '')
    const mac = isMac()
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      label: `${tab.displayName} 终端操作`,
      items: [
        {
          label: '复制',
          icon: 'copy',
          shortcut: mac ? '⌘C' : 'Ctrl+Shift+C',
          disabled: copyCandidate.length === 0,
          onSelect: () => {
            if (copyCandidate.length > 0) {
              if (selected.length === 0 && pendingOscCopyRef.current === copyCandidate) {
                pendingOscCopyRef.current = null
              }
              void copyTextToClipboard(copyCandidate)
            }
            terminalRef.current?.focus()
          },
        },
        {
          label: '粘贴',
          icon: 'paste',
          shortcut: mac ? '⌘V' : 'Ctrl+Shift+V',
          disabled: statusRef.current !== 'ok',
          onSelect: () => {
            void readTextFromClipboard().then(text => {
              const current = terminalRef.current
              if (current === null) return
              if (text !== null && text.length > 0 && statusRef.current === 'ok') {
                if (typeof current.paste === 'function') {
                  current.paste(text)
                } else {
                  connection.writeTerminal(tab.key, text)
                }
              }
              current.focus()
            })
          },
        },
        { separator: true },
        {
          label: '全选',
          ...(mac ? { shortcut: '⌘A' } : {}),
          disabled: terminal === null,
          onSelect: () => {
            const current = terminalRef.current
            if (current !== null && typeof current.selectAll === 'function') {
              current.selectAll()
            }
            current?.focus()
          },
        },
      ],
    })
  }

  return (
    <div
      className={`terminal-pane${active ? '' : ' hidden'}${tab.status === 'ok' ? '' : ' dim'}`}
      role="application"
      aria-label={`终端：${tab.displayName}`}
      onContextMenu={handleContextMenu}
    >
      <div className="terminal-host">
        <div ref={hostRef} className="terminal-fit" />
      </div>
      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
    </div>
  )
}
