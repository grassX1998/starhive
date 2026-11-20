import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { useEffect, useRef, type ReactNode } from 'react'

import type { UiConnection } from '../conn/UiConnection'
import type { TerminalTab } from '../state/appState'

const TERMINAL_THEME = {
  background: '#1b1b1f',
  foreground: '#d9d9de',
  cursor: '#d9d9de',
  cursorAccent: '#1b1b1f',
  selectionBackground: 'rgba(255,255,255,0.18)',
  black: '#1b1b1f',
  red: '#d0574c',
  green: '#2f9a5e',
  yellow: '#d39a35',
  blue: '#8fb7e8',
  magenta: '#b58bd6',
  cyan: '#67b8b0',
  white: '#d9d9de',
  brightBlack: '#8e8e96',
  brightRed: '#e0786d',
  brightGreen: '#4fbb7e',
  brightYellow: '#e7b45a',
  brightBlue: '#a9c9ef',
  brightMagenta: '#c8a4e3',
  brightCyan: '#84cfc7',
  brightWhite: '#f1f1f4',
}

export interface TerminalViewProps {
  tab: TerminalTab
  active: boolean
  connection: UiConnection
}

/** xterm + fit：二进制帧收发、resize 防抖；非正常状态不接受输入。 */
export function TerminalView({ tab, active, connection }: TerminalViewProps): ReactNode {
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const statusRef = useRef(tab.status)
  statusRef.current = tab.status
  const activeRef = useRef(active)
  activeRef.current = active

  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const terminal = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 5000,
      theme: TERMINAL_THEME,
      allowProposedApi: true,
      // FitAddon 会给未启用的 overview ruler 固定预留 14px，导致右侧多出一块空白。
      // 我们不用 overview ruler，用极小宽度让它按真实内容区计算列数。
      overviewRuler: { width: 0.01 },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    terminalRef.current = terminal
    fitRef.current = fit

    const dataSubscription = terminal.onData(data => {
      if (statusRef.current !== 'ok') return
      connection.writeTerminal(tab.key, data)
    })

    const connectionSubscription = connection.subscribe(event => {
      if (event.type === 'terminal-data' && event.key === tab.key) {
        terminal.write(event.data)
      }
    })

    const fitNow = (): void => {
      if (!activeRef.current) return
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
    const initial = setTimeout(fitNow, 0)

    return () => {
      clearTimeout(initial)
      if (resizeTimer !== undefined) clearTimeout(resizeTimer)
      observer?.disconnect()
      window.removeEventListener('resize', scheduleFit)
      connectionSubscription()
      dataSubscription.dispose()
      terminal.dispose()
      terminalRef.current = null
      fitRef.current = null
    }
  }, [connection, tab.key])

  useEffect(() => {
    if (!active) return
    const timer = setTimeout(() => {
      const terminal = terminalRef.current
      const fit = fitRef.current
      if (terminal === null || fit === null) return
      try {
        fit.fit()
      } catch {
        // 容器不可见时忽略。
      }
      if (statusRef.current === 'ok') terminal.focus()
      connection.resizeTerminal(tab.key, terminal.cols, terminal.rows)
    }, 0)
    return () => clearTimeout(timer)
  }, [active, connection, tab.key, tab.status])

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
