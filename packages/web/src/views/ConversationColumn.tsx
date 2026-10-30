/**
 * Permanent conversation column (v3, docs/21 §1.3 `web-conv`).
 *
 * The column is a **thin native-direct adapter**: session selection follows the
 * stock main-view retention (`uiWorkspace.openSession`), the transcript and
 * composer are the stock `conversation.content` factory rendered through a
 * `SessionProvider`, and naming follows the native session title/rename verbs.
 * No control conversation/task/transcript endpoint is touched here.
 *
 * Wiring mirrors `@deepseek-ai/dsh-client-ui-subagent`'s embedded chat chain:
 * the keyed `main=starhive` seat receives `SessionProvider` because it declares
 * the `starhive.chat.content` child (single, session scope); the column renders
 * that child inside `<SessionProvider session={reference}>`, and the child
 * computes the embedded phase from `useSession`/`useConversation` before
 * rendering `conversation.content`.
 *
 * The retained reference lifecycle depends only on the service identity, the
 * native selection id, and validity — never on the whole session-list snapshot
 * (retaining mutates `retainedBy`, which would otherwise re-run the effect).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ComponentType, KeyboardEvent as ReactKeyboardEvent, MutableRefObject, ReactNode } from 'react'
import { Icon } from '@starhive/web-icons'
import type {
  ConversationSnapshotView,
  LayoutService,
  SessionKitHooks,
  SessionListSnapshot,
  SessionReference,
  SessionSnapshotView,
  SessionSummaryView,
  SessionsService,
  SlotComponentProps,
  UiWorkspaceService,
  WorkspacesService,
} from '../client-context'

/** Factory-local `views` slot: the stock chat View. */
function ChatViewSeat(props: {
  renderSlot(name: string, props?: Record<string, unknown>): ReactNode
}) {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

/** Native title, falling back to the blank-session label / display title. */
function sessionTitle(row: SessionSummaryView | undefined): string {
  if (row === undefined) return '新会话'
  if (row.title !== undefined && row.title !== '') return row.title
  return row.blank ? '新会话' : row.displayTitle
}

function formatTime(ms: number): string {
  if (!Number.isFinite(ms)) return ''
  const iso = new Date(ms).toISOString()
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * `session/workspace-attach-failed` names the Session the Host already created.
 * Creation refuses to attach it to the Workspace, so the UI only surfaces the
 * id for manual recovery: it never recreates or deletes it.
 */
function workspaceAttachSessionId(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const rpcError = (error as { rpcError?: { code?: unknown; details?: unknown } }).rpcError
  if (rpcError?.code !== 'session/workspace-attach-failed') return undefined
  const details = rpcError.details
  if (typeof details !== 'object' || details === null) return undefined
  const sessionId = (details as { sessionId?: unknown }).sessionId
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined
}

/**
 * Whether the stock Conversation store holds an unsent draft for a Session.
 *
 * The conversation plugin persists one JSON document per Session at
 * `dsh.conversation.<sessionId>`, shaped `{ draft: string | { text,
 * references, command?, quotes? }, ... }` (`@deepseek-ai/dsh-client-ui-
 * conversation` `CONVERSATION_STORE_KEY`). Draft text is not a Session turn, so
 * the Host still reports the Session as `blank`; cleanup must not archive work
 * the user typed but has not sent.
 *
 * The document is a stock-private shape. An unreadable/unrecognized document
 * returns `true` (keep the Session): losing a draft is worse than keeping one
 * extra blank row.
 */
function hasNativeDraft(sessionId: string): boolean {
  if (typeof localStorage === 'undefined') return false
  let stored: unknown
  try {
    const raw = localStorage.getItem(`dsh.conversation.${sessionId}`)
    if (raw === null) return false
    stored = JSON.parse(raw)
  } catch {
    return true
  }
  if (typeof stored !== 'object' || stored === null) return true
  const draft = (stored as { draft?: unknown }).draft
  if (typeof draft === 'string') return draft.trim().length > 0
  if (typeof draft !== 'object' || draft === null) return true
  const text = (draft as { text?: unknown }).text
  const references = (draft as { references?: unknown }).references
  const command = (draft as { command?: unknown }).command
  const quotes = (draft as { quotes?: unknown }).quotes
  return (
    (typeof text === 'string' && text.trim().length > 0) ||
    (Array.isArray(references) && references.length > 0) ||
    (typeof command === 'object' && command !== null) ||
    (Array.isArray(quotes) && quotes.length > 0)
  )
}

/** A retained native selection valid for the embedded conversation. */
function useNativeSelection(
  sessions: SessionsService,
): {
  readonly list: SessionListSnapshot
  readonly selectedRow: SessionSummaryView | undefined
  readonly selectedId: string | undefined
  readonly selectedValid: boolean
  readonly reference: SessionReference | undefined
} {
  const list = useSyncExternalStore(
    sessions.list.subscribe,
    sessions.list.getSnapshot,
    sessions.list.getSnapshot,
  )

  // The stock main-view retention is the single navigation authority: read the
  // row `uiWorkspace.openSession` retained instead of keeping a local selection.
  const selectedRow = useMemo(() => {
    for (const id of list.ids) {
      const row = list.byId[id]
      if (row !== undefined && (row.retainedBy.mainView ?? 0) > 0) return row
    }
    return undefined
  }, [list])
  const selectedId = selectedRow?.id
  const selectedValid =
    selectedId !== undefined && list.phase === 'ready' && list.ids.includes(selectedId)

  // Deps are primitives only: retaining publishes a new list snapshot (with a
  // fresh retainedBy count), which must not restart this effect.
  const [reference, setReference] = useState<SessionReference | undefined>(undefined)
  useEffect(() => {
    if (!selectedValid || selectedId === undefined) {
      setReference(undefined)
      return
    }
    const retained = sessions.retain(selectedId, { source: 'starhiveChatColumn' })
    setReference(retained)
    return () => {
      retained.release()
      setReference((current) => (current === retained ? undefined : current))
    }
  }, [sessions, selectedId, selectedValid])

  return { list, selectedRow, selectedId, selectedValid, reference }
}

export interface ConversationColumnProps {
  readonly sessions: SessionsService
  readonly workspaces: WorkspacesService
  readonly uiWorkspace: UiWorkspaceService
  readonly layout: LayoutService
  /** `SessionProvider` kit prop: present because main declares a session child. */
  readonly SessionProvider: NonNullable<SessionKitHooks['SessionProvider']>
  /** `renderSlot` kit prop for the declared `starhive.chat.content` child. */
  readonly renderSlot: SlotComponentProps['renderSlot']
  /** The rail's "+" trigger, published to the shell. */
  readonly createSessionRef?: MutableRefObject<(() => void) | undefined>
  readonly onCreatingChange?: (creating: boolean) => void
}

export function ConversationColumn({
  sessions,
  workspaces,
  uiWorkspace,
  layout,
  SessionProvider,
  renderSlot,
  createSessionRef,
  onCreatingChange,
}: ConversationColumnProps) {
  const { list, selectedRow, selectedId, selectedValid, reference } = useNativeSelection(sessions)
  /**
   * Never hand the provider a reference for another (or an invalid) selection:
   * the effect cleanup releases the previous reference right after this
   * commit, and a still-mounted provider would then read a dead binding.
   */
  const activeReference =
    selectedValid && reference !== undefined && reference.sessionId === selectedId
      ? reference
      : undefined
  // The Workspace model owns the registry-global archive set; subscribe so an
  // archived blank row leaves the history without a manual refresh. Its source
  // methods use `this`, so pass closures instead of unbound method references.
  const subscribeWorkspaces = useCallback(
    (onChange: () => void) => workspaces.list.subscribe(onChange),
    [workspaces],
  )
  const readWorkspaceList = useCallback(() => workspaces.list.getSnapshot(), [workspaces])
  const workspaceList = useSyncExternalStore(
    subscribeWorkspaces,
    readWorkspaceList,
    readWorkspaceList,
  )
  const [historyOpen, setHistoryOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recovery, setRecovery] = useState<{ sessionId: string; message: string } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const pickerRef = useRef<HTMLButtonElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameStateRef = useRef<'idle' | 'editing' | 'saving'>('idle')
  const composingRef = useRef(false)
  const creatingRef = useRef(false)
  const navigateTokenRef = useRef(0)

  const reportCreating = useCallback(
    (value: boolean) => {
      setCreating(value)
      onCreatingChange?.(value)
    },
    [onCreatingChange],
  )

  const selectPanelStarhive = useCallback(() => {
    try {
      layout.selectPanel('starhive')
    } catch {
      // The keyed main registration can be replaced while the client reloads.
    }
  }, [layout])

  const cancelRename = useCallback(() => {
    renameStateRef.current = 'idle'
    composingRef.current = false
    setRenaming(false)
  }, [])

  // Switching the native selection cancels any in-flight inline edit.
  useEffect(() => {
    renameStateRef.current = 'idle'
    composingRef.current = false
    setRenaming(false)
  }, [selectedId])

  /**
   * Archive a Session the user just left when it is completely empty.
   *
   * DSH has no Session delete verb (`SessionController` exposes list/create/
   * rename/fork/prompt/... only), so Workspace archive is the strongest public
   * removal: the Host drops the row from grouping surfaces and blocks waking
   * it, while the durable log stays recoverable. Archived ids are filtered out
   * of this column's history below, which makes the blank row disappear.
   *
   * Never sweep on load/refresh: another client (another port or window) may
   * own blank Sessions in the same Workspace. Only an explicit leave action
   * cleans, and it keeps the current selection, running Sessions (the Host
   * would refuse `workspace/session-active`), Sessions with any message
   * (`blank`), and Sessions whose native draft is non-empty. Failures are
   * logged only: cleanup must never block switching.
   */
  const cleanupBlankSession = useCallback(
    async (sessionId: string | undefined) => {
      if (sessionId === undefined) return
      const row = sessions.list.getSnapshot().byId[sessionId]
      if (row === undefined || row.blank !== true || row.running) return
      // The leave action already moved mainView elsewhere; re-check so a fast
      // switch-back cannot archive the row the user is looking at again.
      if ((row.retainedBy.mainView ?? 0) > 0) return
      if (hasNativeDraft(sessionId)) return
      try {
        await workspaces.archiveSession(sessionId)
      } catch (caught) {
        console.warn(
          `[starhive-web-shell] blank session cleanup skipped for ${sessionId}`,
          caught,
        )
        return
      }
      await sessions.refresh().catch(() => undefined)
    },
    [sessions, workspaces],
  )

  /** History click: native navigation is the authority; keep the resident shell. */
  const selectSession = useCallback(
    (sessionId: string) => {
      const leavingId = selectedId
      navigateTokenRef.current += 1
      try {
        uiWorkspace.openSession(sessionId)
      } catch (caught) {
        setError(errorMessage(caught))
        return
      }
      selectPanelStarhive()
      setHistoryOpen(false)
      setError(null)
      setRecovery(null)
      // Navigation succeeded; clean the left blank Session in the background.
      if (leavingId !== undefined && leavingId !== sessionId) {
        void cleanupBlankSession(leavingId)
      }
    },
    [cleanupBlankSession, selectPanelStarhive, selectedId, uiWorkspace],
  )

  /**
   * Rail "+": ensure a Workspace, create one native Session (Host-owned id),
   * then navigate only when no later navigation superseded the request. The
   * Session being left is cleaned only after the new one is selected.
   */
  const createSession = useCallback(async () => {
    if (creatingRef.current) return
    creatingRef.current = true
    reportCreating(true)
    setError(null)
    setRecovery(null)
    const leavingId = selectedId
    const token = ++navigateTokenRef.current
    try {
      const workspaceSnapshot = workspaces.list.getSnapshot()
      let workspaceId =
        selectedId === undefined
          ? undefined
          : workspaceSnapshot.items.find((item) => item.sessionIds.includes(selectedId))
              ?.workspaceId
      if (workspaceId === undefined) {
        const prepared = await workspaces.initializeDefault()
        workspaceId = prepared?.workspaceId ?? workspaceSnapshot.items[0]?.workspaceId
      }
      if (workspaceId === undefined) {
        throw new Error('尚未准备好工作区，暂时无法新建会话')
      }
      const sessionId = await sessions.create({ workspaceId })
      if (token !== navigateTokenRef.current) return
      uiWorkspace.openSession(sessionId)
      selectPanelStarhive()
      setHistoryOpen(false)
      if (leavingId !== undefined && leavingId !== sessionId) {
        void cleanupBlankSession(leavingId)
      }
    } catch (caught) {
      const attachFailedId = workspaceAttachSessionId(caught)
      if (attachFailedId !== undefined) {
        // Do not recreate or delete: surface the Host-created id for recovery.
        setRecovery({ sessionId: attachFailedId, message: errorMessage(caught) })
        void sessions.refresh().catch(() => undefined)
      } else {
        setError(errorMessage(caught))
      }
    } finally {
      creatingRef.current = false
      reportCreating(false)
    }
  }, [
    cleanupBlankSession,
    reportCreating,
    selectPanelStarhive,
    selectedId,
    sessions,
    uiWorkspace,
    workspaces,
  ])

  useEffect(() => {
    if (createSessionRef === undefined) return
    createSessionRef.current = () => {
      void createSession()
    }
    return () => {
      createSessionRef.current = undefined
    }
  }, [createSession, createSessionRef])

  const beginRename = useCallback(() => {
    if (activeReference === undefined) return
    renameStateRef.current = 'editing'
    setRenameValue(selectedRow?.title ?? '')
    setRenaming(true)
    setHistoryOpen(false)
    window.setTimeout(() => renameInputRef.current?.select(), 0)
  }, [activeReference, selectedRow])

  /** Enter/blur commits; empty input or an unchanged title is a no-op. */
  const commitRename = useCallback(async () => {
    if (renameStateRef.current !== 'editing') return
    const retained = activeReference
    const nextTitle = renameValue.trim()
    renameStateRef.current = 'idle'
    setRenaming(false)
    if (retained === undefined) return
    if (nextTitle.length === 0 || nextTitle === (selectedRow?.title ?? '')) return
    renameStateRef.current = 'saving'
    try {
      const result = await retained.binding.session.rename(nextTitle)
      if (!result.ok) {
        setError(result.error.message)
        return
      }
      setError(null)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      renameStateRef.current = 'idle'
    }
  }, [activeReference, renameValue, selectedRow])

  const onRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        cancelRename()
        return
      }
      if (event.key !== 'Enter') return
      // An IME confirmation Enter must not submit the title.
      if (event.nativeEvent.isComposing || composingRef.current) return
      event.preventDefault()
      void commitRename()
    },
    [cancelRename, commitRename],
  )

  // Close the history popover on outside click / Escape.
  useEffect(() => {
    if (!historyOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setHistoryOpen(false)
      pickerRef.current?.focus()
    }
    const onClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest('.sh-chat-head') === null) setHistoryOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('click', onClick)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('click', onClick)
    }
  }, [historyOpen])

  const history = useMemo(() => {
    const archived = new Set(workspaceList.archivedSessionIds)
    return list.ids
      .map((id) => list.byId[id])
      .filter(
        (row): row is SessionSummaryView =>
          row !== undefined && row.origin !== 'subagent' && !archived.has(row.id),
      )
  }, [list, workspaceList])

  const title = sessionTitle(selectedRow)
  const meta =
    selectedRow === undefined
      ? '未选择会话'
      : `${selectedRow.running ? '运行中 · ' : ''}本机 · ${formatTime(selectedRow.updatedAt)}`
  const showContent = activeReference !== undefined && selectedId !== undefined

  return (
    <section className="sh-chat" data-starhive-chat aria-label="对话">
      <header className="sh-chat-head">
        <div className="sh-session-head">
          <button
            type="button"
            ref={pickerRef}
            className="sh-session-picker"
            data-starhive-session-picker
            aria-expanded={historyOpen}
            aria-controls="sh-session-history"
            onClick={() => setHistoryOpen((value) => !value)}
          >
            <span>
              <strong data-starhive-session-title>{title}</strong>
              <small>{meta}</small>
            </span>
            <Icon id="chevron-down" size={16} />
          </button>
          {selectedRow !== undefined && !renaming ? (
            <button
              type="button"
              className="sh-session-rename"
              data-starhive-action="rename-conversation"
              title="重命名会话"
              aria-label="重命名会话"
              onClick={beginRename}
            >
              <Icon id="pencil" size={14} />
            </button>
          ) : null}
          {renaming ? (
            <div className="sh-session-rename-form" data-starhive-rename-form>
              <input
                ref={renameInputRef}
                data-starhive-rename-input
                aria-label="会话标题"
                placeholder="新会话"
                value={renameValue}
                onChange={(event) => setRenameValue(event.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true
                }}
                onCompositionEnd={() => {
                  composingRef.current = false
                }}
                onBlur={() => {
                  if (!composingRef.current) void commitRename()
                }}
                onKeyDown={onRenameKeyDown}
              />
            </div>
          ) : null}
        </div>
        {historyOpen ? (
          <div id="sh-session-history" className="sh-session-history" data-starhive-session-history>
            <small>会话 · {history.length}</small>
            {history.length === 0 ? (
              <p className="sh-empty">暂无会话</p>
            ) : (
              history.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  className="sh-session-option"
                  data-starhive-session-id={row.id}
                  data-starhive-session-retain={row.retainedBy.starhiveChatColumn ?? 0}
                  data-starhive-session-main={row.retainedBy.mainView ?? 0}
                  aria-current={row.id === selectedId ? 'true' : undefined}
                  onClick={() => selectSession(row.id)}
                >
                  <strong>{sessionTitle(row)}</strong>
                  <small>
                    {row.running ? '运行中 · ' : ''}
                    {formatTime(row.updatedAt)}
                  </small>
                </button>
              ))
            )}
          </div>
        ) : null}
      </header>

      {error !== null ? (
        <p className="sh-notice sh-notice-error" data-starhive-notice="error" role="alert">
          {error}
        </p>
      ) : null}
      {recovery !== null ? (
        <div className="sh-notice sh-notice-error" data-starhive-recovery={recovery.sessionId} role="alert">
          <p>会话已创建，但未能加入工作区：{recovery.message}</p>
          <p>
            <button
              type="button"
              className="sh-link"
              data-starhive-action="open-recovered-session"
              onClick={() => selectSession(recovery.sessionId)}
            >
              打开已创建的会话
            </button>{' '}
            <button
              type="button"
              className="sh-link"
              data-starhive-action="refresh-sessions"
              onClick={() => {
                void sessions.refresh().catch(() => undefined)
                setRecovery(null)
              }}
            >
              刷新会话列表
            </button>
          </p>
        </div>
      ) : null}

      <div className="sh-chat-body" data-starhive-chat-body>
        <div className="sh-chat-embed" data-starhive-embed="conversation.content">
          {showContent ? (
            <SessionProvider session={activeReference}>{renderSlot('starhive.chat.content', {})}</SessionProvider>
          ) : (
            <p className="sh-chat-embed-empty" data-starhive-embed-empty>
              没有选中的会话。点击 + 新建，或从历史会话中选择。
            </p>
          )}
        </div>
      </div>
      {creating ? (
        <p className="sh-notice" data-starhive-creating role="status">
          正在创建会话…
        </p>
      ) : null}
    </section>
  )
}

