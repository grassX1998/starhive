import type { SessionInfo } from '@starhive/protocol'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { UiConnection } from '../conn/UiConnection'
import { readTextFromClipboard } from '../lib/clipboard'
import { terminalKey } from '../state/terminalKey'
import { MobileTerminalKeybar, applyTerminalModifiers } from './MobileTerminalKeybar'

export interface MobileTerminalPageProps {
  connection: UiConnection | null
  deviceId: string
  deviceHostname: string
  sessions: readonly SessionInfo[]
  initialSessionName?: string
  onBack: () => void
  onCreateShell: () => void
  onToast: (message: string) => void
}

const MAX_FALLBACK_CHARS = 32_768

/**
 * Android / 移动端全屏触控终端页：
 * - 优先挂载 `@xterm/xterm` + `@xterm/addon-fit` 完整解析 ANSI / tmux 序列并按屏宽自适应 `resizeTerminal`；
 * - 卸载或切换会话时调用 `conn.removeTerminal(termKey, true)` 彻底释放终端句柄；
 * - 键盘上方常驻 `MobileTerminalKeybar`（支持 `Ctrl`/`Alt` 锁定直接通过 `onKeyDown` 合成控制码）。
 */
export function MobileTerminalPage(props: MobileTerminalPageProps): ReactNode {
  const [activeName, setActiveName] = useState<string | undefined>(
    props.initialSessionName ?? props.sessions[0]?.name,
  )
  const [fontSize, setFontSize] = useState(12)
  const [ctrlLocked, setCtrlLocked] = useState(false)
  const [altLocked, setAltLocked] = useState(false)
  const [fallbackOutput, setFallbackOutput] = useState('')
  const [xtermReady, setXtermReady] = useState(false)
  const [cmdInput, setCmdInput] = useState('')

  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const modsRef = useRef({ ctrl: false, alt: false })
  modsRef.current = { ctrl: ctrlLocked, alt: altLocked }

  useEffect(() => {
    if (!activeName && props.sessions[0]) {
      setActiveName(props.sessions[0].name)
    }
  }, [activeName, props.sessions])

  const termKey = useMemo(
    () => (activeName ? terminalKey(props.deviceId, activeName) : null),
    [activeName, props.deviceId],
  )

  useEffect(() => {
    const conn = props.connection
    if (conn === null || termKey === null || !activeName) return

    let term: Terminal | null = null
    let fit: FitAddon | null = null
    let resizeObserver: ResizeObserver | null = null
    let rafId: number | null = null
    let initialCols = 64
    let initialRows = 24

    const fitIfVisible = (): boolean => {
      const host = hostRef.current
      if (!host || !fit || !term) return false
      if (host.clientWidth <= 0 || host.clientHeight <= 0) return false
      fit.fit()
      return term.cols > 0 && term.rows > 0
    }

    if (hostRef.current !== null && typeof window.matchMedia === 'function') {
      try {
        term = new Terminal({
          fontSize,
          cursorBlink: true,
          convertEol: false,
          scrollback: 2000,
          theme: { background: '#090b10', foreground: '#e2e8f0' },
        })
        fit = new FitAddon()
        term.loadAddon(fit)
        hostRef.current.innerHTML = ''
        term.open(hostRef.current)
        if (fitIfVisible()) {
          initialCols = Math.max(20, term.cols)
          initialRows = Math.max(8, term.rows)
        }
        termRef.current = term
        fitRef.current = fit
        setXtermReady(true)

        term.onData(data => {
          const transformed = applyTerminalModifiers(data, modsRef.current)
          conn.writeTerminal(termKey, transformed)
          if (modsRef.current.ctrl) setCtrlLocked(false)
          if (modsRef.current.alt) setAltLocked(false)
        })

        if (typeof ResizeObserver === 'function') {
          resizeObserver = new ResizeObserver(() => {
            try {
              if (fitIfVisible() && term) {
                conn.resizeTerminal(termKey, term.cols, term.rows)
              }
            } catch {
              // ignore transient layout errors
            }
          })
          resizeObserver.observe(hostRef.current)
        }
        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(() => {
            try {
              if (fitIfVisible() && term) {
                conn.resizeTerminal(termKey, term.cols, term.rows)
              }
            } catch {
              // ignore transient layout errors
            }
          })
        }
      } catch {
        term?.dispose()
        term = null
        fit = null
        setXtermReady(false)
      }
    }

    const decoder = new TextDecoder()
    setFallbackOutput('')
    conn.addTerminal({
      key: termKey,
      deviceId: props.deviceId,
      session: activeName,
      cols: initialCols,
      rows: initialRows,
    })
    // 先订阅数据再 attach，避免早期/同步到达的终端输出帧丢失。
    const unsub = conn.subscribeTerminalData(termKey, bytes => {
      if (term !== null) {
        term.write(bytes)
      } else {
        const chunk = decoder.decode(bytes, { stream: true })
        setFallbackOutput(prev => (prev + chunk).slice(-MAX_FALLBACK_CHARS))
      }
    })
    conn.attachTerminal(termKey)

    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      unsub()
      conn.removeTerminal(termKey, true)
      resizeObserver?.disconnect()
      term?.dispose()
      termRef.current = null
      fitRef.current = null
      setXtermReady(false)
    }
  }, [activeName, props.connection, props.deviceId, termKey])

  // 动态字号调节时刷新 xterm 字体并重新 fit PTY 行列数
  useEffect(() => {
    const term = termRef.current
    const fit = fitRef.current
    const host = hostRef.current
    if (!term || !fit || !host || !termKey || props.connection === null) return
    term.options.fontSize = fontSize
    try {
      if (host.clientWidth > 0 && host.clientHeight > 0) {
        fit.fit()
        if (term.cols > 0 && term.rows > 0) {
          props.connection.resizeTerminal(termKey, term.cols, term.rows)
        }
      }
    } catch {
      // ignore
    }
  }, [fontSize, props.connection, termKey])

  const sendRaw = (seq: string): void => {
    if (props.connection === null || termKey === null) return
    const transformed = applyTerminalModifiers(seq, { ctrl: ctrlLocked, alt: altLocked })
    props.connection.writeTerminal(termKey, transformed)
    if (ctrlLocked) setCtrlLocked(false)
    if (altLocked) setAltLocked(false)
  }

  const handlePaste = (): void => {
    void readTextFromClipboard().then(text => {
      if (text === null) {
        props.onToast('无法读取剪贴板，请使用输入法粘贴')
        return
      }
      if (text && props.connection !== null && termKey !== null) {
        props.connection.writeTerminal(termKey, text)
      }
    })
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="mobile-terminal-page">
      <header className="m-appbar">
        <button type="button" className="m-icon-btn" aria-label="返回" onClick={props.onBack}>
          ←
        </button>
        <div className="m-appbar-title">
          <strong>{activeName ?? '终端'}</strong>
          <small>{props.deviceHostname}</small>
        </div>
        <button
          type="button"
          className="m-icon-btn"
          aria-label="减小字号"
          onClick={() => setFontSize(s => Math.max(10, s - 1))}
        >
          A-
        </button>
        <button
          type="button"
          className="m-icon-btn"
          aria-label="增大字号"
          onClick={() => setFontSize(s => Math.min(18, s + 1))}
        >
          A+
        </button>
        <button
          type="button"
          className="m-icon-btn"
          aria-label="重连终端"
          onClick={() => {
            if (termKey) props.connection?.reopenTerminal(termKey)
          }}
        >
          ↻
        </button>
      </header>

      <div className="m-chips" style={{ padding: '8px 10px 4px' }}>
        {props.sessions.map(s => (
          <button
            key={s.name}
            type="button"
            className={`m-chip${activeName === s.name ? ' active' : ''}`}
            onClick={() => setActiveName(s.name)}
          >
            {s.name}
          </button>
        ))}
        <button type="button" className="m-chip" onClick={props.onCreateShell}>
          + 新建终端
        </button>
      </div>

      <div
        data-testid="mobile-terminal-canvas"
        style={{
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
          background: '#090b10',
          position: 'relative',
        }}
        onClick={() => (xtermReady ? termRef.current?.focus() : inputRef.current?.focus())}
      >
        {/* 独立空 DOM 容器专供 xterm 命令式挂载；保持真实盒模型尺寸（用 visibility 而非 display:none）避免首次 fit 测得 0×0 */}
        <div
          ref={hostRef}
          style={{
            position: 'absolute',
            inset: 0,
            visibility: xtermReady ? 'visible' : 'hidden',
            pointerEvents: xtermReady ? 'auto' : 'none',
          }}
        />
        {!xtermReady ? (
          <pre
            style={{
              margin: 0,
              padding: 10,
              height: '100%',
              overflow: 'auto',
              color: '#e2e8f0',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize,
              lineHeight: 1.35,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >
            {fallbackOutput || (activeName ? '已连接终端，等待输出…' : '暂无终端会话，请点击上方「+ 新建终端」')}
          </pre>
        ) : null}
      </div>

      <form
        style={{
          display: 'flex',
          gap: 6,
          padding: '6px 8px',
          background: 'var(--panel, var(--card, #151820))',
          borderTop: '1px solid var(--line, rgba(255, 255, 255, 0.08))',
        }}
        onSubmit={e => {
          e.preventDefault()
          if (!termKey || props.connection === null) return
          if (cmdInput.length > 0) {
            sendRaw(`${cmdInput}\r`)
            setCmdInput('')
          } else {
            sendRaw('\r')
          }
        }}
      >
        <input
          ref={inputRef}
          aria-label="终端输入"
          type="text"
          value={cmdInput}
          onKeyDown={e => {
            if ((ctrlLocked || altLocked) && e.key.length === 1) {
              e.preventDefault()
              sendRaw(e.key)
            }
          }}
          onChange={e => setCmdInput(e.target.value)}
          placeholder={ctrlLocked ? 'Ctrl 锁定中：按任意字母立即发送控制码' : '输入命令并回车…'}
          style={{ flex: 1, minHeight: 38, padding: '0 10px', borderRadius: 8 }}
        />
        <button type="submit" className="m-chip active" style={{ minHeight: 38 }}>
          ↵
        </button>
      </form>

      <MobileTerminalKeybar
        ctrlLocked={ctrlLocked}
        altLocked={altLocked}
        onToggleCtrl={() => setCtrlLocked(v => !v)}
        onToggleAlt={() => setAltLocked(v => !v)}
        onSendSequence={sendRaw}
        onPaste={handlePaste}
        onHideKeyboard={() => {
          inputRef.current?.blur()
          termRef.current?.blur()
        }}
      />
    </div>
  )
}
