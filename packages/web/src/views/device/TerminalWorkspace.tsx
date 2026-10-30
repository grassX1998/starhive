/**
 * Device terminal workspace (WP10, DESIGN-v2 §终端/tabs).
 *
 * One visible attachment only. Switching tab, workspace or device detaches the
 * old attachment and drops every unsent keystroke; there is deliberately no
 * pending-input queue that survives a disconnect. Reconnecting always resets
 * the terminal and waits for a fresh bounded snapshot.
 *
 * Input is observation-first: the backend `permissions` are authoritative and
 * `tty/control acquire` is an explicit transfer. `release` detaches the
 * attachment (v2 has no "stay attached but stop typing" action), so the UI
 * reconnects in observer mode after releasing.
 *
 * @module @starhive/web/views/device/TerminalWorkspace
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit'
import type { Terminal as XtermTerminal } from '@xterm/xterm'
import { Icon } from '@starhive/web-icons'
import type { StarhiveApi } from '../../api/client'
import type {
  AgentPermissionsView,
  AgentSessionView,
  DeviceV2View,
  TtyAttachResultView,
  TtyFrameView,
  TtyInputOpView,
  WorkspaceView,
} from '../../api/types'
import { describeError, errorCodeOf, shortId } from './common'

/** Lazily registered terminal module (build:term, never in the main bundle). */
interface XtermModule {
  Terminal: new (options?: Record<string, unknown>) => XtermTerminal
  FitAddon: new () => XtermFitAddon
  xtermCss: string
}

declare const require: (id: string) => unknown

const TERM_ID = '@starhive/web-term-xterm'
const POLL_MS = 250
const RESIZE_THROTTLE_MS = 100
const MIN_TERMINAL_PX = 160
const MIN_INFO_PX = 102
const MAX_INFO_PX = 300

/** One lifecycle operation held independently of any dialog (MAJOR-2). */
export interface AgentOperationCard {
  readonly id: string
  readonly kind: 'create' | 'terminate'
  readonly label: string
  readonly status: 'pending' | 'succeeded' | 'failed' | 'uncertain' | 'lost'
  readonly instanceId: string
  readonly error?: string
  readonly hint?: string
}

export interface TerminalWorkspaceProps {
  readonly api: StarhiveApi
  readonly device: DeviceV2View
  readonly workspace: WorkspaceView
  readonly tabs: readonly AgentSessionView[]
  readonly activeId: string | undefined
  readonly onActivate: (agentId: string) => void
  readonly onCloseTab: (agentId: string) => void
  readonly onCreate: () => void
  readonly onRename: (agent: AgentSessionView) => void
  readonly onTerminate: (agent: AgentSessionView) => void
  readonly onRequestWorkspace: () => void
  readonly onRefreshAgents: () => void
  readonly operations: readonly AgentOperationCard[]
  readonly onDismissOperation: (operationId: string) => void
  readonly resetKey: string
}

const ESCAPE_KEYS: ReadonlyArray<readonly [string, TtyInputOpView]> = [
  ['\x1b[A', { op: 'key', key: 'Up' }],
  ['\x1b[B', { op: 'key', key: 'Down' }],
  ['\x1b[C', { op: 'key', key: 'Right' }],
  ['\x1b[D', { op: 'key', key: 'Left' }],
  ['\x1b[H', { op: 'key', key: 'Home' }],
  ['\x1b[F', { op: 'key', key: 'End' }],
  ['\x1b[1~', { op: 'key', key: 'Home' }],
  ['\x1b[4~', { op: 'key', key: 'End' }],
  ['\x1b[2~', { op: 'key', key: 'IC' }],
  ['\x1b[3~', { op: 'key', key: 'DC' }],
  ['\x1bOA', { op: 'key', key: 'Up' }],
  ['\x1bOB', { op: 'key', key: 'Down' }],
  ['\x1bOC', { op: 'key', key: 'Right' }],
  ['\x1bOD', { op: 'key', key: 'Left' }],
  ['\x1bOH', { op: 'key', key: 'Home' }],
  ['\x1bOF', { op: 'key', key: 'End' }],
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
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Map xterm `onData` to the node-side structured whitelist (same as M3). */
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
        ops.push(match[1])
        index += match[0].length
        continue
      }
      const csi = /^\x1b\[[0-9;?]*[A-Za-z~]/.exec(rest)
      flush()
      if (csi !== null) index += csi[0].length
      else if (rest.length === 1) {
        ops.push({ op: 'key', key: 'Escape' })
        index += 1
      } else index += 1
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
    } else if (char !== '\0') literal += char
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

