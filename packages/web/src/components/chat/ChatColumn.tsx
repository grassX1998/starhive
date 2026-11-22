import {
  CHAT_ENGINE_MODES,
  type ChatAttachment,
  type ChatApprovalDecision,
  type ChatCatalogResponse,
  type ChatEngine,
  type ChatMessageAction,
  type ChatMode,
  type ChatSendV3Input,
  type ChatStreamEvent,
  type ChatSummary,
  type DeviceSummary,
  type Project,
  type SessionInfo,
  type SessionKind,
} from '@starhive/protocol'
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useReducer,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'

import { ConnectionError, type ConnectionEvent, type UiConnection } from '../../conn/UiConnection'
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
import {
  chatReducer,
  chatTitle,
  createChatState,
  type ChatItem,
  type ChatState,
  type ChatUserItem,
} from '../../state/chatStore'
import { terminalKey } from '../../state/terminalKey'
import { keyForProject, type WorkspacePatch } from '../../state/workspaceState'
import type { CatalogSheetKind, ChangesDiffData } from './CatalogSheet'
import { ChatView, type ChatCatalogStatus } from './ChatView'
import { loadChatImagePreview, useChatImages } from './chatImages'
import { newClientMessageId, type ComposerSendOptions } from './ChatComposer'
import type { PlanDecision } from './PlanCard'
import type { ProposalDecision } from './ProposalCard'
import type { BlobLoader } from './ToolBlobOutput'

/** 新建对话的托管引擎（由 starhive 安装，缺失时去「引擎版本」处理）。 */
const MANAGED_CHAT_ENGINES: readonly ChatEngine[] = ['claude', 'codex', 'opencode']
/** 对话列内支持的终端模式引擎顺序。 */
const CHAT_TERMINAL_KINDS: readonly ChatEngine[] = ['claude', 'opencode', 'agy', 'codex']
/** 最近访问的对话状态内存缓存上限（同连接切换对话秒开，仅增量订阅）。 */
const MAX_CACHED_CHAT_STATES = 12

interface CachedChatEntry {
  connection: UiConnection
  state: ChatState
}

const chatStateCache = new Map<string, CachedChatEntry>()

function chatCacheKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

function readCachedChatState(
  connection: UiConnection | null,
  deviceId: string,
  chatId: string,
  engine: ChatEngine,
): ChatState | undefined {
  if (connection === null) return undefined
  const key = chatCacheKey(deviceId, chatId)
  const entry = chatStateCache.get(key)
  if (entry === undefined || entry.connection !== connection || entry.state.engine !== engine) {
    return undefined
  }
  // 命中后移至末尾以维持 LRU 顺序。
  chatStateCache.delete(key)
  chatStateCache.set(key, entry)
  return entry.state
}

function writeCachedChatState(connection: UiConnection | null, state: ChatState): void {
  if (connection === null || state.lastSeq <= 0) return
  const key = chatCacheKey(state.deviceId, state.chatId)
  chatStateCache.delete(key)
  chatStateCache.set(key, { connection, state })
  if (chatStateCache.size > MAX_CACHED_CHAT_STATES) {
    const oldest = chatStateCache.keys().next().value
    if (oldest !== undefined) chatStateCache.delete(oldest)
  }
}

function sameShellIdentity(session: SessionInfo, identity: ShellIdentity): boolean {
  return session.name === identity.name && session.createdAt === identity.createdAt
}

/**
 * 新建对话可列出的引擎：系统引擎 agy 只在设备上报了 `engines.agy` 时出现（A4：两跳都协商
 * `engines.v2` 才会带上，新 Web 不知道 gateway 的协商结果，只看这个字段）。
 */
function pickerEngines(device: DeviceSummary | undefined): readonly ChatEngine[] {
  return device?.engines?.agy === undefined ? MANAGED_CHAT_ENGINES : [...MANAGED_CHAT_ENGINES, 'agy']
}
const LAST_ENGINE_KEY = 'starhive.chat.lastEngine'
const READ_SEQ_KEY_PREFIX = 'starhive.chat.readSeq.'
/** 子会话下钻：父工具卡仍在运行时重新拉取子会话历史的间隔。 */
const CHILD_LIVE_REFRESH_MS = 3_000
/** 子会话历史最多跟随的页数（每页由引擎决定，Claude/OpenCode 为 50 条）。 */
const CHILD_HISTORY_MAX_PAGES = 20

