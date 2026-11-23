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
import { CHAT_COLUMN_UI, CHAT_UI, KIND_LABEL, deviceCapAvailable, sessionDisplayName } from '../../copy'
import { Icon } from '../../icons'
import { TerminalHost } from '../project/TerminalHost'
import { TerminalStatusStrip } from '../project/TerminalStatusStrip'
import { terminalTabFor, type TerminalRuntime } from '../project/terminalTab'
import { projectForCwd, type ShellIdentity } from '../../state/projects'
import { terminalKey } from '../../state/terminalKey'
import { keyForProject, type WorkspacePatch } from '../../state/workspaceState'
import type { CatalogSheetKind } from './CatalogSheet'
import {
  ChatCollapsedRail,
  ChatEmptyPicker,
  ChatOldDeviceEmpty,
} from './ChatColumnViews'
import type { AgentRuntimeSnapshot } from '../editor/AgentInspectorPanel'
import { ChatSession, type ChatSessionHandle } from './ChatSession'
import { SessionStatusIcon } from './SessionStatusIcon'
import {
  engineState,
  modesForEngine,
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
  /** 从右侧 Agent 状态面板打开子会话下钻抽屉。 */
  openChildSession: (childRef: string, title: string) => void
  /** 从右侧 Agent 状态面板定位并展开对应工具卡片。 */
  focusTool: (toolId: string) => void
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
  onOpenFile?: (path: string, line?: number) => void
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
  /** 上报当前活跃对话的 Agent 运行态，驱动右侧 Agent 状态面板与侧栏子任务态。 */
  onAgentRuntime?: (snapshot: AgentRuntimeSnapshot | null) => void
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
    const [creating, setCreating] = useState<ChatEngine | null>(null)
    const [sheet, setSheet] = useState<CatalogSheetKind | null>(null)
    const [prefill, setPrefill] = useState<{ seq: number; text: string } | null>(null)
    const [terminalDismissed, setTerminalDismissed] = useState(false)
    const prefillSeq = useRef(0)
    const listGen = useRef(0)
    const pendingActive = useRef<string | null>(null)
    const syncedActiveRef = useRef<string | null>(null)
    const sessionRef = useRef<ChatSessionHandle>(null)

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

    const activeChats = chats.filter(chat => chat.archived !== true)
    const active = activeChats.find(chat => chat.chatId === props.activeChatId)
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

    useEffect(() => {
      if (!loaded) return
      if (props.activeChatId !== null && !activeChats.some(chat => chat.chatId === props.activeChatId)) {
        if (pendingActive.current === props.activeChatId) return
        const isArchivedInList = chats.some(
          chat => chat.chatId === props.activeChatId && chat.archived === true,
        )
        if (!isArchivedInList && syncedActiveRef.current !== props.activeChatId) {
          syncedActiveRef.current = props.activeChatId
          void refreshList()
          return
        }
        props.onPatch({ activeChatId: activeChats[0]?.chatId ?? null })
        return
      }
      if (props.activeChatId !== null) {
        pendingActive.current = null
        syncedActiveRef.current = null
      }
      if (props.activeChatId === null && props.activeChatTerminal == null && activeChats.length > 0) {
        props.onPatch({ activeChatId: activeChats[0]?.chatId ?? null })
      }
    }, [loaded, chats, activeChats, props.activeChatId, props.activeChatTerminal, props.onPatch, refreshList])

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
        openChildSession: (childRef, title) => {
          props.onPatch({ layout: { chatCollapsed: false } })
          sessionRef.current?.openChildSession(childRef, title)
        },
        focusTool: toolId => {
          props.onPatch({ layout: { chatCollapsed: false } })
          sessionRef.current?.focusTool(toolId)
        },
      }),
      [addAttachment, props.onPatch],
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

    const pending = chats.some(chat => chat.pendingApprovals > 0)
    const lastEngine = readLastEngine()

    if (props.collapsed) {
      return (
        <ChatCollapsedRail
          engine={activeTerminal?.kind ?? active?.engine ?? lastEngine}
          sidebarVisible={props.sidebarVisible}
          pending={pending}
          onShowSidebar={props.onShowSidebar}
          onExpand={() => props.onPatch({ layout: { chatCollapsed: false } })}
        />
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
      body = (
        <ChatOldDeviceEmpty
          deviceId={props.deviceId}
          device={props.device}
          onOpenUpdates={props.onOpenUpdates}
          onDeviceUpdate={props.onDeviceUpdate}
        />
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
            ref={sessionRef}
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
            {...(props.onOpenFile === undefined ? {} : { onOpenFile: props.onOpenFile })}
            {...(props.onAgentRuntime === undefined ? {} : { onAgentRuntime: props.onAgentRuntime })}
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
      body = (
        <ChatEmptyPicker
          device={props.device}
          projectPath={props.projectPath}
          ready={ready}
          loaded={loaded}
          creating={creating}
          canWriteTerminal={canWriteTerminal}
          onCreateChat={createChat}
          onCreateTerminal={props.onCreateTerminal}
          onOpenEngineSettings={props.onOpenEngineSettings}
        />
      )
    }

    const current = active
    const currentTitle =
      current === undefined
        ? CHAT_COLUMN_UI.title
        : titles[current.chatId] ?? current.title ?? KIND_LABEL[current.engine]
    const showHeader = !props.sidebarVisible || activeTerminal !== undefined

    return (
      <aside
        className="chat-col"
        style={{ width: props.width }}
        aria-label={CHAT_COLUMN_UI.label}
        data-focus-region="chat"
      >
        {showHeader ? (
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
            <div
              className="csw"
              data-chat-focus
              onContextMenu={event => {
                if (activeTerminal !== undefined) props.onTerminalMenu?.(event, activeTerminal)
              }}
            >
              <Icon name={activeTerminal?.kind ?? current?.engine ?? lastEngine} />
              {activeTerminal !== undefined ? (
                <>
                  <b>{KIND_LABEL[activeTerminal.kind]}</b>
                  <span className="t">{activeTerminalLabel}</span>
                  <span className="ckind">{CHAT_UI.terminalModeBadge}</span>
                </>
              ) : current === undefined ? (
                <b>{CHAT_COLUMN_UI.title}</b>
              ) : (
                <>
                  <span className="t strong">{currentTitle}</span>
                  <SessionStatusIcon chat={current} />
                </>
              )}
            </div>
            {activeTerminal !== undefined ? (
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => {
                  setTerminalDismissed(true)
                  if (props.activeChatTerminal != null) props.onPatch({ activeChatTerminal: null })
                }}
              >
                {CHAT_UI.exitTerminalView}
              </button>
            ) : null}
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
        ) : (
          <button
            type="button"
            className="ib chat-float-collapse"
            title={CHAT_UI.collapse}
            aria-label={CHAT_UI.collapse}
            onClick={() => props.onPatch({ layout: { chatCollapsed: true } })}
          >
            <Icon name="collapse" />
          </button>
        )}
        {body}
      </aside>
    )
  },
)
