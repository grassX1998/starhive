import type {
  ChatAttachment,
  ChatEngine,
  ChatSummary,
  DeviceSummary,
  Project,
  SessionInfo,
  SessionKind,
} from '@starhive/protocol'
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'

import type { ConnectionEvent, UiConnection } from '../../conn/UiConnection'
import {
  CHAT_COLUMN_UI,
  CHAT_ENGINE_DESCRIPTION,
  CHAT_UI,
  KIND_LABEL,
  SHELL_UI,
  deviceCapAvailable,
  relativeTime,
  sessionDisplayName,
  sessionKindAvailable,
} from '../../copy'
import { Icon } from '../../icons'
import { Modal } from '../Modal'
import { TerminalHost } from '../project/TerminalHost'
import { TerminalStatusStrip } from '../project/TerminalStatusStrip'
import { terminalTabFor, type TerminalRuntime } from '../project/terminalTab'
import { projectForCwd, type ShellIdentity } from '../../state/projects'
import { terminalKey } from '../../state/terminalKey'
import { keyForProject, type WorkspacePatch } from '../../state/workspaceState'
import type { CatalogSheetKind } from './CatalogSheet'
import { ChatSession } from './ChatSession'
import {
  CHAT_TERMINAL_KINDS,
  MANAGED_CHAT_ENGINES,
  engineState,
  engineStateHint,
  modesForEngine,
  pickerEngines,
  readChatSeenSeq,
  readLastEngine,
  sameShellIdentity,
  writeChatSeenSeq,
  writeLastEngine,
} from './chatCache'

export { modesForEngine }

export interface ChatListEntry {
  id: string
  engine: ChatEngine
  title: string
  time: string
  pending?: boolean
}

export interface ChatColumnHandle {
  /** 从编辑器「引用此文件 / 引用选区」加入当前对话的输入区。 */
  attach: (attachment: ChatAttachment) => void
}

export interface ChatColumnProps {
  deviceId: string
  projectPath: string
  projectName: string
  device: DeviceSummary | undefined
  /** 全部项目列表，用于按 cwd 的最长前缀归属过滤对话。 */
  projects: readonly Project[]
  width: number
  collapsed: boolean
  sidebarVisible: boolean
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite?: boolean
  activeChatId: string | null
  /** 对话列中当前激活的终端模式会话。 */
  activeChatTerminal?: ShellIdentity | null
  /** 归属本项目的终端模式会话（claude / opencode / agy / codex）。 */
  terminalSessions?: readonly SessionInfo[]
  labels?: Map<string, string>
  runtime?: Record<string, TerminalRuntime>
  /** 对话列当前是否真实可见（非活跃项目/收起/窄屏其他页签为 false）。 */
  chatVisible?: boolean
  onPatch: (patch: WorkspacePatch) => void
  onShowSidebar: () => void
  onNotice: (message: string) => void
  onOpenDiff: (path: string) => void
  onOpenEngineSettings: () => void
  onOpenUpdates: () => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onCreateTerminal?: (kind: SessionKind) => void
  onReconnectTerminal?: (key: string) => void
  onTerminalMenu?: (event: ReactMouseEvent, session: SessionInfo) => void
  /** 读取编辑器当前文件/选区（含未保存内容）；没有可引用内容时返回 null。 */
  requestAttachment: () => ChatAttachment | null
  /** 已加载的项目文件路径，用于输入区的 @ 提及补全。 */
  listMentionFiles?: () => readonly string[]
}

/**
 * 项目工作区最左侧的对话列（§8.4）。
 *
 * 对话列表 = `chat.list` 按 `projectForCwd` 过滤到当前项目；新建/切换对话走
 * `chat.create` / `chat.subscribe`；移除项目只解除归属，不结束对话。
 */