/** 拉取子会话历史（跟随 nextCursor 分页）并映射为只读消息项。 */
async function loadChildItems(
  connection: UiConnection,
  deviceId: string,
  chatId: string,
  childRef: string,
): Promise<ChatItem[]> {
  const items: ChatItem[] = []
  let cursor: string | undefined
  for (let page = 0; page < CHILD_HISTORY_MAX_PAGES; page += 1) {
    const result = await connection.chatChildHistory(deviceId, chatId, {
      childRef,
      ...(cursor === undefined ? {} : { cursor }),
    })
    for (const msg of result.messages) {
      const idx = items.length
      items.push(
        msg.role === 'user'
          ? { kind: 'user', id: msg.id || `cuser-${idx}`, text: msg.text, at: msg.at }
          : { kind: 'assistant', id: msg.id || `casst-${idx}`, text: msg.text, draft: false },
      )
    }
    cursor = result.nextCursor
    if (cursor === undefined) break
  }
  return items
}

function readChatSeenSeq(chatId: string): number {
  try {
    const raw = window.localStorage.getItem(`${READ_SEQ_KEY_PREFIX}${chatId}`)
    if (raw === null) return 0
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  } catch {
    return 0
  }
}

function writeChatSeenSeq(chatId: string, seq: number): void {
  if (seq <= 0) return
  try {
    const prev = readChatSeenSeq(chatId)
    if (seq > prev) {
      window.localStorage.setItem(`${READ_SEQ_KEY_PREFIX}${chatId}`, String(seq))
    }
  } catch {
    // 忽略。
  }
}

type EngineState = 'ready' | 'installing' | 'failed' | 'missing'

function engineState(device: DeviceSummary | undefined, engine: ChatEngine): EngineState {
  const status = device?.engines?.[engine]
  if (status !== undefined) return status.status
  // 系统引擎（agy）没有上报即视为缺失（A4）；它不在 tools 里，不能退回工具判断。
  if (engine === 'agy') return 'missing'
  // 旧 broker 没有 engines 字段：退回工具可用性判断。
  return sessionKindAvailable(device, engine) ? 'ready' : 'missing'
}

function engineStateHint(state: EngineState, engine: ChatEngine): string | undefined {
  if (state === 'ready') return undefined
  // 系统引擎由设备自己安装与登录，没有安装按钮，只提示去设备上处理。
  if (engine === 'agy') return CHAT_UI.systemEngineMissing
  if (state === 'installing') return CHAT_UI.engineInstalling
  if (state === 'failed') return CHAT_UI.engineFailed
  return CHAT_UI.engineMissing
}

function readLastEngine(): ChatEngine {
  try {
    const value = window.localStorage.getItem(LAST_ENGINE_KEY)
    if (value === 'claude' || value === 'codex' || value === 'opencode' || value === 'agy') return value
  } catch {
    // 隐私模式下 localStorage 可能不可用。
  }
  return 'claude'
}

function writeLastEngine(engine: ChatEngine): void {
  try {
    window.localStorage.setItem(LAST_ENGINE_KEY, engine)
  } catch {
    // 忽略。
  }
}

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

interface ChatSessionProps {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  engine: ChatEngine
  summary: ChatSummary
  connectionOpen: boolean
  deviceOnline: boolean
  /** 设备 home（DeviceSummary.home）；用于图片上传路径，旧 broker 省略时退回 `~/`。 */
  deviceHome: string | undefined
  attachments: readonly ChatAttachment[]
  onClearAttachments: () => void
  onRemoveAttachment: (index: number) => void
  onAttach: () => void
  onTitle: (title: string) => void
  onOpenDiff: (path: string) => void
  onOpenEngineSettings: () => void
  onNotice: (message: string) => void
  mentionFiles?: readonly string[]
  sheet?: CatalogSheetKind | null
  onSetSheet?: (sheet: CatalogSheetKind | null) => void
  prefill?: { seq: number; text: string } | null
  onPrefill?: (text: string) => void
  onSelectChat?: (chatId: string, restoredInput?: string) => void
}

