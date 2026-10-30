/**
 * web-term — the lower-region terminal (docs/21 §1.3, §4.4; evidence
 * `m1-exp-tty/REPORT.md`).
 *
 * **Dormant (v3 / P1).** The v3 shell no longer mounts a terminal region, and
 * the xterm factory was moved out of the default client bundle; this module and
 * its test are kept as the verified relay implementation for the P1 roadmap
 * item "终端视图恢复设计" (`docs/README.md`).
 *
 * Recovery steps when the terminal view returns:
 *   1. restore the `@starhive/web-term-xterm` entry in
 *      `packages/web/build.client.mjs` (or ship the `build:term` artifact);
 *   2. mount this component from a registered view/region with the starhive API;
 *   3. re-add the terminal tab/route in `shell/routes.ts` and `shell/AppShell.tsx`.
 *
 * Link: `tty/attach` → xterm render → poll `tty/stream` with a cursor →
 * keyboard `onData` → `tty/input`. There is deliberately **no** browser WS
 * push in M3; the transport relay already exposes a push handle for the P1
 * upgrade (see packages/web/README.md).
 *
 * xterm is bundled but lazily executed: `@starhive/web-term-xterm` is only
 * required when the terminal is first connected.
 *
 * Reconnect follows the measured tmux behaviour: reset the terminal and take a
 * fresh bounded snapshot (`attach` again). Frames are never replayed across a
 * generation; a gap from a slow poll is shown explicitly.
 *
 * @module @starhive/web/views/TerminalRegion
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit'
import type { Terminal as XtermTerminal } from '@xterm/xterm'
import type { StarhiveApi } from '../api/client'
import type {
  TtyAttachModeView,
  TtyDeviceView,
  TtyFrameView,
  TtyInputKeyView,
  TtyInputOpView,
  TtySessionView,
} from '../api/types'

/** The lazily required module surface registered as `@starhive/web-term-xterm`. */
interface XtermModule {
  Terminal: new (options?: Record<string, unknown>) => XtermTerminal
  FitAddon: new () => XtermFitAddon
  xtermCss: string
}

/** The lazy-CJS factory provides a host `require`; only this module id is used. */
declare const require: (id: string) => unknown

function loadXterm(): XtermModule {
  return require('@starhive/web-term-xterm') as XtermModule
}

const POLL_MS = 250