export interface StarhiveChatContentProps extends SessionKitHooks {
  readonly sessionId: string
  readonly useSessions: NonNullable<SessionKitHooks['useSessions']>
  readonly useSession: NonNullable<SessionKitHooks['useSession']>
  readonly useConversation: NonNullable<SessionKitHooks['useConversation']>
  readonly renderFactorySlot: SlotComponentProps['renderFactorySlot']
}

/**
 * Occupant of `starhive.chat.content` (single, session scope). It sits inside
 * the explicit `SessionProvider`, so these hooks always resolve to the bound
 * native session.
 */
export function StarhiveChatContent({
  sessionId,
  useSessions,
  useSession,
  useConversation,
  renderFactorySlot,
}: StarhiveChatContentProps) {
  const session = useSession((value: SessionSnapshotView) => value)
  const conversation = useConversation((value: ConversationSnapshotView) => value)
  const summaryBlank = useSessions((state) => state.byId[sessionId]?.blank)
  const shellPhase =
    conversation.activeTargets.size > 0 ||
    (!session.blank && !session.awaitingFirstTurn) ||
    session.running
      ? 'active'
      : session.promptAttempted
        ? 'engaging'
        : 'blank'
  const settling =
    shellPhase === 'blank' && session.openState === 'loading' && summaryBlank !== true
  // Composer stays pinned to the bottom even for blank sessions (user call):
  // never request the stock hero layout; empty conversations render the normal
  // chat shell with an empty message area.
  const phase = settling ? 'settling' : 'active'

  return renderFactorySlot(
    'conversation.content',
    { variant: 'embedded', phase, hero: false },
    { slots: { views: ChatViewSeat as ComponentType<any> } },
  )
}
