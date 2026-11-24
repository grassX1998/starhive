import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminal } from '@xterm/xterm'
import { useEffect, useRef, type ReactNode } from 'react'

import type { UiConnection } from '../conn/UiConnection'
import { useActiveTheme } from '../hooks/useScheme'
import type { TerminalTab } from '../state/appState'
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

/** xterm + fit：二进制帧收发、resize 防抖；非正常状态不接受输入。 */
export function TerminalView({ tab, active, connection, focusRequest = 0 }: TerminalViewProps): ReactNode {
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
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

    const dataSubscription = terminal.onData(data => {
      if (statusRef.current !== 'ok') return
      connection.writeTerminal(tab.key, data)
    })

    const connectionSubscription =
      typeof connection.subscribeTerminalData === 'function'
        ? connection.subscribeTerminalData(tab.key, data => {
            terminal.write(data)
          })
        : connection.subscribe(event => {
            if (event.type === 'terminal-data' && event.key === tab.key) {
              terminal.write(event.data)
            }
          })

    // 订阅就绪后再让连接层 attach，避免 term.open 的响应早于 xterm 订阅。
    connection.attachTerminal(tab.key)

    const fitNow = (): void => {
      const host = hostRef.current
      if (!activeRef.current || host === null) return
      // 被 display:none 隐藏（offsetParent 为 null）或尺寸为 0 时不要 fit：
      // 否则 xterm 会把一个极小的尺寸发给 tmux 共享窗口，影响其他可见客户端。
      if (host.offsetParent === null) return
      const rect = host.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      try {
        fit.fit()
      } catch {
        return
      }
      connection.resizeTerminal(tab.key, terminal.cols, terminal.rows)
    }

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
    const handleFocus = (): void => fitNow()
    host.addEventListener('focusin', handleFocus)
    const initial = setTimeout(fitNow, 0)

    return () => {
      clearTimeout(initial)
      if (resizeTimer !== undefined) clearTimeout(resizeTimer)
      observer?.disconnect()
      window.removeEventListener('resize', scheduleFit)
      host.removeEventListener('focusin', handleFocus)
      // 解绑只归还 channel，不结束设备上的 tmux 会话。
      connection.detachTerminal(tab.key)
      connectionSubscription()
      dataSubscription.dispose()
      terminal.dispose()
      terminalRef.current = null
      fitRef.current = null
    }
  }, [connection, tab.key])

  useEffect(() => {
    const terminal = terminalRef.current
    // 测试替身可能没有 options；真实 xterm 上始终存在。
    if (terminal !== null && terminal.options !== undefined) {
      terminal.options.theme = xtermThemeFor(activeTheme)
    }
  }, [activeTheme])

  // 可见时才按容器尺寸 fit；不在这里抢焦点。
  useEffect(() => {
    if (!active) return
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

  return (
    <div
      className={`terminal-pane${active ? '' : ' hidden'}${tab.status === 'ok' ? '' : ' dim'}`}
      role="application"
      aria-label={`终端：${tab.displayName}`}
    >
      <div className="terminal-host">
        <div ref={hostRef} className="terminal-fit" />
      </div>
    </div>
  )
}