const ESCAPE_KEYS: ReadonlyArray<readonly [string, TtyInputKeyView]> = [
  ['\x1b[A', 'Up'],
  ['\x1b[B', 'Down'],
  ['\x1b[C', 'Right'],
  ['\x1b[D', 'Left'],
  ['\x1b[H', 'Home'],
  ['\x1b[F', 'End'],
  ['\x1b[1~', 'Home'],
  ['\x1b[4~', 'End'],
  ['\x1b[2~', 'IC'],
  ['\x1b[3~', 'DC'],
  // SS3 (application cursor mode) variants of the same keys.
  ['\x1bOA', 'Up'],
  ['\x1bOB', 'Down'],
  ['\x1bOC', 'Right'],
  ['\x1bOD', 'Left'],
  ['\x1bOH', 'Home'],
  ['\x1bOF', 'End'],
]

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/** Map xterm `onData` to the node-side structured whitelist (no raw tmux input). */
export function mapTerminalInput(data: string): TtyInputOpView[] {
  const ops: TtyInputOpView[] = []
  let literal = ''
  const flush = (): void => {
    if (literal.length === 0) return
    ops.push({ op: 'input', data: toBase64(literal) })
    literal = ''
  }

  let index = 0
  while (index < data.length) {
    const rest = data.slice(index)
    if (rest.startsWith('\x1b')) {
      const match = ESCAPE_KEYS.find(([sequence]) => rest.startsWith(sequence))
      if (match !== undefined) {
        flush()
        ops.push({ op: 'key', key: match[1] })
        index += match[0].length
        continue
      }
      const csi = /^\x1b\[[0-9;?]*[A-Za-z~]/.exec(rest)
      flush()
      if (csi !== null) {
        // Unknown CSI (e.g. modified arrows): swallowed, never forwarded raw.
        index += csi[0].length
      } else if (rest.length === 1) {
        ops.push({ op: 'key', key: 'Escape' })
        index += 1
      } else {
        index += 1
      }
      continue
    }

    const char = rest[0] as string
    if (char === '\r' || char === '\n') {
      flush()
      ops.push({ op: 'key', key: 'Enter' })
    } else if (char === '\x7f' || char === '\b') {
      flush()
      ops.push({ op: 'key', key: 'BSpace' })
    } else if (char === '\t') {
      flush()
      ops.push({ op: 'key', key: 'Tab' })
    } else if (char === '\x03') {
      flush()
      ops.push({ op: 'key', key: 'C-c' })
    } else if (char === '\x04') {
      flush()
      ops.push({ op: 'key', key: 'C-d' })
    } else if (char === '\0') {
      // Ignore NUL; the node whitelist rejects it.
    } else {
      literal += char
    }
    index += 1
  }
  flush()
  return ops
}

function injectXtermCss(css: string): void {
  if (document.querySelector('style[data-starhive-xterm="1"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.starhiveXterm = '1'
  tag.textContent = css
  document.head.appendChild(tag)
}

export function TerminalRegion({ api }: { api: StarhiveApi }) {
  const [devices, setDevices] = useState<readonly TtyDeviceView[]>([])
  const [sessions, setSessions] = useState<readonly TtySessionView[]>([])
  const [deviceId, setDeviceId] = useState('')
  const [streamId, setStreamId] = useState('')
  const [mode, setMode] = useState<TtyAttachModeView>('agent')
  const [attachId, setAttachId] = useState<string | undefined>(undefined)
  const [status, setStatus] = useState<'idle' | 'attaching' | 'attached' | 'exited' | 'error'>('idle')
  const [gap, setGap] = useState<{ fromSeq: number; toSeq: number } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const screenRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<XtermTerminal | null>(null)
  const fitRef = useRef<XtermFitAddon | null>(null)
  const attachIdRef = useRef<string | undefined>(undefined)
  const cursorRef = useRef<string | undefined>(undefined)
  const generationRef = useRef(0)
  const inputGenerationRef = useRef(0)
  const sendChainRef = useRef<Promise<void>>(Promise.resolve())
  /** The bridge epoch is only known after the first frame arrives. */
  const readyRef = useRef(false)
  const pendingOpsRef = useRef<TtyInputOpView[]>([])

  const refreshSessions = useCallback(async () => {
    try {
      const result = await api.ttySessions()
      setDevices(result.devices)
      setSessions(result.sessions)
      setDeviceId((current) => {
        if (current.length > 0) return current
        return result.devices[0]?.id ?? ''
      })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [api])

  useEffect(() => {
    void refreshSessions()
  }, [refreshSessions])

  const sendInput = useCallback(
    (op: TtyInputOpView) => {
      const currentAttach = attachIdRef.current
      if (currentAttach === undefined) return
      sendChainRef.current = sendChainRef.current
        .then(async () => {
          await api.ttyInput(currentAttach, op)
        })
        .catch((caught: unknown) => {
          setError(caught instanceof Error ? caught.message : String(caught))
        })
    },
    [api],
  )

  const enqueueInput = useCallback(
    (op: TtyInputOpView) => {
      if (attachIdRef.current === undefined) return
      // The node rejects input until the stream generation is known. Queue
      // keystrokes/resizes until the first frame fixes the epoch, then flush.
      if (!readyRef.current) {
        if (pendingOpsRef.current.length < 64) pendingOpsRef.current.push(op)
        return
      }
      sendInput(op)
    },
    [sendInput],
  )

  const sendResize = useCallback(
    (cols: number, rows: number) => {
      if (attachIdRef.current === undefined) return
      enqueueInput({ op: 'resize', cols: Math.max(20, cols), rows: Math.max(5, rows) })
    },
    [enqueueInput],
  )

  const ensureTerminal = useCallback((): XtermTerminal | null => {
    if (termRef.current !== null) return termRef.current
    const host = screenRef.current
    if (host === null) return null
    const xterm = loadXterm()
    injectXtermCss(xterm.xtermCss)
    const term = new xterm.Terminal({
      convertEol: false,
      cursorBlink: true,
      fontSize: 12,
      fontFamily: 'ui-monospace, SFMono-Regular, Consolas, Menlo, monospace',
      scrollback: 2_000,
      theme: { background: '#0b1220', foreground: '#d7e2f1', cursor: '#7dd3fc' },
    })
    const fit = new xterm.FitAddon()
    term.loadAddon(fit)
    term.open(host)
    term.onData((data) => {
      for (const op of mapTerminalInput(data)) enqueueInput(op)
    })
    term.onResize(({ cols, rows }) => sendResize(cols, rows))
    fit.fit()
    term.focus()
    termRef.current = term
    fitRef.current = fit
    return term
  }, [enqueueInput, sendResize])

  const applyFrames = useCallback((frames: readonly TtyFrameView[]) => {
    const term = termRef.current
    if (term === null) return
    for (const frame of frames) {
      generationRef.current = frame.generation
      if (frame.kind === 'output' && frame.data !== undefined) {
        term.write(fromBase64(frame.data))
      } else if (frame.kind === 'snapshot') {
        term.reset()
        if (frame.lines !== undefined && frame.lines.length > 0) {
          term.write(frame.lines.join('\r\n'))
        }
        if (frame.cursor !== undefined) {
          term.write(`\x1b[${frame.cursor.y + 1};${frame.cursor.x + 1}H`)
        }
      } else if (frame.kind === 'control') {
        if (frame.inputGeneration !== undefined) {
          inputGenerationRef.current = frame.inputGeneration
        }
        if (frame.event === 'gap') {
          setGap({ fromSeq: frame.fromSeq ?? 0, toSeq: frame.toSeq ?? 0 })
          term.write('\r\n\x1b[33m[⚠ output gap]\x1b[0m\r\n')
        } else if (frame.event === 'terminated' || frame.event === 'detached') {
          setStatus('exited')
        }
      } else if (frame.kind === 'exit') {
        setStatus('exited')
      }
    }
  }, [])

  useEffect(() => {
    if (attachId === undefined) return
    let cancelled = false
    let timer: number | undefined

    const poll = async (): Promise<void> => {
      try {
        const result = await api.ttyStream(attachId, cursorRef.current)
        if (cancelled) return
        if (result.reset) {
          cursorRef.current = undefined
          termRef.current?.reset()
        }
        applyFrames(result.frames)
        if (result.cursor !== undefined) cursorRef.current = result.cursor
        if (result.gap !== undefined) setGap(result.gap)
        generationRef.current = result.generation
        inputGenerationRef.current = result.inputGeneration
        if (!readyRef.current && (result.generation > 0 || result.frames.length > 0)) {
          readyRef.current = true
          const pending = pendingOpsRef.current.splice(0)
          for (const op of pending) sendInput(op)
        }
        if (result.frames.some((frame) => frame.kind === 'exit')) {
          setStatus('exited')
          return
        }
        timer = window.setTimeout(() => void poll(), POLL_MS)
      } catch (caught) {
        if (cancelled) return
        setError(caught instanceof Error ? caught.message : String(caught))
        setStatus('error')
      }
    }

    void poll()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [api, applyFrames, attachId, sendInput])

  useEffect(() => {
    const host = screenRef.current
    if (host === null) return
    const observer = new ResizeObserver(() => {
      fitRef.current?.fit()
      const term = termRef.current
      if (term !== null) sendResize(term.cols, term.rows)
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [sendResize])

  useEffect(() => {
    return () => {
      const current = attachIdRef.current
      attachIdRef.current = undefined
      if (current !== undefined) {
        void api.ttyDetach(current).catch(() => undefined)
      }
      termRef.current?.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [api])

  const resetLocal = (): void => {
    attachIdRef.current = undefined
    setAttachId(undefined)
    cursorRef.current = undefined
    generationRef.current = 0
    inputGenerationRef.current = 0
    readyRef.current = false
    pendingOpsRef.current.length = 0
    setGap(null)
    termRef.current?.reset()
  }

  const connect = async (): Promise<void> => {
    const target = streamId.trim()
    if (deviceId.length === 0 || target.length === 0) {
      setError('请选择设备并填写 streamId（tty:<sessionId>:<paneId>）')
      return
    }
    setError(null)
    setGap(null)
    setStatus('attaching')
    cursorRef.current = undefined
    readyRef.current = false
    pendingOpsRef.current.length = 0
    try {
      const result = await api.ttyAttach({ deviceId, streamId: target, mode })
      attachIdRef.current = result.attachId
      setAttachId(result.attachId)
      generationRef.current = result.generation
      inputGenerationRef.current = result.inputGeneration
      ensureTerminal()
      setStatus('attached')
      window.setTimeout(() => {
        const term = termRef.current
        if (term !== null) {
          fitRef.current?.fit()
          sendResize(term.cols, term.rows)
        }
      }, 0)
    } catch (caught) {
      setStatus('error')
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }

  const disconnect = async (force = false): Promise<void> => {
    const current = attachIdRef.current
    resetLocal()
    setStatus('idle')
    if (current !== undefined) {
      try {
        await api.ttyDetach(current, force)
      } catch {
        // The attachment may already be gone (terminate/exit); local state wins.
      }
    }
  }

  const reconnect = async (): Promise<void> => {
    await disconnect()
    await connect()
  }

  const terminate = async (): Promise<void> => {
    if (deviceId.length === 0 || streamId.trim().length === 0) return
    if (!window.confirm('终止该终端会话（不可恢复）？')) return
    try {
      await api.ttyTerminate({
        deviceId,
        streamId: streamId.trim(),
        ...(generationRef.current > 0 ? { generation: generationRef.current } : {}),
        reason: 'web-term',
      })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
    resetLocal()
    setStatus('idle')
  }

  const deviceSessions = sessions.filter((session) => session.deviceId === deviceId)
  const currentDevice = devices.find((device) => device.id === deviceId)
  const busy = status === 'attaching' || status === 'attached'

  return (
    <div className="sh-term" data-starhive-terminal="web-term" data-tty-status={status}>
      <div className="sh-term-bar">
        <label className="sh-term-field">
          <span>设备</span>
          <select
            data-tty-device
            value={deviceId}
            onChange={(event) => {
              setDeviceId(event.target.value)
              setStreamId('')
            }}
          >
            <option value="">选择设备</option>
            {devices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name} ({device.id}) {device.online ? '· 在线' : '· 离线'}
              </option>
            ))}
          </select>
        </label>
        <label className="sh-term-field">
          <span>已知会话</span>
          <select
            data-tty-session
            value={deviceSessions.some((session) => session.streamId === streamId) ? streamId : ''}
            onChange={(event) => setStreamId(event.target.value)}
          >
            <option value="">手动输入 streamId</option>
            {deviceSessions.map((session) => (
              <option key={`${session.deviceId}:${session.streamId}`} value={session.streamId}>
                {session.streamId} · gen {session.generation}
                {session.attached ? ' · 已连接' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="sh-term-field sh-term-field--grow">
          <span>streamId</span>
          <input
            data-tty-stream
            value={streamId}
            placeholder="tty:$0:%0"
            onChange={(event) => setStreamId(event.target.value)}
            spellCheck={false}
          />
        </label>
        <label className="sh-term-field">
          <span>模式</span>
          <select
            data-tty-mode
            value={mode}
            onChange={(event) => setMode(event.target.value as TtyAttachModeView)}
          >
            <option value="agent">agent</option>
            <option value="ops_shell">ops_shell</option>
          </select>
        </label>
        <button type="button" data-tty-attach onClick={() => void connect()} disabled={busy}>
          连接
        </button>
        <button type="button" data-tty-detach onClick={() => void disconnect()} disabled={!busy}>
          断开
        </button>
        <button type="button" data-tty-reconnect onClick={() => void reconnect()} disabled={!busy}>
          重连
        </button>
        <button type="button" data-tty-terminate onClick={() => void terminate()} disabled={!busy}>
          终止
        </button>
        {gap !== null ? (
          <span className="sh-term-gap" data-tty-gap>
            ⚠ 输出有缺口 {gap.fromSeq}-{gap.toSeq}
          </span>
        ) : null}
        <span className="sh-term-status" data-tty-status-text>
          {status}
          {currentDevice === undefined ? '' : ` · ${currentDevice.name}`}
        </span>
      </div>
      <div ref={screenRef} className="sh-term-screen" data-tty-xterm />
      {error !== null ? (
        <p className="sh-term-error" data-tty-error>
          {error}
        </p>
      ) : null}
    </div>
  )
}