export const ChatColumn = forwardRef<ChatColumnHandle, ChatColumnProps>(
  function ChatColumn(props, ref): ReactNode {
    const [chats, setChats] = useState<ChatSummary[]>([])
    const [loaded, setLoaded] = useState(false)
    const [titles, setTitles] = useState<Record<string, string>>({})
    const [attachments, setAttachments] = useState<ChatAttachment[]>([])
    const [menuOpen, setMenuOpen] = useState(false)
    const [newMenuOpen, setNewMenuOpen] = useState(false)
    const [creating, setCreating] = useState<ChatEngine | null>(null)
    const [historySearch, setHistorySearch] = useState('')
    const [historyTab, setHistoryTab] = useState<'active' | 'archived'>('active')
    const [archiveConfirm, setArchiveConfirm] = useState<{ chat: ChatSummary; label: string } | null>(null)
    const [archiving, setArchiving] = useState(false)
    const [renamingId, setRenamingId] = useState<string | null>(null)
    const [renameDraft, setRenameDraft] = useState('')
    const [sheet, setSheet] = useState<CatalogSheetKind | null>(null)
    const [prefill, setPrefill] = useState<{ seq: number; text: string } | null>(null)
    const [terminalDismissed, setTerminalDismissed] = useState(false)
    const prefillSeq = useRef(0)
    const menuRef = useRef<HTMLDivElement>(null)
    const newMenuRef = useRef<HTMLDivElement>(null)
    const listGen = useRef(0)
    const pendingActive = useRef<string | null>(null)

    const chatCapable = deviceCapAvailable(props.device, 'chat')
    const online = props.device?.status === 'online'
    const ready = props.connectionOpen && online && chatCapable

    const belongsToProject = useCallback(
      (chat: ChatSummary): boolean => {
        const owner = projectForCwd(props.projects, props.deviceId, chat.cwd, props.device?.home)
        if (owner === undefined) return false
        return keyForProject(owner) === keyForProject({ deviceId: props.deviceId, path: props.projectPath })
      },
      [props.projects, props.deviceId, props.device?.home, props.projectPath],
    )

    const refreshList = useCallback(async (): Promise<void> => {
      const connection = props.connection
      if (connection === null || !ready) return
      const gen = ++listGen.current
      try {
        const all: ChatSummary[] = []
        let cursor: string | undefined
        for (let page = 0; page < 20; page += 1) {
          const result = await connection.listChats(props.deviceId, {
            includeClosed: true,
            includeArchived: true,
            ...(cursor === undefined ? {} : { cursor }),
          })
          all.push(...result.chats)
          cursor = result.nextCursor
          if (cursor === undefined) break
        }
        if (listGen.current !== gen) return
        setChats(all.filter(belongsToProject).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)))
        setLoaded(true)
      } catch {
        if (listGen.current !== gen) return
        setLoaded(true)
        props.onNotice(CHAT_UI.listFailed)
      }
    }, [belongsToProject, props.connection, props.deviceId, props.onNotice, ready])

    useEffect(() => {
      if (!ready) {
        setLoaded(false)
        return
      }
      void refreshList()
    }, [ready, refreshList])

    useEffect(() => {
      const connection = props.connection
      if (connection === null) return
      return connection.subscribe((event: ConnectionEvent) => {
        if (event.type === 'chats-changed' && event.deviceId === props.deviceId) {
          void refreshList()
        }
        if (
          event.type === 'device' &&
          event.device.deviceId === props.deviceId &&
          event.device.status === 'online'
        ) {
          void refreshList()
        }
      })
    }, [props.connection, props.deviceId, refreshList])

    useEffect(() => {
      if (props.activeChatTerminal != null) setTerminalDismissed(false)
    }, [props.activeChatTerminal])

    useEffect(() => {
      setTerminalDismissed(false)
    }, [props.deviceId, props.projectPath])

    const active = chats.find(chat => chat.chatId === props.activeChatId)
    const activeChats = chats.filter(chat => chat.archived !== true)
    const archivedChats = chats.filter(chat => chat.archived === true)
    const terminalSessions = props.terminalSessions ?? []
    const explicitTerminal =
      props.activeChatTerminal == null
        ? undefined
        : terminalSessions.find(session => sameShellIdentity(session, props.activeChatTerminal!))
    const autoTerminal =
      explicitTerminal === undefined &&
      !terminalDismissed &&
      terminalSessions.length > 0 &&
      (!chatCapable || (loaded && active === undefined && activeChats.length === 0))
        ? terminalSessions[0]
        : undefined
    const activeTerminal = explicitTerminal ?? autoTerminal
    const canWriteTerminal = (props.canWrite ?? true) && props.connectionOpen && online

    useEffect(() => {
      if (active !== undefined && activeTerminal === undefined) {
        writeChatSeenSeq(active.chatId, active.lastSeq)
      }
    }, [active, activeTerminal])

    // 列表到位后修复持久化的 activeChatId：不存在就清空，空项目有对话则选最近一条非归档对话。
    useEffect(() => {
      if (!loaded) return
      if (props.activeChatId !== null && !chats.some(chat => chat.chatId === props.activeChatId)) {
        // 刚创建的对话可能还没出现在列表里：不要在这段窗口把它清掉。
        if (pendingActive.current === props.activeChatId) return
        props.onPatch({ activeChatId: activeChats[0]?.chatId ?? null })
        return
      }
      if (props.activeChatId !== null) pendingActive.current = null
      if (props.activeChatId === null && props.activeChatTerminal == null && activeChats.length > 0) {
        props.onPatch({ activeChatId: activeChats[0]?.chatId ?? null })
      }
    }, [loaded, chats, activeChats, props.activeChatId, props.activeChatTerminal, props.onPatch])

    useEffect(() => {
      if (!menuOpen && !newMenuOpen) return
      const close = (event: MouseEvent): void => {
        const target = event.target as Node
        if (menuRef.current?.contains(target) === true) return
        if (newMenuRef.current?.contains(target) === true) return
        setMenuOpen(false)
        setNewMenuOpen(false)
      }
      const escape = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
          setMenuOpen(false)
          setNewMenuOpen(false)
        }
      }
      document.addEventListener('mousedown', close)
      document.addEventListener('keydown', escape)
      return () => {
        document.removeEventListener('mousedown', close)
        document.removeEventListener('keydown', escape)
      }
    }, [menuOpen, newMenuOpen])

    const addAttachment = useCallback(
      (attachment: ChatAttachment) => {
        props.onPatch({ layout: { chatCollapsed: false } })
        setAttachments(current =>
          current.some(
            item =>
              item.path === attachment.path &&
              item.startLine === attachment.startLine &&
              item.endLine === attachment.endLine,
          )
            ? current
            : [...current, attachment],
        )
      },
      [props.onPatch],
    )

    useImperativeHandle(
      ref,
      () => ({
        attach: addAttachment,
      }),
      [addAttachment],
    )

    const attachFromEditor = useCallback(() => {
      const attachment = props.requestAttachment()
      if (attachment === null) {
        props.onNotice(CHAT_UI.noAttachment)
        return
      }
      addAttachment(attachment)
    }, [addAttachment, props.requestAttachment, props.onNotice])

    const createChat = useCallback(
      (engine: ChatEngine): void => {
        const connection = props.connection
        if (connection === null || !ready) return
        if (engineState(props.device, engine) !== 'ready') {
          props.onNotice(CHAT_UI.engineNotReady)
          return
        }
        setCreating(engine)
        setMenuOpen(false)
        setNewMenuOpen(false)
        void connection
          .createChat(props.deviceId, engine, props.projectPath)
          .then(result => {
            writeLastEngine(engine)
            pendingActive.current = result.chatId
            setTerminalDismissed(true)
            props.onPatch(
              props.activeChatTerminal != null
                ? { activeChatId: result.chatId, activeChatTerminal: null }
                : { activeChatId: result.chatId },
            )
            void refreshList()
          })
          .catch(() => props.onNotice(CHAT_UI.createFailed))
          .finally(() => setCreating(null))
      },
      [
        props.activeChatTerminal,
        props.connection,
        props.device,
        props.deviceId,
        props.onNotice,
        props.onPatch,
        props.projectPath,
        ready,
        refreshList,
      ],
    )

    const engineItem = (
      engine: ChatEngine,
      options: { inMenu: boolean; disabledByCap: boolean },
    ): ReactNode => {
      const state = engineState(props.device, engine)
      const disabled = options.disabledByCap || !ready || state !== 'ready' || creating !== null
      const hint = options.disabledByCap
        ? CHAT_UI.oldDeviceTitle
        : state === 'ready'
          ? ready
            ? CHAT_ENGINE_DESCRIPTION[engine]
            : CHAT_UI.offlineBar
          : engineStateHint(state, engine)
      if (options.inMenu) {
        return (
          <button
            key={engine}
            type="button"
            role="menuitem"
            className="mi"
            disabled={disabled}
            title={hint}
            onClick={() => createChat(engine)}
          >
            <Icon name={engine} />
            {KIND_LABEL[engine]}
            {state === 'ready' ? null : <small>{engineStateHint(state, engine)}</small>}
          </button>
        )
      }
      return (
        <button
          key={engine}
          type="button"
          className="ecard"
          disabled={disabled}
          title={hint}
          onClick={() => createChat(engine)}
        >
          <Icon name={engine} />
          {KIND_LABEL[engine]}
          {state === 'ready' ? null : <small>{engineStateHint(state, engine)}</small>}
        </button>
      )
    }

    const pending = chats.some(chat => chat.pendingApprovals > 0)
    const lastEngine = readLastEngine()

    const terminalMenuSection = (): ReactNode => {
      if (props.onCreateTerminal === undefined) return null
      return (
        <>
          <div className="msep" />
          <div className="mg">{CHAT_UI.newTerminalChatInProject(props.projectName)}</div>
          {CHAT_TERMINAL_KINDS.map(kind => {
            const installed = sessionKindAvailable(props.device, kind)
            return (
              <button
                key={`term-${kind}`}
                type="button"
                role="menuitem"
                className="mi"
                disabled={!canWriteTerminal || !installed}
                onClick={() => {
                  setMenuOpen(false)
                  setNewMenuOpen(false)
                  props.onCreateTerminal?.(kind)
                }}
              >
                <Icon name={kind} />
                {SHELL_UI.create(KIND_LABEL[kind])}
                {installed ? <span className="ckind">{CHAT_UI.terminalModeBadge}</span> : <small>未安装</small>}
              </button>
            )
          })}
        </>
      )
    }

    const newMenu = (): ReactNode => (
      <div className="menu cmenu" role="menu" aria-label={CHAT_UI.newChat}>
        <div className="mg">{CHAT_UI.newChatInProject(props.projectName)}</div>
        {chatCapable ? (
          pickerEngines(props.device).map(engine => engineItem(engine, { inMenu: true, disabledByCap: false }))
        ) : (
          <div className="mg muted">{CHAT_UI.oldDeviceTitle}</div>
        )}
        {terminalMenuSection()}
      </div>
    )

    if (props.collapsed) {
      const engine = activeTerminal?.kind ?? active?.engine ?? lastEngine
      return (
        <aside className="chat-col rail" style={{ width: 36 }} aria-label={CHAT_COLUMN_UI.label}>
          {props.sidebarVisible ? null : (
            <button
              type="button"
              className="ib"
              title={CHAT_COLUMN_UI.label}
              aria-label="显示侧栏"
              onClick={props.onShowSidebar}
            >
              <Icon name="side" />
            </button>
          )}
          <button
            type="button"
            className="ib rail-expand"
            title={CHAT_COLUMN_UI.expand}
            aria-label={CHAT_COLUMN_UI.expand}
            onClick={() => props.onPatch({ layout: { chatCollapsed: false } })}
          >
            <Icon name={engine} />
            {pending ? <span className="dot warn pulse rail-dot" aria-hidden="true" /> : null}
          </button>
        </aside>
      )
    }

    const activeTerminalLabel =
      activeTerminal === undefined
        ? undefined
        : props.labels?.get(terminalKey(props.deviceId, activeTerminal.name)) ??
          props.labels?.get(activeTerminal.name) ??
          sessionDisplayName(activeTerminal)
    const activeTerminalTab =
      activeTerminal === undefined
        ? undefined
        : terminalTabFor(
            props.deviceId,
            activeTerminal,
            activeTerminalLabel ?? sessionDisplayName(activeTerminal),
            props.runtime?.[terminalKey(props.deviceId, activeTerminal.name)],
            online,
            props.connectionOpen,
          )

    let body: ReactNode
    if (activeTerminal !== undefined && activeTerminalTab !== undefined) {
      body = (
        <div className="chat-term-body">
          <TerminalStatusStrip
            tab={activeTerminalTab}
            connectionOpen={props.connectionOpen}
            device={props.device}
            onReconnect={() => props.onReconnectTerminal?.(activeTerminalTab.key)}
            onClose={() => {
              setTerminalDismissed(true)
              if (props.activeChatTerminal != null) props.onPatch({ activeChatTerminal: null })
            }}
          />
          {props.connection === null ? null : (
            <TerminalHost
              tab={activeTerminalTab}
              connection={props.connection}
              visible={props.chatVisible ?? true}
            />
          )}
        </div>
      )
    } else if (!chatCapable) {
      const update = props.device?.updateAvailable
      body = (
        <div className="cempty">
          <div className="oldcard">
            <Icon name="claude" />
            <b>{CHAT_UI.oldDeviceTitle}</b>
            <p>{CHAT_UI.oldDeviceBody}</p>
            <button
              type="button"
              className="btn sm pri"
              onClick={() => {
                if (update === undefined) props.onOpenUpdates()
                else props.onDeviceUpdate(props.deviceId, update.version)
              }}
            >
              {update === undefined ? CHAT_UI.viewUpdates : CHAT_UI.updateTo(update.version)}
            </button>
          </div>
        </div>
      )
    } else if (active !== undefined) {
      const activeState = engineState(props.device, active.engine)
      body = (
        <>
          {activeState === 'ready' ? null : (
            <div className="cbreak warn" role="status">
              <Icon name="warn" />
              <span className="grow">
                {active.engine === 'agy'
                  ? CHAT_UI.systemEngineMissing
                  : activeState === 'failed'
                    ? CHAT_UI.engineFailedHint
                    : activeState === 'installing'
                      ? CHAT_UI.engineInstallingHint
                      : CHAT_UI.engineFailedHint}
              </span>
              {active.engine === 'agy' ? null : (
                <button type="button" className="btn sm" onClick={props.onOpenEngineSettings}>
                  {CHAT_UI.openEngineSettings}
                </button>
              )}
            </div>
          )}
          <ChatSession
            key={`${active.chatId}:${active.engine}`}
            connection={props.connection}
            deviceId={props.deviceId}
            chatId={active.chatId}
            engine={active.engine}
            summary={active}
            connectionOpen={props.connectionOpen}
            deviceOnline={online}
            deviceHome={props.device?.home}
            attachments={attachments}
            onClearAttachments={() => setAttachments([])}
            onRemoveAttachment={index =>
              setAttachments(current => current.filter((_, cursor) => cursor !== index))
            }
            onAttach={attachFromEditor}
            onTitle={title => setTitles(current => ({ ...current, [active.chatId]: title }))}
            onOpenDiff={props.onOpenDiff}
            onOpenEngineSettings={props.onOpenEngineSettings}
            onNotice={props.onNotice}
            mentionFiles={props.listMentionFiles?.() ?? []}
            sheet={sheet}
            onSetSheet={setSheet}
            prefill={prefill}
            onPrefill={text => {
              prefillSeq.current += 1
              setPrefill({ seq: prefillSeq.current, text })
            }}
            onSelectChat={(nextChatId, restoredInput) => {
              pendingActive.current = nextChatId
              if (restoredInput !== undefined && restoredInput !== '') {
                prefillSeq.current += 1
                setPrefill({ seq: prefillSeq.current, text: restoredInput })
              }
              props.onPatch({ activeChatId: nextChatId })
              void refreshList()
            }}
          />
        </>
      )
    } else if (!ready) {
      body = (
        <div className="cempty">
          <Icon name="claude" />
          <b>{CHAT_UI.offlineBar}</b>
          <p>{CHAT_COLUMN_UI.unavailableBody}</p>
        </div>
      )
    } else {
      // 「引擎版本」只能处理托管引擎；系统引擎缺失时不给这个入口。
      const notReady = MANAGED_CHAT_ENGINES.filter(engine => engineState(props.device, engine) !== 'ready')
      body = (
        <div className="cempty">
          <Icon name="claude" />
          <b>{CHAT_COLUMN_UI.emptyTitle}</b>
          <div className="ecards">
            {pickerEngines(props.device).map(engine => engineItem(engine, { inMenu: false, disabledByCap: false }))}
          </div>
          <p>{CHAT_COLUMN_UI.emptyHint(props.projectPath)}</p>
          {props.onCreateTerminal === undefined ? null : (
            <div className="cempty-term">
              <span className="cempty-term-title">{CHAT_UI.terminalModeEmptyHint}</span>
              <div className="cempty-term-row">
                {CHAT_TERMINAL_KINDS.map(kind => {
                  const installed = sessionKindAvailable(props.device, kind)
                  return (
                    <button
                      key={`empty-term-${kind}`}
                      type="button"
                      className="btn sm"
                      disabled={!canWriteTerminal || !installed}
                      onClick={() => props.onCreateTerminal?.(kind)}
                    >
                      <Icon name={kind} />
                      {KIND_LABEL[kind]}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
          {notReady.length === 0 ? null : (
            <button type="button" className="btn sm" onClick={props.onOpenEngineSettings}>
              {CHAT_UI.openEngineSettings}
            </button>
          )}
          {loaded ? null : <p>{CHAT_UI.engineInstallingHint}</p>}
        </div>
      )
    }

    const current = active
    const currentTitle =
      current === undefined
        ? CHAT_COLUMN_UI.title
        : titles[current.chatId] ?? current.title ?? KIND_LABEL[current.engine]
    const otherUnread = chats.some(
      chat =>
        chat.chatId !== props.activeChatId &&
        chat.archived !== true &&
        (chat.pendingApprovals > 0 || chat.lastSeq > readChatSeenSeq(chat.chatId)),
    )
    const tabList = historyTab === 'archived' ? archivedChats : activeChats
    const query = historySearch.trim().toLowerCase()
    const visibleChats = tabList.filter(chat => {
      if (query === '') return true
      const label = (titles[chat.chatId] ?? chat.title ?? KIND_LABEL[chat.engine]).toLowerCase()
      return label.includes(query) || KIND_LABEL[chat.engine].toLowerCase().includes(query)
    })

    const submitRename = (chatId: string): void => {
      const connection = props.connection
      const nextTitle = renameDraft.trim()
      setRenamingId(null)
      if (connection === null || nextTitle === '') return
      void connection
        .chatRename(props.deviceId, chatId, nextTitle)
        .then(() => {
          setTitles(prev => ({ ...prev, [chatId]: nextTitle }))
          void refreshList()
        })
        .catch(() => props.onNotice(CHAT_UI.historyRenameFailed))
    }

    const toggleArchive = (chat: ChatSummary, chatLabel: string): void => {
      const connection = props.connection
      if (connection === null) return
      const targetArchived = chat.archived !== true
      if (targetArchived && chat.closedAt === undefined) {
        setMenuOpen(false)
        setArchiveConfirm({ chat, label: chatLabel })
        return
      }
      void connection
        .chatArchive(props.deviceId, chat.chatId, targetArchived)
        .then(() => {
          if (targetArchived && props.activeChatId === chat.chatId) {
            props.onPatch({ activeChatId: null })
          }
          void refreshList()
        })
        .catch(() => props.onNotice(CHAT_UI.historyArchiveFailed))
    }

    const confirmCloseAndArchive = async (): Promise<void> => {
      const connection = props.connection
      const target = archiveConfirm
      if (connection === null || target === null || archiving) return
      setArchiving(true)
      try {
        try {
          await connection.closeChat(props.deviceId, target.chat.chatId)
        } catch {
          props.onNotice(CHAT_UI.closeChatFailed)
          return
        }
        if (props.activeChatId === target.chat.chatId) {
          props.onPatch({ activeChatId: null })
        }
        try {
          await connection.chatArchive(props.deviceId, target.chat.chatId, true)
        } catch {
          props.onNotice(CHAT_UI.historyArchiveFailed)
        }
        setArchiveConfirm(null)
        void refreshList()
      } finally {
        setArchiving(false)
      }
    }

    return (
      <aside
        className="chat-col"
        style={{ width: props.width }}
        aria-label={CHAT_COLUMN_UI.label}
        data-focus-region="chat"
      >
        <div className="chead">
          {props.sidebarVisible ? null : (
            <button
              type="button"
              className="ib"
              title="显示侧栏"
              aria-label="显示侧栏"
              onClick={props.onShowSidebar}
            >
              <Icon name="side" />
            </button>
          )}
          <div className="csw-wrap" ref={menuRef}>
            <button
              type="button"
              className="csw"
              data-chat-focus
              title={CHAT_COLUMN_UI.switchTitle}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={!chatCapable && terminalSessions.length === 0 && props.onCreateTerminal === undefined}
              onClick={() => setMenuOpen(open => !open)}
              onContextMenu={event => {
                if (activeTerminal !== undefined) props.onTerminalMenu?.(event, activeTerminal)
              }}
            >
              <Icon name={activeTerminal?.kind ?? current?.engine ?? lastEngine} />
              <b>
                {activeTerminal !== undefined
                  ? KIND_LABEL[activeTerminal.kind]
                  : current === undefined
                    ? CHAT_COLUMN_UI.title
                    : KIND_LABEL[current.engine]}
              </b>
              {activeTerminal !== undefined ? (
                <>
                  <span className="t">{activeTerminalLabel}</span>
                  <span className="ckind">{CHAT_UI.terminalModeBadge}</span>
                </>
              ) : current === undefined ? null : (
                <span className="t">{currentTitle}</span>
              )}
              {otherUnread ? (
                <span className="dot unread" title={CHAT_UI.historyUnread} aria-label={CHAT_UI.historyUnread} />
              ) : null}
              <Icon name="chev" className={menuOpen ? 'chev open' : 'chev'} />
            </button>
            {menuOpen ? (
              <div className="menu cmenu chist" role="menu" aria-label={CHAT_COLUMN_UI.switchTitle}>
                {terminalSessions.length > 0 ? (
                  <>
                    <div className="mg">{CHAT_UI.terminalChats}</div>
                    {terminalSessions.map(session => {
                      const label =
                        props.labels?.get(terminalKey(props.deviceId, session.name)) ??
                        props.labels?.get(session.name) ??
                        sessionDisplayName(session)
                      const selected =
                        activeTerminal !== undefined &&
                        sameShellIdentity(session, {
                          name: activeTerminal.name,
                          createdAt: activeTerminal.createdAt,
                        })
                      return (
                        <div
                          key={`${session.name}\u0000${session.createdAt}`}
                          className={`chi${selected ? ' on' : ''}`}
                          onContextMenu={event => props.onTerminalMenu?.(event, session)}
                        >
                          <button
                            type="button"
                            role="menuitem"
                            className={`mi${selected ? ' on' : ''}`}
                            style={{ flex: 1, minWidth: 0 }}
                              onClick={() => {
                                setMenuOpen(false)
                                setTerminalDismissed(false)
                                props.onPatch({
                                  activeChatTerminal: {
                                    name: session.name,
                                    createdAt: session.createdAt,
                                  },
                                })
                              }}
                          >
                            <Icon name={session.kind} />
                            <span className="grow">{label}</span>
                            <span className="ckind">{CHAT_UI.terminalModeBadge}</span>
                          </button>
                          {props.onTerminalMenu === undefined ? null : (
                            <span className="acts">
                              <button
                                type="button"
                                className="ib"
                                title={CHAT_UI.endTerminalSession}
                                aria-label={`${CHAT_UI.endTerminalSession} ${label}`}
                                onClick={event => {
                                  event.stopPropagation()
                                  setMenuOpen(false)
                                  props.onTerminalMenu?.(event, session)
                                }}
                              >
                                <Icon name="more" />
                              </button>
                            </span>
                          )}
                        </div>
                      )
                    })}
                    <div className="msep" />
                  </>
                ) : null}
                {chats.length > 0 ? (
                  <>
                    <div className="search">
                      <Icon name="search" />
                      <input
                        type="search"
                        value={historySearch}
                        placeholder={CHAT_UI.historySearchPlaceholder}
                        aria-label={CHAT_UI.historySearchPlaceholder}
                        onChange={event => setHistorySearch(event.target.value)}
                      />
                    </div>
                    <div className="ccard-acts" style={{ padding: '2px 4px 6px' }}>
                      <span className="cseg">
                        <button
                          type="button"
                          className={historyTab === 'active' ? 'on' : ''}
                          onClick={() => setHistoryTab('active')}
                        >
                          {CHAT_UI.historyActiveTab} ({activeChats.length})
                        </button>
                        <button
                          type="button"
                          className={historyTab === 'archived' ? 'on' : ''}
                          onClick={() => setHistoryTab('archived')}
                        >
                          {CHAT_UI.historyArchivedTab} ({archivedChats.length})
                        </button>
                      </span>
                    </div>
                    <div className="mg">{CHAT_UI.projectChats}</div>
                    {visibleChats.length === 0 ? (
                      <div className="mg muted">{CHAT_UI.historyNoMatch}</div>
                    ) : (
                      visibleChats.map(chat => {
                        const chatLabel =
                          titles[chat.chatId] ?? chat.title ?? KIND_LABEL[chat.engine]
                        const unread =
                          chat.chatId !== props.activeChatId &&
                          chat.lastSeq > readChatSeenSeq(chat.chatId)
                        if (renamingId === chat.chatId) {
                          return (
                            <div className="chi" key={chat.chatId}>
                              <Icon name={chat.engine} />
                              <input
                                type="text"
                                value={renameDraft}
                                aria-label={CHAT_UI.historyRename}
                                onChange={event => setRenameDraft(event.target.value)}
                                onKeyDown={event => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault()
                                    submitRename(chat.chatId)
                                  } else if (event.key === 'Escape') {
                                    event.preventDefault()
                                    setRenamingId(null)
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="btn sm pri"
                                onClick={() => submitRename(chat.chatId)}
                              >
                                {CHAT_UI.historyRenameSave}
                              </button>
                              <button
                                type="button"
                                className="btn sm ghost"
                                onClick={() => setRenamingId(null)}
                              >
                                {CHAT_UI.historyRenameCancel}
                              </button>
                            </div>
                          )
                        }
                        return (
                          <div
                            key={chat.chatId}
                            className={`chi${chat.chatId === props.activeChatId ? ' on' : ''}`}
                          >
                            <button
                              type="button"
                              role="menuitem"
                              className={`mi${chat.chatId === props.activeChatId ? ' on' : ''}`}
                              style={{ flex: 1, minWidth: 0 }}
                              onClick={() => {
                                setMenuOpen(false)
                                setTerminalDismissed(true)
                                writeChatSeenSeq(chat.chatId, chat.lastSeq)
                                props.onPatch(
                                  props.activeChatTerminal != null
                                    ? { activeChatId: chat.chatId, activeChatTerminal: null }
                                    : { activeChatId: chat.chatId },
                                )
                              }}
                            >
                              <Icon name={chat.engine} />
                              <span className="grow">{chatLabel}</span>
                              {unread ? (
                                <span
                                  className="dot unread"
                                  title={CHAT_UI.historyUnread}
                                  aria-label={CHAT_UI.historyUnread}
                                />
                              ) : null}
                              <small>{relativeTime(chat.updatedAt)}</small>
                              {chat.pendingApprovals > 0 ? <span className="dot warn pulse" /> : null}
                            </button>
                            {typeof props.connection?.chatRename === 'function' ? (
                              <span className="acts">
                                <button
                                  type="button"
                                  className="ib"
                                  title={CHAT_UI.historyRename}
                                  aria-label={`${CHAT_UI.historyRename} ${chatLabel}`}
                                  onClick={event => {
                                    event.stopPropagation()
                                    setRenamingId(chat.chatId)
                                    setRenameDraft(chatLabel)
                                  }}
                                >
                                  <Icon name="pencil" />
                                </button>
                                <button
                                  type="button"
                                  className="ib"
                                  title={
                                    chat.archived === true
                                      ? CHAT_UI.historyUnarchive
                                      : CHAT_UI.historyArchive
                                  }
                                  aria-label={`${chat.archived === true ? CHAT_UI.historyUnarchive : CHAT_UI.historyArchive} ${chatLabel}`}
                                  onClick={event => {
                                    event.stopPropagation()
                                    toggleArchive(chat, chatLabel)
                                  }}
                                >
                                  <Icon name="archive" />
                                </button>
                              </span>
                            ) : null}
                          </div>
                        )
                      })
                    )}
                    <div className="msep" />
                  </>
                ) : null}
                {activeTerminal !== undefined ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="mi"
                      onClick={() => {
                        setMenuOpen(false)
                        setTerminalDismissed(true)
                        if (props.activeChatTerminal != null) props.onPatch({ activeChatTerminal: null })
                      }}
                    >
                      <Icon name={current?.engine ?? lastEngine} />
                      <span className="grow">{CHAT_UI.exitTerminalView}</span>
                    </button>
                    {props.onTerminalMenu !== undefined ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="mi"
                        onClick={event => {
                          setMenuOpen(false)
                          props.onTerminalMenu?.(event, activeTerminal)
                        }}
                      >
                        <Icon name="more" />
                        <span className="grow">{CHAT_UI.endTerminalSession}</span>
                      </button>
                    ) : null}
                    <div className="msep" />
                  </>
                ) : props.activeChatId !== null && ready ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="mi"
                      onClick={() => {
                        setMenuOpen(false)
                        const connection = props.connection
                        const chatId = props.activeChatId
                        if (connection === null || chatId === null) return
                        if (!window.confirm(CHAT_UI.closeChatConfirm)) return
                        void connection
                          .closeChat(props.deviceId, chatId)
                          .then(() => {
                            props.onPatch({ activeChatId: null })
                            void refreshList()
                          })
                          .catch(() => props.onNotice(CHAT_UI.closeChatFailed))
                      }}
                    >
                      <Icon name="x" />
                      <span className="grow">{CHAT_UI.closeChat}</span>
                    </button>
                    <div className="msep" />
                  </>
                ) : null}
                <div className="mg">{CHAT_UI.newChatInProject(props.projectName)}</div>
                {chatCapable ? (
                  pickerEngines(props.device).map(engine => engineItem(engine, { inMenu: true, disabledByCap: false }))
                ) : (
                  <div className="mg muted">{CHAT_UI.oldDeviceTitle}</div>
                )}
                {terminalMenuSection()}
              </div>
            ) : null}
          </div>
          {activeTerminal === undefined && current !== undefined && ready ? (
            <button
              type="button"
              className="cchg"
              title={CHAT_UI.sheetChangesTitle}
              aria-label={CHAT_UI.changesButton}
              onClick={() => setSheet(prev => (prev === 'changes' ? null : 'changes'))}
            >
              <Icon name="diff" />
              {CHAT_UI.changesButton}
            </button>
          ) : null}
          <div className="cnew-wrap" ref={newMenuRef}>
            <button
              type="button"
              className="ib"
              title={CHAT_UI.newChatTitle(KIND_LABEL[lastEngine])}
              aria-label={CHAT_UI.newChat}
              aria-haspopup="menu"
              aria-expanded={newMenuOpen}
              disabled={(!chatCapable || !ready) && (!canWriteTerminal || props.onCreateTerminal === undefined)}
              onClick={() => setNewMenuOpen(open => !open)}
            >
              <Icon name="plus" />
            </button>
            {newMenuOpen ? newMenu() : null}
          </div>
          <button
            type="button"
            className="ib"
            title={CHAT_UI.collapse}
            aria-label={CHAT_UI.collapse}
            onClick={() => props.onPatch({ layout: { chatCollapsed: true } })}
          >
            <Icon name="collapse" />
          </button>
        </div>
        {body}
        {archiveConfirm === null ? null : (
          <Modal
            label={CHAT_UI.historyArchiveConfirmTitle}
            onClose={() => {
              if (!archiving) setArchiveConfirm(null)
            }}
          >
            <div className="dh">
              <h2>{CHAT_UI.historyArchiveConfirmTitle}</h2>
              <button
                type="button"
                className="ib"
                disabled={archiving}
                aria-label="关闭"
                onClick={() => setArchiveConfirm(null)}
              >
                <Icon name="x" />
              </button>
            </div>
            <div className="db">
              <p style={{ margin: 0 }}>{CHAT_UI.historyArchiveConfirmBody(archiveConfirm.label)}</p>
            </div>
            <div className="df">
              <button
                type="button"
                className="btn"
                disabled={archiving}
                onClick={() => setArchiveConfirm(null)}
              >
                {CHAT_UI.historyArchiveConfirmCancel}
              </button>
              <button
                type="button"
                className="btn danger"
                disabled={archiving}
                onClick={() => {
                  void confirmCloseAndArchive()
                }}
              >
                {archiving ? <span className="spin" /> : null}
                {CHAT_UI.historyArchiveConfirmAction}
              </button>
            </div>
          </Modal>
        )}
      </aside>
    )
  },
)
