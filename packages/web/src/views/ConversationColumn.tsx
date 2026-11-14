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
import type { ComponentType, FormEvent, KeyboardEvent as ReactKeyboardEvent, MutableRefObject, ReactNode } from 'react'
import { Icon } from '@starhive/web-icons'
import type { StarhiveApi } from '../api/client'
import type { ManagedSessionView, ProjectView } from '../api/types'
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
import { formatLocalDate, formatLocalTime } from './session-time'

/** Left-column zone selected by the rail (docs/21 §1.3 three-zone rail). */
export type SessionZone = 'chat' | 'project' | 'archive'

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
  readonly api: StarhiveApi
  /** Rail-selected left-column zone (chat / project / archive). */
  readonly zone: SessionZone
  readonly onZoneChange: (zone: SessionZone) => void
  /** `SessionProvider` kit prop: present because main declares a session child. */
  readonly SessionProvider: NonNullable<SessionKitHooks['SessionProvider']>
  /** `renderSlot` kit prop for the declared `starhive.chat.content` child. */
  readonly renderSlot: SlotComponentProps['renderSlot']
  /** The rail's "+" trigger, published to the shell. */
  readonly createSessionRef?: MutableRefObject<((agentPreset?: string) => void) | undefined>
  readonly onCreatingChange?: (creating: boolean) => void
}

/** One Session row as the left-column lists render it. */
interface SessionRowInfo {
  readonly id: string
  readonly title: string
  readonly updatedAt: number
  readonly running: boolean
  readonly pinned: boolean
  readonly projectId: string | null
  readonly projectName: string | undefined
  readonly retain: number
  readonly main: number
}

type ColumnMenu =
  | { readonly kind: 'session'; readonly id: string; readonly anchor: 'header' | 'row' }
  | { readonly kind: 'project'; readonly id: string }

type ColumnModal =
  | { readonly kind: 'copy'; readonly sessionId: string }
  | { readonly kind: 'project-name'; readonly projectId?: string }
  | { readonly kind: 'project-pick'; readonly sessionId: string }