/**
 * Revision of the shell bundle, used to fetch its package-local term chunk.
 *
 * DSH serves a package-local chunk only at its *entry* revision
 * (`/plugins/<pkg>/client.<name>.js?rev=<entry rev>`), which is the graph row
 * revision, not the combo script revision carried by the loaded script URL.
 */
function shellRevision(): string | undefined {
  const boot = (
    window as unknown as {
      __DSH_BOOT__?: { entries?: readonly { id: string; rev: string }[] }
    }
  ).__DSH_BOOT__
  const row = boot?.entries?.find((entry) => entry.id === '@starhive/web')
  if (row !== undefined && /^[0-9a-f]+$/.test(row.rev)) return row.rev
  for (const entry of performance.getEntriesByType('resource')) {
    const name = entry.name
    if (!name.includes('@starhive/web/client.js')) continue
    const match = /[?&]rev=([0-9a-f]+)/.exec(name)
    if (match !== null) return match[1]
  }
  for (const script of document.querySelectorAll<HTMLScriptElement>('script[src]')) {
    const src = script.getAttribute('src') ?? ''
    if (!src.includes('@starhive/web/client.js')) continue
    const match = /[?&]rev=([0-9a-f]+)/.exec(src)
    if (match !== null) return match[1]
  }
  return undefined
}

let xtermModule: XtermModule | undefined
let xtermLoading: Promise<XtermModule> | undefined

/**
 * Load `@starhive/web-term-xterm` from the optional chunk produced by
 * `build:term`. The loader must register the factory before `require`, so the
 * script element is awaited; xterm never enters the main bundle.
 */
async function loadXterm(): Promise<XtermModule> {
  if (xtermModule !== undefined) return xtermModule
  try {
    xtermModule = require(TERM_ID) as XtermModule
    return xtermModule
  } catch {
    // Not registered yet: fall through to the package-local chunk.
  }
  if (xtermLoading !== undefined) return xtermLoading
  xtermLoading = (async () => {
    const rev = shellRevision()
    if (rev === undefined) {
      throw new Error('终端模块尚未注册（缺少 build:term 产物或 revision）')
    }
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script')
      script.src = `plugins/@starhive/web/client.term.js?rev=${rev}`
      script.async = true
      script.dataset.starhiveTermChunk = '1'
      script.onload = () => resolve()
      script.onerror = () => reject(new Error('终端模块加载失败（client.term.js）'))
      document.head.appendChild(script)
    })
    xtermModule = require(TERM_ID) as XtermModule
    return xtermModule
  })()
  try {
    return await xtermLoading
  } finally {
    xtermLoading = undefined
  }
}