function ChatSession(props: ChatSessionProps): ReactNode {
  const [state, dispatch] = useReducer(
    chatReducer,
    undefined,
    () =>
      readCachedChatState(props.connection, props.deviceId, props.chatId, props.engine) ??
      createChatState({
        deviceId: props.deviceId,
        chatId: props.chatId,
        engine: props.engine,
        summary: props.summary,
      }),
  )
  const [submittingApproval, setSubmittingApproval] = useState<string | null>(null)
  const [submittingQuestion, setSubmittingQuestion] = useState<string | null>(null)
  const [submittingProposal, setSubmittingProposal] = useState<string | null>(null)
  const [submittingPlan, setSubmittingPlan] = useState<string | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false)
  const loadingOlderHistoryRef = useRef(false)
  const [rewindFailedFiles, setRewindFailedFiles] = useState<string[]>([])
  const [changesScope, setChangesScope] = useState<'turn' | 'chat'>('chat')
  const [changesDiff, setChangesDiff] = useState<ChangesDiffData>({
    patch: '',
    added: 0,
    removed: 0,
    loading: false,
  })
  const [childView, setChildView] = useState<{
    childRef: string
    title: string
    items: readonly ChatItem[]
    loading: boolean
    error?: boolean
  } | null>(null)
  const [synced, setSynced] = useState(false)
  const [catalog, setCatalog] = useState<ChatCatalogResponse | null>(null)
  const [catalogStatus, setCatalogStatus] = useState<ChatCatalogStatus>('loading')
  const catalogGen = useRef(0)
  const images = useChatImages({
    connection: props.connection,
    deviceId: props.deviceId,
    chatId: props.chatId,
    home: props.deviceHome,
    onNotice: props.onNotice,
  })
  const wasDisconnected = useRef(false)
  const lastSeq = useRef(state.lastSeq)
  lastSeq.current = state.lastSeq
  const titleRef = useRef<string>('')
  const replayingRef = useRef(false)
  const replayBufferRef = useRef<Array<{ seq: number; event: ChatStreamEvent }>>([])
  const replayCatalogChangedRef = useRef(false)

  useEffect(() => {
    writeCachedChatState(props.connection, state)
  }, [props.connection, state])

  useEffect(() => {
    if (state.lastSeq > 0) {
      writeChatSeenSeq(props.chatId, state.lastSeq)
    }
  }, [props.chatId, state.lastSeq])

  useEffect(() => {
    if (props.connectionOpen && props.deviceOnline) return
    wasDisconnected.current = true
    setSynced(false)
  }, [props.connectionOpen, props.deviceOnline])

  const loadCatalog = useCallback((): void => {
    const connection = props.connection
    if (connection === null || !props.connectionOpen || !props.deviceOnline) {
      setCatalogStatus('loading')
      return
    }
    if (typeof connection.catalogChat !== 'function') {
      // 旧 hub 没有该 op / 测试替身：整套 v3 UI 保持隐藏。
      setCatalogStatus('device-unsupported')
      return
    }
    const gen = ++catalogGen.current
    void connection.catalogChat(props.deviceId, props.chatId).then(
      response => {
        if (catalogGen.current !== gen) return
        setCatalog(response)
        setCatalogStatus('ready')
      },
      (error: unknown) => {
        if (catalogGen.current !== gen) return
        if (!(error instanceof ConnectionError)) {
          setCatalogStatus('error')
          return
        }
        if (error.code === 'UNSUPPORTED_BY_DEVICE' || error.code === 'BAD_REQUEST') {
          // 设备 / broker / 旧 hub 不认识 catalog：整套 v3 UI 隐藏，行为保持旧版。
          setCatalogStatus('device-unsupported')
          return
        }
        if (error.code === 'PROTOCOL_UNSUPPORTED') {
          // gateway 支持 chat.v3、但对话的 host 还是旧版：显示「需重新打开」。
          setCatalogStatus('host-unsupported')
          return
        }
        setCatalogStatus('error')
      },
    )
  }, [
    props.connection,
    props.connectionOpen,
    props.deviceOnline,
    props.deviceId,
    props.chatId,
  ])

  useEffect(() => {
    loadCatalog()
  }, [loadCatalog])

  useEffect(() => {
    const connection = props.connection
    if (connection === null) return
    const flushReplay = (): void => {
      replayingRef.current = false
      const buffered = replayBufferRef.current
      if (buffered.length > 0) {
        replayBufferRef.current = []
        dispatch({ type: 'batch-events', events: buffered })
      }
      if (replayCatalogChangedRef.current) {
        replayCatalogChangedRef.current = false
        loadCatalog()
      }
    }
    const unsub = connection.subscribe(event => {
      if (event.type === 'chat-event' && event.deviceId === props.deviceId && event.chatId === props.chatId) {
        if (replayingRef.current) {
          replayBufferRef.current.push({ seq: event.seq, event: event.event })
          if (event.event.type === 'catalog_changed') replayCatalogChangedRef.current = true
          return
        }
        dispatch({ type: 'event', seq: event.seq, event: event.event })
        if (event.event.type === 'catalog_changed') loadCatalog()
        return
      }
      if (
        event.type === 'chat-subscribed' &&
        event.deviceId === props.deviceId &&
        event.chatId === props.chatId
      ) {
        dispatch({ type: 'summary', summary: event.summary })
        const needsReplay = event.replayTo > lastSeq.current
        replayingRef.current = needsReplay
        replayBufferRef.current = []
        replayCatalogChangedRef.current = false
        setSynced(false)
        return
      }
      if (
        event.type === 'chat-live' &&
        event.deviceId === props.deviceId &&
        event.chatId === props.chatId
      ) {
        flushReplay()
        setSynced(true)
        return
      }
      if (
        event.type === 'chat-subscribe-failed' &&
        event.deviceId === props.deviceId &&
        event.chatId === props.chatId
      ) {
        flushReplay()
        props.onNotice(CHAT_UI.listFailed)
      }
    })
    return () => {
      replayingRef.current = false
      replayBufferRef.current = []
      replayCatalogChangedRef.current = false
      unsub()
    }
  }, [props.connection, props.deviceId, props.chatId, props.onNotice, loadCatalog])

  useEffect(() => {
    if (props.connection === null || !props.connectionOpen || !props.deviceOnline) return
    const connection = props.connection
    setSynced(false)
    void connection
      .subscribeChat(props.deviceId, props.chatId, lastSeq.current)
      .catch(() => props.onNotice(CHAT_UI.listFailed))
    return () => {
      void connection.unsubscribeChat(props.deviceId, props.chatId).catch(() => undefined)
    }
  }, [props.connection, props.connectionOpen, props.deviceOnline, props.deviceId, props.chatId, props.onNotice])

  const title = chatTitle(state)
  useEffect(() => {
    if (titleRef.current === title) return
    titleRef.current = title
    props.onTitle(title)
  }, [title, props.onTitle])

  const send = (text: string): void => {
    const connection = props.connection
    if (connection === null) return
    if (images.uploading) {
      props.onNotice(CHAT_UI.imageWaitUpload)
      return
    }
    const imageAttachments = images.attachments
    const attachments = [...props.attachments, ...imageAttachments]
    if (text === '' && imageAttachments.length === 0) return
    dispatch({
      type: 'send',
      text,
      at: new Date().toISOString(),
      ...(attachments.length > 0 ? { attachments } : {}),
    })
    props.onClearAttachments()
    images.clear()
    void connection.sendChat(props.deviceId, props.chatId, text, attachments).catch((error: unknown) => {
      const message =
        imageAttachments.length > 0 &&
        error instanceof ConnectionError &&
        error.code === 'UNSUPPORTED_BY_DEVICE'
          ? CHAT_UI.imageUnsupportedDevice
          : CHAT_UI.sendFailed
      dispatch({ type: 'local-notice', tone: 'error', text: message })
      props.onNotice(message)
    })
  }

  /** chat.v3 发送：input 联合 + delivery；失败时保留草稿与图片。 */
  const sendV3 = async (
    input: ChatSendV3Input,
    options: ComposerSendOptions,
  ): Promise<boolean> => {
    const connection = props.connection
    if (connection === null) return false
    if (images.uploading) {
      props.onNotice(CHAT_UI.imageWaitUpload)
      return false
    }
    const imageAttachments = images.attachments
    const attachments = [...props.attachments, ...imageAttachments]
    if (
      input.kind === 'prompt' &&
      input.text === '' &&
      imageAttachments.length === 0 &&
      (input.mentions?.length ?? 0) === 0
    ) {
      return false
    }
    const clientMessageId = newClientMessageId()
    const promptInput: ChatSendV3Input =
      input.kind === 'prompt' && attachments.length > 0
        ? { ...input, attachments }
        : input
    // 立即发送/排队由 host 回执与 queue 事件表达；空闲时先本地回显用户消息。
    if (options.delivery === undefined && promptInput.kind === 'prompt') {
      dispatch({
        type: 'send',
        text: promptInput.text,
        at: new Date().toISOString(),
        clientMessageId,
        ...(attachments.length > 0 ? { attachments } : {}),
      })
    }
    try {
      await connection.sendChatV3(props.deviceId, props.chatId, {
        clientMessageId,
        input: promptInput,
        ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
        ...(state.revert?.staged === true ? { revertVersion: state.revert.version } : {}),
      })
      props.onClearAttachments()
      images.clear()
      if (options.delivery === 'queue') props.onNotice(CHAT_UI.sendQueued)
      if (options.delivery === 'steer') props.onNotice(CHAT_UI.sendSteerQueued)
      if (options.delivery === 'interrupt') props.onNotice(CHAT_UI.sendNowStarted)
      return true
    } catch (error: unknown) {
      if (error instanceof ConnectionError && error.code === 'REVERT_STAGED') {
        dispatch({ type: 'local-notice', tone: 'warn', text: CHAT_UI.revertStagedError })
        props.onNotice(CHAT_UI.revertStagedError)
        void connection
          .subscribeChat(props.deviceId, props.chatId, lastSeq.current)
          .catch(() => undefined)
        return false
      }
      dispatch({ type: 'local-notice', tone: 'error', text: CHAT_UI.sendFailed })
      props.onNotice(CHAT_UI.sendFailed)
      return false
    }
  }

  /** APPROVAL_STALE：先提示，再从最后已应用 seq 重新订阅，刷新 pending 状态。 */
  const refreshAfterStale = (): void => {
    const connection = props.connection
    if (connection === null) return
    props.onNotice(CHAT_UI.approvalStale)
    void connection
      .subscribeChat(props.deviceId, props.chatId, lastSeq.current)
      .catch(() => undefined)
    loadCatalog()
  }

  const answerQuestion = (requestId: string, answers: Record<string, string[]>): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingQuestion(requestId)
    void connection
      .chatAnswer(props.deviceId, props.chatId, requestId, { answers })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingQuestion(null))
  }

  const cancelQuestion = (requestId: string): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingQuestion(requestId)
    void connection
      .chatAnswer(props.deviceId, props.chatId, requestId, { cancel: true })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingQuestion(null))
  }

  const decideProposal = (requestId: string, decision: ProposalDecision): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingProposal(requestId)
    void connection
      .approveChat(props.deviceId, props.chatId, requestId, decision.decision, {
        ...(decision.proposalId === undefined ? {} : { proposalId: decision.proposalId }),
        ...(decision.message === undefined ? {} : { message: decision.message }),
        ...(decision.edited === undefined ? {} : { edited: decision.edited }),
      })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingProposal(null))
  }

  const decidePlan = (requestId: string, decision: PlanDecision): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingPlan(requestId)
    void connection
      .approveChat(props.deviceId, props.chatId, requestId, decision.decision, {
        ...(decision.nextMode === undefined ? {} : { nextMode: decision.nextMode }),
        ...(decision.message === undefined ? {} : { message: decision.message }),
        ...(decision.edited === undefined ? {} : { edited: decision.edited }),
      })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingPlan(null))
  }

  const handleUserAction = (item: ChatUserItem, action: ChatMessageAction): void => {
    const connection = props.connection
    if (connection === null) return
    if (action === 'fork' || action === 'forkAndRewind') {
      void connection
        .chatFork(props.deviceId, props.chatId, {
          messageId: item.id,
          ...(action === 'forkAndRewind' ? { rewindFiles: true } : {}),
        })
        .then(result => {
          props.onNotice(CHAT_UI.msgForked)
          if (result.files !== undefined) {
            if ((result.files.failed?.length ?? 0) > 0) {
              setRewindFailedFiles(result.files.failed ?? [])
            } else {
              props.onNotice(CHAT_UI.msgRewound(0))
            }
          }
          if (result.child !== undefined) {
            props.onSelectChat?.(result.child.chatId, result.restoredInput)
          }
        })
        .catch(() => props.onNotice(CHAT_UI.msgActionFailed))
      return
    }
    if (action === 'rewindFiles') {
      void connection
        .chatRewindFiles(props.deviceId, props.chatId, item.id)
        .then(result => {
          const failed = result.failed ?? []
          const restoredCount = result.filesChanged?.length ?? 0
          setRewindFailedFiles(failed)
          dispatch({
            type: 'local-notice',
            tone: failed.length > 0 ? 'warn' : 'info',
            text: CHAT_UI.msgRewound(restoredCount),
          })
          props.onNotice(CHAT_UI.msgRewound(restoredCount))
        })
        .catch(() => props.onNotice(CHAT_UI.msgActionFailed))
      return
    }
    if (action === 'revert') {
      void connection
        .chatRevert(props.deviceId, props.chatId, { op: 'stage', messageId: item.id })
        .then(() => {
          props.onPrefill?.(item.text)
          props.onNotice(CHAT_UI.msgReverted)
        })
        .catch(() => props.onNotice(CHAT_UI.msgActionFailed))
    }
  }

  const handleRevertClear = (): void => {
    const connection = props.connection
    if (connection === null) return
    void connection
      .chatRevert(props.deviceId, props.chatId, {
        op: 'clear',
        ...(state.revert?.version === undefined ? {} : { version: state.revert.version }),
      })
      .then(() => props.onNotice(CHAT_UI.revertRestored))
      .catch(() => props.onNotice(CHAT_UI.msgActionFailed))
  }

  const handleCompact = (): void => {
    const connection = props.connection
    if (connection === null) return
    setCompacting(true)
    void connection
      .chatCompact(props.deviceId, props.chatId)
      .catch(() => props.onNotice(CHAT_UI.contextCompactFailed))
      .finally(() => setCompacting(false))
  }

  const handleMcpAction = (
    op: 'toggle' | 'reconnect',
    name: string,
    enabled?: boolean,
  ): void => {
    const connection = props.connection
    if (connection === null) return
    void connection
      .chatMcp(props.deviceId, props.chatId, {
        op,
        name,
        ...(enabled === undefined ? {} : { enabled }),
      })
      .then(result => {
        setCatalog(prev => (prev === null ? prev : { ...prev, mcp: result.servers }))
      })
      .catch(() => props.onNotice(CHAT_UI.mcpControlFailed))
  }

  const loadChangesDiff = useCallback(
    (scope: 'turn' | 'chat'): void => {
      const connection = props.connection
      if (connection === null || typeof connection.chatDiff !== 'function') return
      const lastUser = [...state.items]
        .reverse()
        .find((it): it is ChatUserItem => it.kind === 'user')
      setChangesDiff(prev => ({ ...prev, loading: true, error: false }))
      void connection
        .chatDiff(props.deviceId, props.chatId, {
          scope,
          ...(scope === 'turn' && lastUser !== undefined ? { messageId: lastUser.id } : {}),
        })
        .then(result => {
          setChangesDiff({
            patch: result.patch,
            added: result.added,
            removed: result.removed,
            loading: false,
          })
        })
        .catch(() => {
          setChangesDiff({
            patch: '',
            added: 0,
            removed: 0,
            loading: false,
            error: true,
          })
        })
    },
    [props.connection, props.deviceId, props.chatId, state.items],
  )

  useEffect(() => {
    if (props.sheet === 'changes') {
      loadChangesDiff(changesScope)
    }
  }, [props.sheet, changesScope, loadChangesDiff])

  const handleExport = (format: 'markdown' | 'json'): void => {
    const connection = props.connection
    if (connection === null) return
    void connection
      .chatExport(props.deviceId, props.chatId, format)
      .then(async result => {
        const content = await connection.fetchChatBlobText(
          props.deviceId,
          props.chatId,
          result.blob,
        )
        if (typeof document !== 'undefined' && typeof URL.createObjectURL === 'function') {
          const blob = new Blob([content], { type: result.blob.mime })
          const url = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = `chat-${props.chatId}.${format === 'json' ? 'json' : 'md'}`
          document.body.appendChild(link)
          link.click()
          link.remove()
          URL.revokeObjectURL(url)
        }
        props.onNotice(CHAT_UI.exportDone)
      })
      .catch(() => props.onNotice(CHAT_UI.exportFailed))
  }

  const handleOpenChildSession = (childRef: string, summaryText: string): void => {
    const connection = props.connection
    if (connection === null) return
    setChildView({
      childRef,
      title: summaryText,
      items: [],
      loading: true,
    })
    void loadChildItems(connection, props.deviceId, props.chatId, childRef)
      .then(items => {
        setChildView({
          childRef,
          title: summaryText,
          items,
          loading: false,
        })
      })
      .catch(() => {
        setChildView({
          childRef,
          title: summaryText,
          items: [],
          loading: false,
          error: true,
        })
      })
  }

  // 父工具卡仍在运行（如 Claude 后台子代理）时定时刷新子会话；卡片结束后再补拉一次最终内容。
  const childRef = childView?.childRef
  const childParentRunning =
    childRef !== undefined &&
    state.items.some(
      item =>
        item.kind === 'tool' &&
        item.childRef === childRef &&
        (item.status === 'running' || item.status === 'started'),
    )
  const childLiveRef = useRef<string | null>(null)
  useEffect(() => {
    const connection = props.connection
    if (childRef === undefined || connection === null) {
      childLiveRef.current = null
      return
    }
    let cancelled = false
    const refresh = (): Promise<void> =>
      loadChildItems(connection, props.deviceId, props.chatId, childRef)
        .then(items => {
          if (cancelled) return
          setChildView(prev =>
            prev === null || prev.childRef !== childRef
              ? prev
              : { childRef, title: prev.title, items, loading: false },
          )
        })
        .catch(() => undefined)
    if (!childParentRunning) {
      if (childLiveRef.current === childRef) {
        childLiveRef.current = null
        void refresh()
      }
      return () => {
        cancelled = true
      }
    }
    childLiveRef.current = childRef
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      timer = setTimeout(() => {
        void refresh().finally(() => {
          if (!cancelled) schedule()
        })
      }, CHILD_LIVE_REFRESH_MS)
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [childRef, childParentRunning, props.connection, props.deviceId, props.chatId])

  const setModel = async (patch: {
    model: string
    variant?: string
    effort?: string
    thinking?: boolean
  }): Promise<boolean> => {
    const connection = props.connection
    if (connection === null) return false
    try {
      await connection.chatSetModel(props.deviceId, props.chatId, patch)
      return true
    } catch {
      props.onNotice(CHAT_UI.modelFailed)
      return false
    }
  }

  const queueEdit = async (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ): Promise<boolean> => {
    const connection = props.connection
    if (connection === null) return false
    try {
      await connection.chatQueueEdit(props.deviceId, props.chatId, clientMessageId, version, op, text)
      return true
    } catch {
      props.onNotice(op === 'cancel' ? CHAT_UI.queueCancelFailed : CHAT_UI.queueSteerFailed)
      return false
    }
  }

  const loadOlderHistory = useCallback(async (): Promise<void> => {
    const beforeSeq = state.historyBeforeSeq
    const connection = props.connection
    if (
      beforeSeq === undefined ||
      connection === null ||
      !props.connectionOpen ||
      !props.deviceOnline ||
      loadingOlderHistoryRef.current ||
      typeof connection.chatHistory !== 'function'
    ) {
      return
    }
    loadingOlderHistoryRef.current = true
    setLoadingOlderHistory(true)
    try {
      const page = await connection.chatHistory(props.deviceId, props.chatId, { beforeSeq })
      dispatch({
        type: 'prepend-history',
        events: page.events,
        hasMore: page.hasMore,
        ...(page.nextBeforeSeq === undefined ? {} : { nextBeforeSeq: page.nextBeforeSeq }),
      })
    } catch (error) {
      if (
        error instanceof ConnectionError &&
        (error.code === 'UNSUPPORTED_BY_DEVICE' || error.code === 'PROTOCOL_UNSUPPORTED')
      ) {
        dispatch({ type: 'prepend-history', events: [], hasMore: false })
      } else {
        props.onNotice(CHAT_UI.historyLoadFailed)
      }
    } finally {
      loadingOlderHistoryRef.current = false
      setLoadingOlderHistory(false)
    }
  }, [
    state.historyBeforeSeq,
    props.connection,
    props.connectionOpen,
    props.deviceOnline,
    props.deviceId,
    props.chatId,
    props.onNotice,
  ])

  const loadBlob: BlobLoader = useCallback(
    (blobRef, onProgress, signal) => {
      const connection = props.connection
      if (connection === null) return Promise.reject(new Error('not connected'))
      return connection.fetchChatBlobText(props.deviceId, props.chatId, blobRef, {
        onProgress,
        signal,
      })
    },
    [props.connection, props.deviceId, props.chatId],
  )

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      const connection = props.connection
      if (connection === null) return Promise.reject(new Error('not connected'))
      return loadChatImagePreview(connection, props.deviceId, path, mimeType)
    },
    [props.connection, props.deviceId],
  )

  const interrupt = (): void => {
    const connection = props.connection
    if (connection === null) return
    void connection.interruptChat(props.deviceId, props.chatId).catch(() => props.onNotice(CHAT_UI.interruptFailed))
  }

  const decide = (requestId: string, decision: ChatApprovalDecision): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingApproval(requestId)
    void connection
      .approveChat(props.deviceId, props.chatId, requestId, decision)
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          props.onNotice(CHAT_UI.approvalStale)
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingApproval(null))
  }

  const setMode = (mode: ChatMode): void => {
    const connection = props.connection
    if (connection === null) return
    // chat.v3 允许运行中切换；v2 / 旧 host 保持空闲才可切换。
    if (catalogStatus !== 'ready' && state.turnState !== 'idle') {
      props.onNotice(CHAT_UI.modeBusy)
      return
    }
    void connection.setChatMode(props.deviceId, props.chatId, mode).catch((error: unknown) => {
      if (error instanceof ConnectionError && error.code === 'CHAT_BUSY') {
        props.onNotice(CHAT_UI.modeBusy)
        return
      }
      props.onNotice(CHAT_UI.modeFailed)
    })
  }

  return (
    <ChatView
      state={state}
      connectionOpen={props.connectionOpen}
      deviceOnline={props.deviceOnline}
      synced={synced}
      reconnected={wasDisconnected.current}
      v3={catalogStatus === 'ready'}
      catalog={catalog}
      catalogStatus={catalogStatus}
      loadBlob={loadBlob}
      attachments={props.attachments}
      images={images.images}
      onPasteImages={images.add}
      onRemoveImage={images.remove}
      loadImage={loadImage}
      submittingApproval={submittingApproval}
      submittingQuestion={submittingQuestion}
      submittingProposal={submittingProposal}
      submittingPlan={submittingPlan}
      {...(props.mentionFiles === undefined ? {} : { mentionFiles: props.mentionFiles })}
      onAttach={props.onAttach}
      onRemoveAttachment={props.onRemoveAttachment}
      onSend={send}
      {...(catalogStatus === 'ready' ? { onSendV3: sendV3 } : {})}
      onInterrupt={interrupt}
      onDecide={decide}
      onAnswer={answerQuestion}
      onCancelQuestion={cancelQuestion}
      onDecideProposal={decideProposal}
      onDecidePlan={decidePlan}
      onUserAction={handleUserAction}
      onRevertClear={handleRevertClear}
      rewindFailedFiles={rewindFailedFiles}
      onDismissRewindFiles={() => setRewindFailedFiles([])}
      {...(props.prefill === undefined ? {} : { prefill: props.prefill })}
      compacting={compacting}
      onCompact={handleCompact}
      onMcpAction={handleMcpAction}
      {...(props.sheet === undefined ? {} : { sheet: props.sheet })}
      {...(props.onSetSheet === undefined ? {} : { onSetSheet: props.onSetSheet })}
      changesScope={changesScope}
      changesDiff={changesDiff}
      onChangesScope={scope => setChangesScope(scope)}
      onExport={handleExport}
      childView={childView}
      onOpenChildSession={handleOpenChildSession}
      onCloseChildSession={() => setChildView(null)}
      onSetModel={setModel}
      onQueueEdit={queueEdit}
      onSetMode={setMode}
      onOpenDiff={props.onOpenDiff}
      hasMoreHistory={state.historyBeforeSeq !== undefined}
      loadingOlderHistory={loadingOlderHistory}
      onLoadOlderHistory={loadOlderHistory}
    />
  )
}

/** 供外部（编辑器引用）使用的会话模式集合；与 protocol 的引擎模式保持同一来源。 */
export function modesForEngine(engine: ChatEngine): readonly ChatMode[] {
  return CHAT_ENGINE_MODES[engine].modes
}