export function ConversationColumn({
  sessions,
  workspaces,
  uiWorkspace,
  layout,
  api,
  zone,
  onZoneChange,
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
  const [menu, setMenu] = useState<ColumnMenu | null>(null)
  const [modal, setModal] = useState<ColumnModal | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [archiveSelectedId, setArchiveSelectedId] = useState<string | undefined>(undefined)
  const [projects, setProjects] = useState<readonly ProjectView[]>([])
  const [projectError, setProjectError] = useState<string | null>(null)
  const [projectExpanded, setProjectExpanded] = useState<Record<string, boolean>>({})
  const [projectOverride, setProjectOverride] = useState<Record<string, string | null>>({})
  const [managedSessions, setManagedSessions] = useState<readonly ManagedSessionView[]>([])
  const [managedError, setManagedError] = useState<string | null>(null)
  const pickerRef = useRef<HTMLButtonElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameStateRef = useRef<'idle' | 'editing' | 'saving'>('idle')
  const composingRef = useRef(false)
  const creatingRef = useRef(false)
  const navigateTokenRef = useRef(0)
  const statusTimerRef = useRef<number | undefined>(undefined)

  const notify = useCallback((message: string) => {
    setStatus(message)
    if (statusTimerRef.current !== undefined) window.clearTimeout(statusTimerRef.current)
    statusTimerRef.current = window.setTimeout(() => setStatus(null), 4200)
  }, [])

  useEffect(
    () => () => {
      if (statusTimerRef.current !== undefined) window.clearTimeout(statusTimerRef.current)
    },
    [],
  )

  const managedById = useMemo(
    () => new Map(managedSessions.map((session) => [session.sessionId, session])),
    [managedSessions],
  )

  // The native Workspace snapshot is the live archive/pin authority; the
  // control projection only enriches rows (dates, project, running).
  const archivedSet = useMemo(
    () => new Set(workspaceList.archivedSessionIds),
    [workspaceList.archivedSessionIds],
  )
  const pinnedSet = useMemo(
    () => new Set(workspaceList.pinnedSessionIds ?? []),
    [workspaceList.pinnedSessionIds],
  )

  const loadProjects = useCallback(async () => {
    try {
      const items = await api.projectsList()
      setProjects(items)
      setProjectError(null)
    } catch (caught) {
      setProjectError(errorMessage(caught))
    }
  }, [api])

  const loadManagedSessions = useCallback(async () => {
    try {
      const result = await api.sessionsManagedList()
      setManagedSessions(result.sessions ?? [])
      setManagedError(null)
    } catch (caught) {
      setManagedError(errorMessage(caught))
    }
  }, [api])

  // Row menus need projects everywhere; the managed projection feeds the lists.
  useEffect(() => {
    void loadProjects()
  }, [loadProjects])
  useEffect(() => {
    void loadManagedSessions()
    if (zone === 'project') void loadProjects()
  }, [loadManagedSessions, loadProjects, zone])

  const projectIdOf = useCallback(
    (sessionId: string): string | null => {
      if (Object.prototype.hasOwnProperty.call(projectOverride, sessionId)) {
        return projectOverride[sessionId] ?? null
      }
      return managedById.get(sessionId)?.projectId ?? null
    },
    [managedById, projectOverride],
  )

  const projectNameOf = useCallback(
    (projectId: string | null): string | undefined =>
      projectId === null ? undefined : projects.find((project) => project.id === projectId)?.name,
    [projects],
  )

  const catalogRows = useMemo(
    () =>
      list.ids
        .map((id) => list.byId[id])
        .filter(
          (row): row is SessionSummaryView => row !== undefined && row.origin !== 'subagent',
        ),
    [list],
  )
  const historyRows = useMemo(
    () => catalogRows.filter((row) => !archivedSet.has(row.id)),
    [archivedSet, catalogRows],
  )
  const archivedIds = useMemo(
    () =>
      workspaceList.archivedSessionIds.filter(
        (id) => list.byId[id]?.origin !== 'subagent',
      ),
    [list.byId, workspaceList.archivedSessionIds],
  )

  // Archived ids may be absent from the catalog; the list keeps a readable row.
  useEffect(() => {
    if (archiveSelectedId !== undefined && !archivedSet.has(archiveSelectedId)) {
      setArchiveSelectedId(undefined)
    }
  }, [archiveSelectedId, archivedSet])
  const archiveReference = useArchivedReference(sessions, zone === 'archive', archiveSelectedId)

  const rowInfoOf = useCallback(
    (row: SessionSummaryView): SessionRowInfo => {
      const managed = managedById.get(row.id)
      const projectId = projectIdOf(row.id)
      return {
        id: row.id,
        title: sessionTitle(row),
        updatedAt:
          managed === undefined ? row.updatedAt : (managed.lastPromptAt ?? managed.updatedAt),
        running: managed?.running ?? row.running,
        pinned: pinnedSet.has(row.id),
        projectId,
        projectName: projectNameOf(projectId),
        retain: row.retainedBy.starhiveChatColumn ?? 0,
        main: row.retainedBy.mainView ?? 0,
      }
    },
    [managedById, pinnedSet, projectIdOf, projectNameOf],
  )
  const archivedRowInfos: readonly SessionRowInfo[] = useMemo(
    () =>
      archivedIds.map((id) => {
        const managed = managedById.get(id)
        const row = list.byId[id]
        const projectId = projectIdOf(id)
        return {
          id,
          title: row === undefined ? id : sessionTitle(row),
          updatedAt:
            managed === undefined
              ? (row?.updatedAt ?? Number.NaN)
              : (managed.lastPromptAt ?? managed.updatedAt),
          running: managed?.running ?? row?.running ?? false,
          pinned: false,
          projectId,
          projectName: projectNameOf(projectId),
          retain:
            managed?.retainedBy.starhiveChatColumn ?? row?.retainedBy.starhiveChatColumn ?? 0,
          main: managed?.retainedBy.mainView ?? row?.retainedBy.mainView ?? 0,
        }
      }),
    [archivedIds, list.byId, managedById, projectIdOf, projectNameOf],
  )
  const selectedArchiveInfo = archivedRowInfos.find((row) => row.id === archiveSelectedId)
  const projectMembers = useCallback(
    (projectId: string) =>
      historyRows.filter((row) => projectIdOf(row.id) === projectId),
    [historyRows, projectIdOf],
  )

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
      // Manual archive already removed it; a second archive would fail.
      if (workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId)) return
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
      void loadManagedSessions()
    },
    [loadManagedSessions, sessions, workspaces],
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
      onZoneChange('chat')
      setMenu(null)
      setHistoryOpen(false)
      setError(null)
      setRecovery(null)
      // Navigation succeeded; clean the left blank Session in the background.
      if (leavingId !== undefined && leavingId !== sessionId) {
        void cleanupBlankSession(leavingId)
      }
    },
    [cleanupBlankSession, onZoneChange, selectPanelStarhive, selectedId, uiWorkspace],
  )

  /**
   * Rail "+": ensure a Workspace, create one native Session (Host-owned id),
   * then navigate only when no later navigation superseded the request. The
   * Session being left is cleaned only after the new one is selected.
   *
   * `agentPreset` (e.g. `cordis` = 创造模式) is forwarded to the Host, which
   * composes the new or reused blank Session with that preset. The embedded
   * column never renders the stock hero row, so this is the only preset entry.
   * Default entry (`+`) pins `magpie`: the embedded column hides the stock
   * preset picker, so without an explicit preset new Sessions silently fell to
   * the Host default (`cordis` in practice) and lost the six-role delegation
   * tools; pinning keeps the orchestrator composition deterministic.
   */
  const createSession = useCallback(async (agentPreset?: string) => {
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
      const sessionId = await sessions.create({
        workspaceId,
        agentPreset: agentPreset ?? 'magpie',
      })
      if (token !== navigateTokenRef.current) return
      uiWorkspace.openSession(sessionId)
      selectPanelStarhive()
      onZoneChange('chat')
      setHistoryOpen(false)
      void loadManagedSessions()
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
    loadManagedSessions,
    onZoneChange,
    reportCreating,
    selectPanelStarhive,
    selectedId,
    sessions,
    uiWorkspace,
    workspaces,
  ])

  useEffect(() => {
    if (createSessionRef === undefined) return
    createSessionRef.current = (agentPreset?: string) => {
      void createSession(agentPreset)
    }
    return () => {
      createSessionRef.current = undefined
    }
  }, [createSession, createSessionRef])

  // Menus are transient surfaces: outside click / Escape closes them.
  useEffect(() => {
    if (menu === null) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null)
    }
    const onClick = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Element && target.closest('.sh-menu') !== null) return
      if (target instanceof Element && target.closest('[data-starhive-session-more], [data-starhive-header-more], [data-starhive-project-more]') !== null) return
      setMenu(null)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('click', onClick)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('click', onClick)
    }
  }, [menu])

  const copySessionId = useCallback(
    async (sessionId: string) => {
      setMenu(null)
      try {
        if (
          typeof navigator === 'undefined' ||
          navigator.clipboard === undefined ||
          typeof navigator.clipboard.writeText !== 'function'
        ) {
          throw new Error('clipboard unavailable')
        }
        await navigator.clipboard.writeText(sessionId)
        notify(`已复制会话 ID：${sessionId}`)
      } catch {
        // file:// and permission-denied contexts cannot write the clipboard.
        setModal({ kind: 'copy', sessionId })
      }
    },
    [notify],
  )

  const togglePin = useCallback(
    async (sessionId: string) => {
      setMenu(null)
      const pinned = pinnedSet.has(sessionId)
      try {
        if (pinned) {
          await workspaces.unpinSession(sessionId)
          notify('已取消星标')
          // Unstarring resets the 7-day auto-archive clock (docs/21 §1.3).
          await api
            .clockResetRecord({ nativeSessionId: sessionId, kind: 'unstar' })
            .catch((caught) => console.warn('[starhive-web-shell] unstar clock reset failed', caught))
        } else {
          await workspaces.pinSession(sessionId)
          notify('已加星标')
        }
        void loadManagedSessions()
      } catch (caught) {
        setError(errorMessage(caught))
      }
    },
    [api, loadManagedSessions, notify, pinnedSet, workspaces],
  )

  /** One-step manual archive: archive, then jump to a fresh native Session. */
  const archiveManual = useCallback(
    async (sessionId: string) => {
      setMenu(null)
      const row = sessions.list.getSnapshot().byId[sessionId]
      if (row === undefined || row.running) return
      try {
        // Manual archive also clears the native pin (docs/21 §1.3).
        if (pinnedSet.has(sessionId)) await workspaces.unpinSession(sessionId)
        await workspaces.archiveSession(sessionId)
        notify(`已归档「${sessionTitle(row)}」，可在归档区恢复。`)
        await sessions.refresh().catch(() => undefined)
        void loadManagedSessions()
        await createSession()
      } catch (caught) {
        setError(errorMessage(caught))
        // The Host refuses running work; refresh so the row shows current state.
        void sessions.refresh().catch(() => undefined)
      }
    },
    [createSession, loadManagedSessions, notify, pinnedSet, sessions, workspaces],
  )

  const restoreArchived = useCallback(
    async (sessionId: string) => {
      try {
        await workspaces.unarchiveSession(sessionId)
        notify('已恢复；重新获得 7 天窗口')
        await api
          .clockResetRecord({ nativeSessionId: sessionId, kind: 'restore' })
          .catch((caught) => console.warn('[starhive-web-shell] restore clock reset failed', caught))
        setArchiveSelectedId(undefined)
        onZoneChange('chat')
        await sessions.refresh().catch(() => undefined)
        void loadManagedSessions()
        try {
          uiWorkspace.openSession(sessionId)
          selectPanelStarhive()
        } catch (caught) {
          setError(errorMessage(caught))
        }
      } catch (caught) {
        setError(errorMessage(caught))
      }
    },
    [api, loadManagedSessions, notify, onZoneChange, selectPanelStarhive, sessions, uiWorkspace, workspaces],
  )

  const setSessionProject = useCallback(
    async (sessionId: string, projectId: string | null) => {
      try {
        await api.sessionProjectSet({ nativeSessionId: sessionId, projectId })
        setProjectOverride((current) => ({ ...current, [sessionId]: projectId }))
        setModal(null)
        setMenu(null)
        notify(projectId === null ? '已移出项目' : '项目归属已更新')
        void loadProjects()
        void loadManagedSessions()
      } catch (caught) {
        setError(errorMessage(caught))
      }
    },
    [api, loadManagedSessions, loadProjects, notify],
  )

  const createProject = useCallback(
    async (name: string) => {
      try {
        const result = await api.projectsUpsert({ name })
        const project = result.project
        if (project !== undefined) {
          setProjects((current) => [...current.filter((item) => item.id !== project.id), project])
          setProjectExpanded((current) => ({ ...current, [project.id]: true }))
        }
        setModal(null)
        notify('项目已创建')
        void loadProjects()
      } catch (caught) {
        setError(errorMessage(caught))
      }
    },
    [api, loadProjects, notify],
  )

  const renameProject = useCallback(
    async (projectId: string, name: string) => {
      try {
        const result = await api.projectsUpsert({ projectId, name })
        const project = result.project
        if (project !== undefined) {
          setProjects((current) =>
            current.map((item) => (item.id === projectId ? { ...item, name: project.name } : item)),
          )
        } else {
          setProjects((current) =>
            current.map((item) => (item.id === projectId ? { ...item, name } : item)),
          )
        }
        setModal(null)
        notify('项目已重命名')
        void loadProjects()
      } catch (caught) {
        setError(errorMessage(caught))
      }
    },
    [api, loadProjects, notify],
  )

  const deleteProject = useCallback(
    async (projectId: string) => {
      setMenu(null)
      try {
        await api.projectsDelete(projectId)
        setProjects((current) => current.filter((item) => item.id !== projectId))
        // Deleting a Project unbinds its members; it never archives them.
        setProjectOverride((current) => {
          const next = { ...current }
          for (const row of catalogRows) {
            if (projectIdOf(row.id) === projectId) next[row.id] = null
          }
          return next
        })
        notify('项目已删除，成员会话已解绑。')
        void loadProjects()
        void loadManagedSessions()
      } catch (caught) {
        setError(errorMessage(caught))
      }
    },
    [api, catalogRows, loadManagedSessions, loadProjects, notify, projectIdOf],
  )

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

  const title = sessionTitle(selectedRow)
  const creatorMode = selectedRow?.projectionValues?.agentPreset === 'cordis'
  const meta =
    selectedRow === undefined
      ? '未选择会话'
      : `${selectedRow.running ? '运行中 · ' : ''}${creatorMode ? '创造模式 · ' : ''}本机 · ${formatLocalTime(selectedRow.updatedAt)}`
  const showContent = activeReference !== undefined && selectedId !== undefined
  const selectedInfo = selectedRow === undefined ? undefined : rowInfoOf(selectedRow)
  const selectedMenu = menu?.kind === 'session' ? menu : null
  const sessionMenuOpenFor = (id: string) =>
    selectedMenu !== null && selectedMenu.id === id && selectedMenu.anchor === 'row'

  return (
    <section className="sh-chat" data-starhive-chat aria-label="对话">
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

      {zone === 'project' ? (
        <div className="sh-zone" data-starhive-zone="project">
          <header className="sh-zone-head" data-starhive-project-head>
            <h2>项目</h2>
            <div className="sh-zone-actions">
              <small data-starhive-project-total>{projects.length}</small>
              <button
                type="button"
                className="sh-icon-button"
                data-starhive-action="project-new"
                title="新建项目"
                aria-label="新建项目"
                onClick={() => setModal({ kind: 'project-name' })}
              >
                <Icon id="plus" size={16} />
              </button>
            </div>
          </header>
          <div className="sh-zone-list" data-starhive-project-list>
            {projectError !== null || managedError !== null ? (
              <p className="sh-zone-empty" data-starhive-project-error>
                会话管理数据暂不可用：{projectError ?? managedError}
              </p>
            ) : null}
            {projects.map((project) => {
              const members = projectMembers(project.id)
              const expanded = projectExpanded[project.id] ?? false
              const projectMenuOpen = menu?.kind === 'project' && menu.id === project.id
              const toggle = () =>
                setProjectExpanded((current) => ({ ...current, [project.id]: !expanded }))
              return (
                <article className="sh-project" data-starhive-project={project.id} key={project.id}>
                  <div className="sh-project-bar">
                    <button
                      type="button"
                      className="sh-project-toggle"
                      data-starhive-project-toggle={project.id}
                      aria-expanded={expanded}
                      aria-label={expanded ? '折叠成员' : '展开成员'}
                      onClick={toggle}
                    >
                      <Icon id="chevron-right" size={15} />
                    </button>
                    <button
                      type="button"
                      className="sh-project-name"
                      data-starhive-project-open={project.id}
                      onClick={toggle}
                    >
                      <strong>{project.name}</strong>
                      <small data-starhive-project-count={project.id}>
                        {members.length} 个成员会话
                      </small>
                    </button>
                    <button
                      type="button"
                      className="sh-icon-button"
                      data-starhive-project-more={project.id}
                      title="项目操作"
                      aria-label="项目操作"
                      onClick={() =>
                        setMenu(
                          projectMenuOpen ? null : { kind: 'project', id: project.id },
                        )
                      }
                    >
                      <Icon id="more" />
                    </button>
                  </div>
                  {projectMenuOpen ? (
                    <div className="sh-menu" data-starhive-project-menu={project.id}>
                      <button
                        type="button"
                        data-starhive-project-rename={project.id}
                        onClick={() => {
                          setMenu(null)
                          setModal({ kind: 'project-name', projectId: project.id })
                        }}
                      >
                        重命名
                      </button>
                      <button
                        type="button"
                        data-starhive-project-delete={project.id}
                        onClick={() => void deleteProject(project.id)}
                      >
                        删除项目
                      </button>
                    </div>
                  ) : null}
                  {expanded ? (
                    <div className="sh-project-members" data-starhive-project-members={project.id}>
                      {members.length === 0 ? (
                        <p className="sh-project-empty">暂无成员会话</p>
                      ) : (
                        members.map((row) => (
                          <SessionRowView
                            key={row.id}
                            info={rowInfoOf(row)}
                            menuOpen={sessionMenuOpenFor(row.id)}
                            exemptLabel="项目豁免"
                            onOpen={() => selectSession(row.id)}
                            onPin={() => void togglePin(row.id)}
                            onCopy={() => void copySessionId(row.id)}
                            onMore={() =>
                              setMenu({ kind: 'session', id: row.id, anchor: 'row' })
                            }
                            onSetProject={(id) => {
                              setMenu(null)
                              setModal({ kind: 'project-pick', sessionId: id })
                            }}
                            onArchive={(id) => void archiveManual(id)}
                          />
                        ))
                      )}
                    </div>
                  ) : null}
                </article>
              )
            })}
            {projects.length === 0 && projectError === null ? (
              <p className="sh-zone-empty" data-starhive-project-empty>
                还没有项目。点击右上角新建。
              </p>
            ) : null}
          </div>
        </div>
      ) : zone === 'archive' && selectedArchiveInfo !== undefined ? (
        <>
          <header className="sh-chat-head" data-starhive-archive-head>
            <div className="sh-session-head">
              <button
                type="button"
                className="sh-session-picker"
                data-starhive-archive-back
                aria-expanded={false}
                onClick={() => setArchiveSelectedId(undefined)}
              >
                <span>
                  <strong data-starhive-session-title>{selectedArchiveInfo.title}</strong>
                  <small>只读历史 · 点击返回归档列表</small>
                </span>
                <Icon id="chevron-down" size={16} />
              </button>
              <div className="sh-session-tools">
                <button
                  type="button"
                  className="sh-icon-button"
                  data-starhive-archive-copy={selectedArchiveInfo.id}
                  title="复制会话 ID"
                  aria-label="复制会话 ID"
                  onClick={() => void copySessionId(selectedArchiveInfo.id)}
                >
                  <Icon id="copy" />
                </button>
                <button
                  type="button"
                  className="sh-icon-button"
                  data-starhive-archive-restore={selectedArchiveInfo.id}
                  title="恢复会话"
                  aria-label="恢复会话"
                  onClick={() => void restoreArchived(selectedArchiveInfo.id)}
                >
                  <Icon id="restore" />
                </button>
              </div>
            </div>
          </header>
          <div className="sh-archive-note" data-starhive-archive-note>
            <strong>已归档 · 只读</strong>
            <p>归档不会删除记录；恢复后重新获得 7 天窗口。</p>
            <button
              type="button"
              data-starhive-action="archive-restore"
              onClick={() => void restoreArchived(selectedArchiveInfo.id)}
            >
              恢复会话
            </button>
          </div>
          <div className="sh-chat-body" data-starhive-chat-body>
            <div
              className="sh-chat-embed sh-chat-embed-archived"
              data-starhive-embed="conversation.content"
              data-starhive-readonly="true"
            >
              {archiveReference !== undefined ? (
                <SessionProvider session={archiveReference}>
                  {renderSlot('starhive.chat.content', {})}
                </SessionProvider>
              ) : (
                <p className="sh-chat-embed-empty" data-starhive-archive-unavailable>
                  无法打开归档会话内容。
                </p>
              )}
            </div>
          </div>
          <div className="sh-archive-foot">此会话已归档，输入与发送入口均已隐藏。</div>
        </>
      ) : zone === 'archive' ? (
        <div className="sh-zone" data-starhive-zone="archive">
          <header className="sh-zone-head" data-starhive-archive-head>
            <h2>归档</h2>
            <small data-starhive-archive-count>{archivedRowInfos.length} 个会话</small>
          </header>
          <div className="sh-zone-list" data-starhive-archive-list>
            {archivedRowInfos.length === 0 ? (
              <p className="sh-zone-empty" data-starhive-archive-empty>
                归档区是空的。
              </p>
            ) : (
              archivedRowInfos.map((info) => (
                <div
                  className="sh-session-row"
                  data-starhive-archive-row={info.id}
                  data-starhive-time={info.updatedAt}
                  key={info.id}
                >
                  <button
                    type="button"
                    className="sh-session-open"
                    data-starhive-archive-open={info.id}
                    onClick={() => setArchiveSelectedId(info.id)}
                  >
                    <strong>{info.title}</strong>
                  </button>
                  <div className="sh-session-row-tools">
                    <button
                      type="button"
                      className="sh-icon-button"
                      data-starhive-archive-copy={info.id}
                      title="复制会话 ID"
                      aria-label="复制会话 ID"
                      onClick={() => void copySessionId(info.id)}
                    >
                      <Icon id="copy" />
                    </button>
                    <button
                      type="button"
                      className="sh-icon-button"
                      data-starhive-archive-restore={info.id}
                      title="恢复会话"
                      aria-label="恢复会话"
                      onClick={() => void restoreArchived(info.id)}
                    >
                      <Icon id="restore" />
                    </button>
                    <span className="sh-time-tag">{formatLocalDate(info.updatedAt)}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <>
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
              {selectedInfo !== undefined && !renaming ? (
                <div className="sh-session-tools">
                  <button
                    type="button"
                    className="sh-icon-button"
                    data-starhive-header-star
                    title={selectedInfo.pinned ? '取消星标' : '星标'}
                    aria-label={selectedInfo.pinned ? '取消星标' : '星标'}
                    aria-pressed={selectedInfo.pinned}
                    onClick={() => void togglePin(selectedInfo.id)}
                  >
                    <Icon
                      id="star"
                      className={`sh-star${selectedInfo.pinned ? ' on' : ''}`}
                    />
                  </button>
                  <button
                    type="button"
                    className="sh-icon-button"
                    data-starhive-header-copy
                    title="复制会话 ID"
                    aria-label="复制会话 ID"
                    onClick={() => void copySessionId(selectedInfo.id)}
                  >
                    <Icon id="copy" />
                  </button>
                  <button
                    type="button"
                    className="sh-icon-button"
                    data-starhive-header-more
                    title="会话操作"
                    aria-label="会话操作"
                    onClick={() =>
                      setMenu(
                        menu?.kind === 'session' && menu.anchor === 'header'
                          ? null
                          : { kind: 'session', id: selectedInfo.id, anchor: 'header' },
                      )
                    }
                  >
                    <Icon id="more" />
                  </button>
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
                </div>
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
            {selectedMenu?.anchor === 'header' && selectedRow !== undefined ? (
              <SessionActionsMenu
                info={rowInfoOf(selectedRow)}
                onSetProject={(id) => {
                  setMenu(null)
                  setModal({ kind: 'project-pick', sessionId: id })
                }}
                onArchive={(id) => void archiveManual(id)}
              />
            ) : null}
            {historyOpen ? (
              <div id="sh-session-history" className="sh-session-history" data-starhive-session-history>
                <small className="sh-list-caption">会话 · {historyRows.length}</small>
                {historyRows.length === 0 ? (
                  <p className="sh-empty">暂无会话</p>
                ) : (
                  historyRows.map((row) => (
                    <SessionRowView
                      key={row.id}
                      info={rowInfoOf(row)}
                      current={row.id === selectedId}
                      menuOpen={sessionMenuOpenFor(row.id)}
                      onOpen={() => selectSession(row.id)}
                      onPin={() => void togglePin(row.id)}
                      onCopy={() => void copySessionId(row.id)}
                      onMore={() => setMenu({ kind: 'session', id: row.id, anchor: 'row' })}
                      onSetProject={(id) => {
                        setMenu(null)
                        setModal({ kind: 'project-pick', sessionId: id })
                      }}
                      onArchive={(id) => void archiveManual(id)}
                    />
                  ))
                )}
              </div>
            ) : null}
          </header>

          <div className="sh-chat-body" data-starhive-chat-body>
            <div className="sh-chat-embed" data-starhive-embed="conversation.content">
              {showContent ? (
                <SessionProvider session={activeReference}>
                  {renderSlot('starhive.chat.content', {})}
                </SessionProvider>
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
        </>
      )}

      {modal !== null ? (
        <ManagementModal
          key={`${modal.kind}:${modal.kind === 'project-name' ? (modal.projectId ?? 'new') : 'sessionId' in modal ? modal.sessionId : ''}`}
          state={modal}
          projects={projects}
          currentProjectId={
            modal.kind === 'project-pick' ? projectIdOf(modal.sessionId) : null
          }
          onClose={() => setModal(null)}
          onCreateProject={(name) => void createProject(name)}
          onRenameProject={(projectId, name) => void renameProject(projectId, name)}
          onPickProject={(projectId) => {
            if (modal.kind === 'project-pick') void setSessionProject(modal.sessionId, projectId)
          }}
        />
      ) : null}
      {status !== null ? (
        <p className="sh-toast" data-starhive-toast role="status">
          {status}
        </p>
      ) : null}
    </section>
  )
}

/** Retain an archived Session directly: the main-view navigation refuses archived rows. */
function useArchivedReference(
  sessions: SessionsService,
  active: boolean,
  sessionId: string | undefined,
): SessionReference | undefined {
  const [reference, setReference] = useState<SessionReference | undefined>(undefined)
  useEffect(() => {
    if (!active || sessionId === undefined) {
      setReference(undefined)
      return
    }
    let retained: SessionReference
    try {
      retained = sessions.retain(sessionId, { source: 'starhiveArchiveView' })
    } catch {
      setReference(undefined)
      return
    }
    setReference(retained)
    return () => {
      retained.release()
      setReference((current) => (current === retained ? undefined : current))
    }
  }, [active, sessionId, sessions])
  return reference
}

/** Shared row actions menu (session header and history rows). */
function SessionActionsMenu({
  info,
  onSetProject,
  onArchive,
}: {
  info: SessionRowInfo
  onSetProject: (sessionId: string) => void
  onArchive: (sessionId: string) => void
}) {
  return (
    <div className="sh-menu" data-starhive-session-menu={info.id}>
      <button
        type="button"
        data-starhive-action="session-set-project"
        onClick={() => onSetProject(info.id)}
      >
        {info.projectId === null ? '加入项目' : '调整项目归属'}
      </button>
      <button
        type="button"
        data-starhive-action="session-archive"
        disabled={info.running}
        onClick={() => onArchive(info.id)}
      >
        {info.running ? '归档会话（运行中，暂不可归档）' : '归档会话'}
      </button>
    </div>
  )
}

/** A 26px single-line Session row with star / copy / more / local date tag. */
function SessionRowView({
  info,
  current = false,
  menuOpen = false,
  exemptLabel,
  onOpen,
  onPin,
  onCopy,
  onMore,
  onSetProject,
  onArchive,
}: {
  info: SessionRowInfo
  current?: boolean
  menuOpen?: boolean
  exemptLabel?: string
  onOpen: () => void
  onPin: () => void
  onCopy: () => void
  onMore: () => void
  onSetProject: (sessionId: string) => void
  onArchive: (sessionId: string) => void
}) {
  return (
    <div
      className="sh-session-row"
      data-starhive-session-row={info.id}
      data-starhive-time={info.updatedAt}
    >
      <button
        type="button"
        className="sh-session-open"
        data-starhive-session-id={info.id}
        data-starhive-session-retain={info.retain}
        data-starhive-session-main={info.main}
        aria-current={current ? 'true' : undefined}
        onClick={onOpen}
      >
        <strong>{info.title}</strong>
      </button>
      <div className="sh-session-row-tools">
        <button
          type="button"
          className="sh-icon-button"
          data-starhive-session-star={info.id}
          data-starhive-session-pinned={info.pinned ? 'true' : 'false'}
          title={info.pinned ? '取消星标' : '星标'}
          aria-label={info.pinned ? '取消星标' : '星标'}
          aria-pressed={info.pinned}
          onClick={onPin}
        >
          <Icon id="star" className={`sh-star${info.pinned ? ' on' : ''}`} />
        </button>
        <button
          type="button"
          className="sh-icon-button"
          data-starhive-session-copy={info.id}
          title="复制会话 ID"
          aria-label="复制会话 ID"
          onClick={onCopy}
        >
          <Icon id="copy" />
        </button>
        <button
          type="button"
          className="sh-icon-button"
          data-starhive-session-more={info.id}
          title="会话操作"
          aria-label="会话操作"
          onClick={onMore}
        >
          <Icon id="more" />
        </button>
        {exemptLabel !== undefined ? (
          <span className="sh-badge-exempt" data-starhive-project-exempt={info.projectId ?? ''}>
            {exemptLabel}
          </span>
        ) : null}
        <span className="sh-time-tag" data-starhive-session-date>
          {formatLocalDate(info.updatedAt)}
        </span>
      </div>
      {menuOpen ? (
        <SessionActionsMenu info={info} onSetProject={onSetProject} onArchive={onArchive} />
      ) : null}
    </div>
  )
}

/** Small management modal: copy fallback, project name, project picker. */
function ManagementModal({
  state,
  projects,
  currentProjectId,
  onClose,
  onCreateProject,
  onRenameProject,
  onPickProject,
}: {
  state: ColumnModal
  projects: readonly ProjectView[]
  currentProjectId: string | null
  onClose: () => void
  onCreateProject: (name: string) => void
  onRenameProject: (projectId: string, name: string) => void
  onPickProject: (projectId: string | null) => void
}) {
  const initialName =
    state.kind === 'project-name' && state.projectId !== undefined
      ? (projects.find((project) => project.id === state.projectId)?.name ?? '')
      : ''
  const [name, setName] = useState(initialName)
  const [projectId, setProjectId] = useState(currentProjectId ?? '')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (state.kind === 'project-name') {
      const next = name.trim()
      if (next.length === 0) return
      if (state.projectId === undefined) onCreateProject(next)
      else onRenameProject(state.projectId, next)
      return
    }
    if (state.kind === 'project-pick') {
      onPickProject(projectId === '' ? null : projectId)
    }
  }

  let title = '复制会话 ID'
  if (state.kind === 'project-name') title = state.projectId === undefined ? '新建项目' : '重命名项目'
  else if (state.kind === 'project-pick') title = '加入项目'

  return (
    <div
      className="sh-modal-backdrop"
      data-starhive-modal={state.kind}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <form className="sh-modal" onSubmit={submit}>
        <h2>{title}</h2>
        {state.kind === 'copy' ? (
          <>
            <p className="sh-modal-note">
              当前环境不允许剪贴板写入，请复制下方会话 ID。
            </p>
            <input
              ref={inputRef}
              data-starhive-copy-fallback-input
              aria-label="会话 ID"
              readOnly
              value={state.sessionId}
            />
            <div className="sh-modal-actions">
              <button type="button" className="sh-button" onClick={onClose}>
                关闭
              </button>
            </div>
          </>
        ) : null}
        {state.kind === 'project-name' ? (
          <>
            <label htmlFor="sh-project-name">项目名称</label>
            <input
              id="sh-project-name"
              ref={inputRef}
              data-starhive-project-name-input
              maxLength={60}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <div className="sh-modal-actions">
              <button type="button" className="sh-button" onClick={onClose}>
                取消
              </button>
              <button
                type="submit"
                className="sh-button sh-button-primary"
                data-starhive-project-save
                disabled={name.trim().length === 0}
              >
                保存
              </button>
            </div>
          </>
        ) : null}
        {state.kind === 'project-pick' ? (
          <>
            <p className="sh-modal-note">
              一个会话至多归属一个项目；项目仅作为会话组织，不挂场景。
            </p>
            <label htmlFor="sh-project-pick">项目</label>
            <select
              id="sh-project-pick"
              data-starhive-project-pick
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              <option value="">不属于项目</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
            <div className="sh-modal-actions">
              <button type="button" className="sh-button" onClick={onClose}>
                取消
              </button>
              <button
                type="submit"
                className="sh-button sh-button-primary"
                data-starhive-project-pick-save
              >
                保存
              </button>
            </div>
          </>
        ) : null}
      </form>
    </div>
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
