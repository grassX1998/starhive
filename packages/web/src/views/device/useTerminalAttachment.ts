/**
 * Terminal attachment controller (WP13 split from TerminalWorkspace).
 *
 * One visible attachment only. Switching tab/workspace/device detaches the old
 * attachment and drops unsent input; there is no pending-input queue. Polling
 * stops while the page is hidden and resumes with a fresh snapshot.
 *
 * @module @starhive/web/views/device/useTerminalAttachment
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { Terminal as XtermTerminal } from '@xterm/xterm'
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit'
import type { StarhiveApi } from '../../api/client'
import type {
  AgentPermissionsView,
  AgentSessionView,
  TtyAttachResultView,
  TtyFrameView,
  TtyInputOpView,
} from '../../api/types'
import { describeError, errorCodeOf } from './common'
import { fromBase64, mapTerminalInput } from './terminal-input'
import { drawLocalSize, injectXtermCss, loadXterm } from './terminal-xterm'

const POLL_MS = 250
const RESIZE_THROTTLE_MS = 100

export type TerminalStatus = 'idle' | 'attaching' | 'attached' | 'exited' | 'error'

export interface TerminalAttachment {
  readonly status: TerminalStatus
  readonly notice: string | null
  readonly setNotice: (value: string | null) => void
  readonly error: string | null
  readonly gap: { readonly fromSeq: number; readonly toSeq: number } | null
  readonly owner: boolean
  readonly permissions: AgentPermissionsView | undefined
  readonly cursorVisible: boolean
  readonly hostRef: RefObject<HTMLDivElement>
  readonly termRef: RefObject<XtermTerminal>
  readonly generationRef: RefObject<number>
  readonly inputGenerationRef: RefObject<number>
  readonly sendResize: (force?: boolean) => void
  readonly fitLocal: () => void
  readonly acquire: () => Promise<void>
  readonly release: () => Promise<void>
  readonly copySelection: () => Promise<void>
}

export function useTerminalAttachment(options: {
  readonly api: StarhiveApi
  readonly deviceId: string
  readonly workspaceId: string
  readonly active: AgentSessionView | undefined
  readonly resetKey: string
}): TerminalAttachment {
  const { api, deviceId, workspaceId, active, resetKey } = options
  const permissionsKey =
    active === undefined
      ? ''
      : `${active.permissions.view}:${active.permissions.input}:${active.permissions.resize}:${active.permissions.terminate}:${active.permissions.rename}`
  const [status, setStatus] = useState<TerminalStatus>('idle')
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [gap, setGap] = useState<{ fromSeq: number; toSeq: number } | null>(null)
  const [owner, setOwner] = useState(false)
  const [permissions, setPermissions] = useState<AgentPermissionsView | undefined>()
  const [reattachNonce, setReattachNonce] = useState(0)
  const [cursorVisible, setCursorVisible] = useState(true)

  const hostRef = useRef<HTMLDivElement | null>(null)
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

  const fitLocal = useCallback(() => {
    fitRef.current?.fit()
    const term = termRef.current
    if (term !== null) drawLocalSize(term, term.cols, term.rows)
  }, [])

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
        deviceId,
        workspaceId,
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
        if (termRef.current !== null) {
          drawLocalSize(termRef.current, termRef.current.cols, termRef.current.rows)
        }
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
    deviceId,
    workspaceId,
    active?.id,
    active?.generation,
    permissionsKey,
    resetKey,
    reattachNonce,
    ensureTerminal,
    applyFrames,
    requestSnapshot,
    sendResize,
  ])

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

  return {
    status,
    notice,
    setNotice,
    error,
    gap,
    owner,
    permissions,
    cursorVisible,
    hostRef,
    termRef,
    generationRef,
    inputGenerationRef,
    sendResize,
    fitLocal,
    acquire,
    release,
    copySelection,
  }
}