export function TerminalWorkspace({
  api,
  device,
  workspace,
  tabs,
  activeId,
  onActivate,
  onCloseTab,
  onCreate,
  onRename,
  onTerminate,
  onRequestWorkspace,
  onRefreshAgents,
  operations,
  onDismissOperation,
  resetKey,
}: TerminalWorkspaceProps) {
  const active = tabs.find((tab) => tab.id === activeId)
  const [status, setStatus] = useState<'idle' | 'attaching' | 'attached' | 'exited' | 'error'>('idle')
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [gap, setGap] = useState<{ fromSeq: number; toSeq: number } | null>(null)
  const [owner, setOwner] = useState(false)
  const [permissions, setPermissions] = useState<AgentPermissionsView | undefined>()
  const [reattachNonce, setReattachNonce] = useState(0)
  const [infoHeight, setInfoHeight] = useState(132)
  const [maximized, setMaximized] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [cursorVisible, setCursorVisible] = useState(true)

  const hostRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<XtermTerminal | null>(null)
  const fitRef = useRef<XtermFitAddon | null>(null)
  const attachRef = useRef<TtyAttachResultView | null>(null)
  const ownerRef = useRef(false)
  const permissionRef = useRef<AgentPermissionsView | undefined>()
  const generationRef = useRef(0)
  const inputGenerationRef = useRef(0)
  const cursorRef = useRef<string | undefined>(undefined)
  const visibleRef = useRef(true)
  const pollTimerRef = useRef<number | undefined>(undefined)
  const resizeTimerRef = useRef<number | undefined>(undefined)
  const lastResizeRef = useRef(0)
  const sendChainRef = useRef<Promise<void>>(Promise.resolve())
  const draggingRef = useRef<{ startY: number; startHeight: number } | null>(null)

  ownerRef.current = owner
  permissionRef.current = permissions

  const ensureTerminal = useCallback(async (): Promise<XtermTerminal | null> => {
    if (termRef.current !== null) return termRef.current
    const host = hostRef.current
    if (host === null) return null
    const xterm = await loadXterm()
    injectXtermCss(xterm.xtermCss)
    const term = new xterm.Terminal({
      convertEol: false,
      cursorBlink: true,
      fontSize: 12,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      scrollback: 5_000,
      // Keep the true ANSI/RGB colors; the shell is light, so only the base
      // background/foreground are themed (no grayscale rewriting).
      theme: {
        background: '#ffffff',
        foreground: '#202126',
        cursor: '#202126',
        selectionBackground: '#ededf0',
      },
    })
    const fit = new xterm.FitAddon()
    term.loadAddon(fit)
    term.open(host)
    term.onData((data) => {
      if (!ownerRef.current || permissionRef.current?.input !== true) return
      if (!visibleRef.current) return
      const attachment = attachRef.current
      if (attachment === null) return
      for (const op of mapTerminalInput(data)) {
        sendChainRef.current = sendChainRef.current
          .then(async () => {
            if (attachRef.current?.attachId !== attachment.attachId) return
            await api.ttyInput(attachment.attachId, {
              ...op,
              generation: generationRef.current,
              inputGeneration: inputGenerationRef.current,
            })
          })
          .catch((caught: unknown) => {
            setNotice(describeError(caught))
          })
      }
    })
    term.onSelectionChange(() => setCursorVisible(term.hasSelection()))
    termRef.current = term
    fitRef.current = fit
    fit.fit()
    return term
  }, [api])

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
      } else if (frame.kind === 'control') {
        if (frame.inputGeneration !== undefined) inputGenerationRef.current = frame.inputGeneration
        if (frame.event === 'gap') {
          setGap({ fromSeq: frame.fromSeq ?? 0, toSeq: frame.toSeq ?? 0 })
        } else if (frame.event === 'terminated' || frame.event === 'detached') {
          setStatus('exited')
        }
      } else if (frame.kind === 'exit') {
        setStatus('exited')
      }
    }
  }, [])

  const sendResize = useCallback(
    (force = false) => {
      const attachment = attachRef.current
      if (attachment === null) return
      if (!ownerRef.current || permissionRef.current?.resize !== true) return
      const term = termRef.current
      const fit = fitRef.current
      if (term === null || fit === null) return
      const now = Date.now()
      if (!force && now - lastResizeRef.current < RESIZE_THROTTLE_MS) {
        if (resizeTimerRef.current !== undefined) window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = window.setTimeout(() => {
          resizeTimerRef.current = undefined
          sendResize(true)
        }, RESIZE_THROTTLE_MS)
        return
      }
      lastResizeRef.current = now
      fit.fit()
      const cols = Math.max(20, term.cols)
      const rows = Math.max(5, term.rows)
      drawLocalSize(term, cols, rows)
      sendChainRef.current = sendChainRef.current
        .then(async () => {
          if (attachRef.current?.attachId !== attachment.attachId) return
          await api.ttyInput(attachment.attachId, {
            op: 'resize',
            cols,
            rows,
            generation: generationRef.current,
            inputGeneration: inputGenerationRef.current,
          })
        })
        .catch((caught: unknown) => setNotice(describeError(caught)))
    },
    [api],
  )

  const requestSnapshot = useCallback(() => {
    const attachment = attachRef.current
    if (attachment === null) return
    void api
      .ttyInput(attachment.attachId, {
        op: 'snapshot',
        generation: generationRef.current,
        inputGeneration: inputGenerationRef.current,
      })
      .catch(() => undefined)
  }, [api])

  // Attach lifecycle: one attachment per (device, workspace, agent, generation).
  useEffect(() => {
    if (active === undefined) {
      setStatus('idle')
      return
    }
    let cancelled = false
    let localAttach: string | undefined

    const run = async (): Promise<void> => {
      setStatus('attaching')
      setError(null)
      setGap(null)
      setNotice(null)
      setOwner(false)
      ownerRef.current = false
      setPermissions(active.permissions)
      permissionRef.current = active.permissions
      cursorRef.current = undefined
      generationRef.current = active.generation
      inputGenerationRef.current = 0
      sendChainRef.current = Promise.resolve()
      if (!active.permissions.view) {
        setStatus('error')
        setError('没有查看该会话的权限')
        return
      }
      const term = await ensureTerminal()
      if (cancelled || term === null) return
      term.reset()
      const result = await api.ttyAttachV2({
        deviceId: device.id,
        workspaceId: workspace.id,
        agentSessionId: active.id,
        expectedGeneration: active.generation,
        mode: 'agent',
      })
      localAttach = result.attachId
      if (cancelled) {
        void api.ttyDetach(result.attachId).catch(() => undefined)
        return
      }
      attachRef.current = result
      setPermissions(result.permissions ?? active.permissions)
      permissionRef.current = result.permissions ?? active.permissions
      generationRef.current = result.generation
      inputGenerationRef.current = result.inputGeneration
      setStatus('attached')
      window.setTimeout(() => {
        fitRef.current?.fit()
        if (termRef.current !== null) drawLocalSize(termRef.current, termRef.current.cols, termRef.current.rows)
        if (ownerRef.current) sendResize(true)
      }, 0)

      const poll = async (): Promise<void> => {
        if (cancelled || attachRef.current === null) return
        if (!visibleRef.current) {
          pollTimerRef.current = window.setTimeout(() => void poll(), POLL_MS)
          return
        }
        try {
          const read = await api.ttyStream(attachRef.current.attachId, cursorRef.current)
          if (cancelled) return
          if (read.reset) {
            cursorRef.current = undefined
            termRef.current?.reset()
            requestSnapshot()
          }
          applyFrames(read.frames)
          if (read.cursor !== undefined) cursorRef.current = read.cursor
          if (read.gap !== undefined) {
            setGap(read.gap)
            requestSnapshot()
          }
          generationRef.current = read.generation
          inputGenerationRef.current = read.inputGeneration
          if (!read.attached) {
            setStatus('exited')
            return
          }
          pollTimerRef.current = window.setTimeout(() => void poll(), POLL_MS)
        } catch (caught) {
          if (cancelled) return
          const code = errorCodeOf(caught)
          if (code === 'attach_not_found' || code === 'device_offline' || code === 'stale_connection_epoch') {
            setStatus('error')
            setError(describeError(caught))
            return
          }
          setNotice(describeError(caught))
          pollTimerRef.current = window.setTimeout(() => void poll(), POLL_MS * 2)
        }
      }
      void poll()
    }

    void run().catch((caught: unknown) => {
      if (cancelled) return
      setStatus('error')
      setError(describeError(caught))
    })

    return () => {
      cancelled = true
      if (pollTimerRef.current !== undefined) window.clearTimeout(pollTimerRef.current)
      const attachment = attachRef.current
      attachRef.current = null
      ownerRef.current = false
      sendChainRef.current = Promise.resolve()
      if (attachment !== null) void api.ttyDetach(attachment.attachId).catch(() => undefined)
      else if (localAttach !== undefined) void api.ttyDetach(localAttach).catch(() => undefined)
      termRef.current?.reset()
    }
  }, [
    api,
    device.id,
    workspace.id,
    active?.id,
    active?.generation,
    active?.permissions,
    resetKey,
    reattachNonce,
    ensureTerminal,
    applyFrames,
    requestSnapshot,
    sendResize,
  ])

  // Page visibility: stop terminal polling; on return verify the attachment.
  useEffect(() => {
    const onVisibility = (): void => {
      visibleRef.current = document.visibilityState === 'visible'
      if (!visibleRef.current) {
        if (pollTimerRef.current !== undefined) window.clearTimeout(pollTimerRef.current)
        return
      }
      const attachment = attachRef.current
      if (attachment === null) return
      void api
        .ttyStream(attachment.attachId)
        .then((read) => {
          applyFrames(read.frames)
          if (read.cursor !== undefined) cursorRef.current = read.cursor
          generationRef.current = read.generation
          inputGenerationRef.current = read.inputGeneration
          if (!read.attached) {
            setStatus('exited')
            setNotice('附件已失效，请重新连接')
            return
          }
          // Resume polling from the fresh cursor.
          const tick = async (): Promise<void> => {
            if (attachRef.current === null || !visibleRef.current) return
            try {
              const next = await api.ttyStream(attachment.attachId, cursorRef.current)
              applyFrames(next.frames)
              if (next.cursor !== undefined) cursorRef.current = next.cursor
              generationRef.current = next.generation
              inputGenerationRef.current = next.inputGeneration
              pollTimerRef.current = window.setTimeout(() => void tick(), POLL_MS)
            } catch {
              pollTimerRef.current = window.setTimeout(() => void tick(), POLL_MS * 2)
            }
          }
          void tick()
        })
        .catch((caught: unknown) => {
          setNotice(describeError(caught))
        })
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [api, applyFrames])

  // ResizeObserver: fit locally always; remote resize only for the controller.
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const observer = new ResizeObserver(() => {
      if (fitRef.current === null) return
      fitRef.current.fit()
      const term = termRef.current
      if (term !== null) drawLocalSize(term, term.cols, term.rows)
      if (ownerRef.current && permissionRef.current?.resize === true) sendResize()
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [sendResize])

  // Splitter pointer + keyboard.
  useEffect(() => {
    const onMove = (event: PointerEvent): void => {
      const drag = draggingRef.current
      if (drag === null) return
      const stage = stageRef.current
      const height = stage?.getBoundingClientRect().height ?? 600
      const maxInfo = Math.max(MIN_INFO_PX, Math.min(MAX_INFO_PX, height - MIN_TERMINAL_PX))
      const next = Math.round(drag.startHeight + (drag.startY - event.clientY))
      setInfoHeight(Math.max(MIN_INFO_PX, Math.min(maxInfo, next)))
    }
    const onUp = (): void => {
      draggingRef.current = null
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [])

  const onSplitterKey = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const stage = stageRef.current
    const height = stage?.getBoundingClientRect().height ?? 600
    const maxInfo = Math.max(MIN_INFO_PX, Math.min(MAX_INFO_PX, height - MIN_TERMINAL_PX))
    const delta = event.key === 'ArrowUp' ? 16 : -16
    setInfoHeight((current) => Math.max(MIN_INFO_PX, Math.min(maxInfo, current + delta)))
  }

  const onTabKey = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target
    if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'tab') return
    if (tabs.length === 0) return
    const index = Math.max(0, tabs.findIndex((tab) => tab.id === activeId))
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else return
    event.preventDefault()
    const tab = tabs[next]
    if (tab !== undefined) onActivate(tab.id)
  }

  const acquire = async (): Promise<void> => {
    const attachment = attachRef.current
    if (attachment === null) return
    setNotice(null)
    try {
      const result = await api.ttyControl({
        attachId: attachment.attachId,
        action: 'acquire',
        generation: generationRef.current,
      })
      generationRef.current = result.generation
      inputGenerationRef.current = result.inputGeneration
      setOwner(true)
      ownerRef.current = true
      setNotice('已取得输入控制；旧观察者立即失去输入与 resize')
      window.setTimeout(() => sendResize(true), 0)
    } catch (caught) {
      setNotice(describeError(caught))
    }
  }

  const release = async (): Promise<void> => {
    const attachment = attachRef.current
    if (attachment === null) return
    setNotice(null)
    try {
      await api.ttyControl({
        attachId: attachment.attachId,
        action: 'release',
        generation: generationRef.current,
      })
    } catch (caught) {
      setNotice(describeError(caught))
    }
    // v2 release detaches the attachment: reconnect in observer mode.
    setOwner(false)
    ownerRef.current = false
    setNotice('已释放输入控制并断开附件；正在以观察模式重新连接')
    setReattachNonce((value) => value + 1)
  }

  const copySelection = async (): Promise<void> => {
    const term = termRef.current
    const selection = term?.hasSelection() === true ? (term.getSelection() ?? '') : ''
    if (selection.length === 0) {
      setNotice('没有选中内容：先在终端中 Shift 拖动选择，再显式复制')
      return
    }
    try {
      await navigator.clipboard.writeText(selection)
      setNotice('已复制终端选区')
    } catch {
      // Clipboard permission can fail; fall back to a manual selection box.
      const area = document.createElement('textarea')
      area.value = selection
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      setNotice(ok ? '已复制终端选区（降级方式）' : '复制不可用：请手动选择并复制上方文本')
    }
  }

  const activeTool = active === undefined
    ? undefined
    : device.tools.find((tool) => tool.kind === active.agentKind)
  const readOnly = active !== undefined && active.ownership !== 'managed'
  const canType = owner && permissions?.input === true && status === 'attached'
  const inputState =
    readOnly
      ? '外部只读'
      : status !== 'attached'
        ? status === 'attaching'
          ? '连接中'
          : '未连接'
        : owner
          ? '当前浏览器控制输入'
          : '观察模式'
  const disabledReason =
    readOnly
      ? '外部会话为只读镜像，不能取得控制'
      : permissions?.input !== true
        ? '后端未授予输入权限'
        : status !== 'attached'
          ? '终端未连接'
          : undefined

  return (
    <section
      ref={stageRef}
      className={`sh-device-terminal${maximized ? ' is-max' : ''}`}
      data-device-terminal
      data-device-input-state={owner ? 'owner' : 'observer'}
      data-device-terminal-status={status}
    >
      <div className="sh-device-toolbar" data-device-toolbar>
        <div className="sh-device-tabs" role="tablist" aria-label="受管会话" onKeyDown={onTabKey}>
          {tabs.map((tab) => {
            const selected = tab.id === activeId
            const external = tab.ownership !== 'managed'
            return (
              <div
                key={tab.id}
                className={`sh-device-tab-unit${selected ? ' is-current' : ''}${external ? ' is-external' : ''}`}
              >
                <button
                  type="button"
                  role="tab"
                  id={`sh-device-tab-${tab.id}`}
                  aria-selected={selected}
                  aria-controls="sh-device-terminal-panel"
                  tabIndex={selected ? 0 : -1}
                  className="sh-device-tab"
                  data-device-tab={tab.id}
                  data-device-tab-ownership={tab.ownership}
                  title={`${tab.displayName} · ${tab.state} · ${tab.streamId}`}
                  onClick={() => onActivate(tab.id)}
                >
                  <Icon id={tab.agentKind === 'claude' ? 'agent' : 'terminal'} size={13} />
                  <span className="sh-device-tab-name" data-device-tab-name>{tab.displayName}</span>
                  <span className="sh-device-tab-id">{shortId(tab.id)}</span>
                  <span
                    className={`sh-device-dot${tab.state === 'running' ? '' : ' off'}`}
                    aria-label={tab.state === 'running' ? '运行中' : tab.state}
                  />
                </button>
                {external ? (
                  <span className="sh-device-tab-badge">只读</span>
                ) : (
                  <button
                    type="button"
                    className="sh-device-tab-close"
                    data-device-detach={tab.id}
                    aria-label={`关闭 ${tab.displayName} 视图，会话继续运行`}
                    title="关闭视图，不终止进程"
                    onClick={() => onCloseTab(tab.id)}
                  >
                    <Icon id="close" size={13} />
                  </button>
                )}
              </div>
            )
          })}
          {workspace === undefined ? null : (
            <button
              type="button"
              className="sh-icon-button sh-device-new-tab"
              data-device-new
              aria-label="新建 Claude 或 Codex 会话"
              title="新建 Claude 或 Codex 会话"
              disabled={operations.some((op) => op.kind === 'create' && op.status === 'pending')}
              onClick={onCreate}
            >
              <Icon id="plus" size={15} />
            </button>
          )}
        </div>
        <div className="sh-device-tools">
          <span className="sh-device-input-state" data-device-input-control-state>
            {inputState}
          </span>
          <button
            type="button"
            className="sh-button sh-device-control-button"
            data-device-control={owner ? 'release' : 'acquire'}
            title={owner ? '释放输入控制（断开附件，重新以观察模式连接）' : disabledReason ?? '取得输入控制'}
            disabled={readOnly || status !== 'attached' || permissions?.input !== true}
            onClick={() => (owner ? void release() : void acquire())}
          >
            {owner ? '释放控制' : '取得控制'}
          </button>
          <button
            type="button"
            className="sh-button"
            data-device-copy
            title="复制终端选区（Shift 拖动选择）"
            onClick={() => void copySelection()}
          >
            <Icon id="copy" size={13} /> 复制
          </button>
          <button
            type="button"
            className="sh-button"
            data-device-maximize
            aria-pressed={maximized}
            onClick={() => setMaximized((value) => !value)}
          >
            {maximized ? '恢复' : '最大化'}
          </button>
          <div className="sh-device-menu-host">
            <button
              type="button"
              className="sh-icon-button"
              aria-label="会话操作"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((value) => !value)}
            >
              <Icon id="more" size={15} />
            </button>
            {menuOpen ? (
              <div className="sh-menu sh-device-session-menu" role="menu" aria-label="会话操作">
                <button
                  type="button"
                  role="menuitem"
                  disabled={active === undefined || readOnly || active.permissions.rename !== true}
                  onClick={() => {
                    setMenuOpen(false)
                    if (active !== undefined) onRename(active)
                  }}
                >
                  重命名展示别名
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-device-terminate
                  disabled={active === undefined || readOnly || active.permissions.terminate !== true}
                  onClick={() => {
                    setMenuOpen(false)
                    if (active !== undefined) onTerminate(active)
                  }}
                >
                  终止会话…
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {operations.length > 0 ? (
        <div className="sh-device-ops" data-device-operations aria-live="polite">
          {operations.map((operation) => (
            <div key={operation.id} className="sh-device-op" data-device-operation={operation.id}>
              <strong>
                {operation.kind === 'create' ? '创建会话' : '终止会话'} · {operation.label}
              </strong>
              <span className={`sh-badge sh-badge-${operation.status}`}>{operation.status}</span>
              <small data-device-operation-error={operation.error ?? ''}>
                {operation.error ?? operation.hint ?? `实例 ${shortId(operation.instanceId)}`}
              </small>
              {operation.status === 'pending' ? null : (
                <button
                  type="button"
                  className="sh-link"
                  onClick={() => onDismissOperation(operation.id)}
                >
                  关闭结果
                </button>
              )}
            </div>
          ))}
        </div>
      ) : null}

      <div
        id="sh-device-terminal-panel"
        role="tabpanel"
        aria-labelledby={active === undefined ? undefined : `sh-device-tab-${active.id}`}
        className="sh-device-panel"
      >
        {active === undefined ? (
          <div className="sh-device-empty" data-device-terminal-empty>
            <h2>{tabs.length === 0 ? '当前 workspace 没有已打开的会话' : '选择一个会话'}</h2>
            <p>
              {tabs.length === 0
                ? '用 + 新建 Claude 或 Codex 会话；只有后端确认成功后才出现 tab。'
                : '从上方 tabs 选择一个会话。'}
            </p>
          </div>
        ) : null}
        <div ref={hostRef} className="sh-device-xterm" data-device-xterm hidden={active === undefined} />
        {active !== undefined && status !== 'attached' ? (
          <div className="sh-device-terminal-overlay" data-device-terminal-overlay>
            <p>{status === 'attaching' ? '正在连接终端…' : status === 'exited' ? '会话已退出' : '终端未连接'}</p>
            {error !== null ? <p className="sh-device-error-text">{error}</p> : null}
          </div>
        ) : null}
        {readOnly && active !== undefined ? (
          <p className="sh-device-readonly-note" data-device-readonly-note>
            外部会话只读镜像：能力由后端权限决定，关闭视图不影响原进程；不认领、不 resize、不终止。
          </p>
        ) : null}
      </div>

      <div
        className="sh-device-splitter"
        role="separator"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label="调整终端与会话信息高度，上下键每次 16 像素"
        aria-controls="sh-device-session-info"
        aria-valuemin={MIN_INFO_PX}
        aria-valuemax={MAX_INFO_PX}
        aria-valuenow={infoHeight}
        aria-valuetext={`会话信息 ${infoHeight} 像素`}
        data-device-splitter
        onKeyDown={onSplitterKey}
        onPointerDown={(event) => {
          draggingRef.current = { startY: event.clientY, startHeight: infoHeight }
          document.body.style.userSelect = 'none'
          document.body.style.cursor = 'ns-resize'
        }}
      />

      <section
        id="sh-device-session-info"
        className="sh-device-info"
        style={{ height: `${infoHeight}px` }}
        data-device-session-info
      >
        <div className="sh-device-info-head">
          <strong>会话信息</strong>
          <div className="sh-device-info-actions">
            <button type="button" className="sh-link" data-device-refresh onClick={onRefreshAgents}>
              刷新会话
            </button>
            <button type="button" className="sh-link" data-device-change-workspace onClick={onRequestWorkspace}>
              切换目录
            </button>
            <button type="button" className="sh-link" data-device-copy-info onClick={() => void copySelection()}>
              复制选区
            </button>
          </div>
        </div>
        <dl className="sh-device-facts">
          <dt>设备 / 目录</dt>
          <dd className="sh-device-mono">
            {device.name} · {workspace.displayPath || workspace.canonicalPath}
          </dd>
          <dt>Agent</dt>
          <dd className="sh-device-mono">
            {active === undefined
              ? '—'
              : `${active.agentKind} · ${active.state} · ${active.ownership}${
                  activeTool?.version === undefined ? '' : ` · v${activeTool.version}`
                }`}
          </dd>
          <dt>认证</dt>
          <dd>
            {activeTool === undefined
              ? '—'
              : `${activeTool.authState === 'configured' ? '已配置' : activeTool.authState === 'login_required' ? '待登录' : '未知'} · ${
                  activeTool.modelConnectivity === 'verified' ? '模型已验证' : '模型调用未验证'
                }`}
          </dd>
          <dt>输入控制</dt>
          <dd data-device-info-input>
            {readOnly
              ? '外部只读，不接受输入'
              : owner
                ? '当前浏览器（你）'
                : status === 'attached'
                  ? '观察模式'
                  : '连接中断，不接受输入'}
            {gap === null ? '' : ` · 历史快照有缺口 ${gap.fromSeq}-${gap.toSeq}`}
          </dd>
          <dt>连接</dt>
          <dd>
            {status} · generation {generationRef.current} · inputGeneration{' '}
            {inputGenerationRef.current}
            {canType ? ' · 可输入' : ''}
          </dd>
        </dl>
        {notice !== null ? (
          <p className="sh-device-notice" data-device-notice aria-live="polite">
            {notice}
          </p>
        ) : null}
        {cursorVisible ? <span className="sh-sr-only">终端已有选区，可显式复制</span> : null}
      </section>
    </section>
  )
}

/** Draw a small fixed local size hint so width/height are verifiable. */
function drawLocalSize(term: XtermTerminal, cols: number, rows: number): void {
  const element = term.element
  if (element === null || element === undefined) return
  element.dataset.deviceTermSize = `${cols}x${rows}`
}
