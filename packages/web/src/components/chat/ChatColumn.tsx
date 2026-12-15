import {
  getAgentPlugin,
  isSubtaskSummary,
  type ChatAttachment,
  type ChatEngine,
  type ChatSummary,
  type DeviceSummary,
  type Project,
} from '@starhive/protocol'
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_COLUMN_UI, CHAT_UI, KIND_LABEL, TASK_UI, basename, deviceCapAvailable } from '../../copy'
import { Icon } from '../../icons'
import { chatOwnerProject } from '../../state/projects'
import { keyForProject, type WorkspacePatch } from '../../state/workspaceState'
import type { CatalogSheetKind } from './CatalogSheet'
import { ChatCollapsedRail, ChatOldDeviceEmpty } from './ChatColumnViews'
import {
  resolveParentForSubtask,
  resolveSubtasksForParent,
} from '../../state/subtaskGraph'
import type { AgentRuntimeSnapshot } from '../../state/chat/types'
import { ChatColumnHeader } from './ChatColumnHeader'
import { ChatSession, type ChatSessionHandle } from './ChatSession'
import { collectActiveChatIds, MissionBoard } from './MissionBoard'
import { TaskContextBar } from './TaskContextBar'
import { TaskDraftView } from './TaskDraftView'
import {
  engineState,
  modesForEngine,
  readLastEngine,
  writeChatSeenSeq,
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
  /** 从右侧 Agent 状态面板手动停止运行中的后台任务或子代理。 */
  stopTask: (toolId: string, childRef?: string) => void
  /** 从右侧 Task 状态面板把 Subtask 摘要回填到父 Task 输入框。 */
  prefillInput: (text: string) => void
}

export interface ChatColumnProps {
  deviceId: string
  projectPath: string
  device: DeviceSummary | undefined
  /** 该设备上已启用的 Agent 引擎集合；省略时不限制。 */
  enabledEngines?: ReadonlySet<ChatEngine>
  /** 全部项目列表，用于按 cwd 的最长前缀归属过滤对话。 */
  projects: readonly Project[]
  width: number
  collapsed: boolean
  sidebarVisible: boolean
  connection: UiConnection | null
  connectionOpen: boolean
  activeChatId: string | null
  /** 设备级对话缓存传入的当前项目摘要，用于侧栏新建后在 chat.list 返回前即刻展示。 */
  knownChats?: readonly ChatSummary[]
  allDevices?: readonly DeviceSummary[]
  allProjectChats?: Record<string, ChatSummary[]>
  allDeviceChats?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onOpenTaskPanel?: () => void
  onPatch: (patch: WorkspacePatch) => void
  onShowSidebar: () => void
  onNotice: (message: string) => void
  onOpenDiff: (path: string) => void
  onOpenFile?: (path: string, line?: number) => void
  /** 外部接管子会话查看（在右侧展示区打开，不占用左侧主对话列）。 */
  onOpenChildSession?: (info: {
    chatId: string
    childRef: string
    title: string
    engine: ChatEngine
  }) => void
  onOpenEngineSettings: () => void
  onOpenUpdates: () => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  /** 读取编辑器当前文件/选区（含未保存内容）；没有可引用内容时返回 null。 */
  requestAttachment: () => ChatAttachment | null
  /** 已加载的项目文件路径，用于输入区的 @ 提及补全。 */
  listMentionFiles?: () => readonly string[]
  /** 上报当前活跃对话的 Agent 运行态，驱动右侧 Agent 状态面板与侧栏子任务态。 */
  onAgentRuntime?: (snapshot: AgentRuntimeSnapshot | null) => void
  /** 外部请求进入 Draft 新建态（例如侧栏「+ 新建 Task」）。 */
  draftRequest?: { seq: number } | null
  onDraftDismiss?: () => void
  onArchiveChat?: (chat: ChatSummary) => void
  onActiveChatChange?: (chat: ChatSummary | undefined) => void
  onChatListChanged?: (deviceId: string) => void
  /** 前往本机唯一 Host Agent（并预聚焦本项目）。 */
  onOpenDeviceHost?: () => void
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
    const [listVersion, setListVersion] = useState(0)
    const [titles, setTitles] = useState<Record<string, string>>({})
    const [attachments, setAttachments] = useState<ChatAttachment[]>([])
    const [sheet, setSheet] = useState<CatalogSheetKind | null>(null)
    const [prefill, setPrefill] = useState<{ seq: number; text: string } | null>(null)
    const [draftOpen, setDraftOpen] = useState(() => (props.draftRequest?.seq ?? 0) > 0)
    const lastDraftSeq = useRef(props.draftRequest?.seq ?? 0)
    const prevActiveChatId = useRef<string | null>(props.activeChatId)
    const prefillSeq = useRef(0)
    const listGen = useRef(0)
    const pendingActive = useRef<string | null>(null)
    const syncActiveRef = useRef<{ chatId: string; startedAtVersion: number } | null>(null)
    const onPatchRef = useRef(props.onPatch)
    onPatchRef.current = props.onPatch
    const onNoticeRef = useRef(props.onNotice)
    onNoticeRef.current = props.onNotice
    const sessionRef = useRef<ChatSessionHandle>(null)

    const chatCapable = deviceCapAvailable(props.device, 'chat')
    const online = props.device?.status === 'online'
    const ready = props.connectionOpen && online && chatCapable
    const prevDeviceStatusRef = useRef<DeviceSummary['status'] | undefined>(props.device?.status)

    useEffect(() => {
      prevDeviceStatusRef.current = props.device?.status
    }, [props.device?.status])

    const belongsToProject = useCallback(
      (chat: ChatSummary): boolean => {
        const owner = chatOwnerProject(props.projects, props.deviceId, chat, props.device?.home)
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
        setListVersion(version => version + 1)
        setLoaded(true)
      } catch {
        if (listGen.current !== gen) return
        setLoaded(true)
        onNoticeRef.current(CHAT_UI.listFailed)
      }
    }, [belongsToProject, props.connection, props.deviceId, ready])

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
        if (event.type === 'task-remote-status' && event.deviceId === props.deviceId) {
          setChats(current =>
            current.map(item =>
              item.chatId === event.chatId ? { ...item, remoteStatus: event.status } : item,
            ),
          )
        }
        if (event.type === 'device' && event.device.deviceId === props.deviceId) {
          const prev = prevDeviceStatusRef.current
          prevDeviceStatusRef.current = event.device.status
          if (prev !== 'online' && event.device.status === 'online') {
            void refreshList()
          }
        }
        if (event.type === 'device-removed' && event.deviceId === props.deviceId) {
          prevDeviceStatusRef.current = undefined
        }
      })
    }, [props.connection, props.deviceId, refreshList])

    const activeChats = useMemo(() => chats.filter(chat => chat.archived !== true), [chats])
    const activeMissionChatIds = useMemo(() => collectActiveChatIds(activeChats, props.knownChats, props.allProjectChats, props.allDeviceChats), [activeChats, props.knownChats, props.allProjectChats, props.allDeviceChats])
    const active = useMemo(() => {
      if (props.activeChatId === null) return undefined
      const local = activeChats.find(chat => chat.chatId === props.activeChatId)
      if (local !== undefined) return local
      const archivedLocally = chats.some(
        chat => chat.chatId === props.activeChatId && chat.archived === true,
      )
      if (archivedLocally) return undefined
      return props.knownChats?.find(
        chat => chat.chatId === props.activeChatId && chat.archived !== true,
      )
    }, [activeChats, chats, props.activeChatId, props.knownChats])

    useEffect(() => {
      const seq = props.draftRequest?.seq ?? 0
      if (seq > 0 && seq !== lastDraftSeq.current) {
        lastDraftSeq.current = seq
        setDraftOpen(true)
      } else if (props.draftRequest === null && lastDraftSeq.current !== 0) {
        lastDraftSeq.current = 0
        setDraftOpen(false)
      }
    }, [props.draftRequest])

    useEffect(() => {
      if (prevActiveChatId.current !== props.activeChatId) {
        prevActiveChatId.current = props.activeChatId
        setDraftOpen(false)
      }
    }, [props.activeChatId])

    useEffect(() => {
      if (active !== undefined) {
        writeChatSeenSeq(active.chatId, active.lastSeq)
      }
      props.onActiveChatChange?.(active)
    }, [active, props.onActiveChatChange])

    useEffect(() => {
      if (!loaded) return
      if (props.activeChatId !== null && !activeChats.some(chat => chat.chatId === props.activeChatId)) {
        if (pendingActive.current === props.activeChatId) return
        const isArchivedInList = chats.some(
          chat => chat.chatId === props.activeChatId && chat.archived === true,
        )
        if (!isArchivedInList) {
          if (syncActiveRef.current?.chatId !== props.activeChatId) {
            syncActiveRef.current = { chatId: props.activeChatId, startedAtVersion: listVersion }
            void refreshList()
            return
          }
          // 针对当前 activeChatId 发起的刷新尚未落地前，不能因父组件重渲染提前踢回旧会话。
          if (listVersion <= syncActiveRef.current.startedAtVersion) return
        }
        onPatchRef.current({ activeChatId: null })
        return
      }
      if (props.activeChatId !== null) {
        pendingActive.current = null
        syncActiveRef.current = null
      }
    }, [loaded, chats, activeChats, listVersion, props.activeChatId, refreshList])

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
        stopTask: (toolId, childRef) => {
          sessionRef.current?.stopTask(toolId, childRef)
        },
        prefillInput: text => {
          props.onPatch({ layout: { chatCollapsed: false } })
          prefillSeq.current += 1
          setPrefill({ seq: prefillSeq.current, text })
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

    const pending = chats.some(chat => chat.pendingApprovals > 0)
    const lastEngine = readLastEngine()

    if (props.collapsed) {
      return (
        <ChatCollapsedRail
          engine={active?.engine ?? lastEngine}
          sidebarVisible={props.sidebarVisible}
          pending={pending}
          onShowSidebar={props.onShowSidebar}
          onExpand={() => props.onPatch({ layout: { chatCollapsed: false } })}
        />
      )
    }

    let body: ReactNode
    if (!chatCapable) {
      body = (
        <ChatOldDeviceEmpty
          deviceId={props.deviceId}
          device={props.device}
          onOpenUpdates={props.onOpenUpdates}
          onDeviceUpdate={props.onDeviceUpdate}
        />
      )
    } else if (ready && (draftOpen || active === undefined)) {
      body = (
        <>
          {!draftOpen && props.onOpenDeviceHost !== undefined ? (
            <div
              className="cbreak"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
            >
              <span className="grow" style={{ fontSize: 12 }}>
                统筹多任务、定时任务与待确认请前往本机 Host Agent
              </span>
              <button
                type="button"
                className="btn sm"
                data-testid="chat-column-open-device-host"
                onClick={props.onOpenDeviceHost}
              >
                前往本机 Host（聚焦本项目）↗
              </button>
            </div>
          ) : null}
          <TaskDraftView
            connection={props.connection}
            connectionOpen={props.connectionOpen}
            deviceId={props.deviceId}
            projectPath={props.projectPath}
            device={props.device}
            {...(props.enabledEngines === undefined ? {} : { enabledEngines: props.enabledEngines })}
            onOpenEngineSettings={props.onOpenEngineSettings}
            onDismiss={() => {
              setDraftOpen(false)
              props.onDraftDismiss?.()
            }}
            onOpenTask={chatId => {
              setDraftOpen(false)
              props.onDraftDismiss?.()
              props.onPatch({ activeChatId: chatId })
            }}
            onCreated={(chatId, engine) => {
              setDraftOpen(false)
              props.onDraftDismiss?.()
              pendingActive.current = chatId
              const nowIso = new Date().toISOString()
              setChats(current =>
                current.some(item => item.chatId === chatId)
                  ? current
                  : [
                      {
                        chatId,
                        engine,
                        cwd: props.projectPath,
                        mode: modesForEngine(engine)[0] ?? 'default',
                        turnState: 'idle',
                        pendingApprovals: 0,
                        createdAt: nowIso,
                        updatedAt: nowIso,
                        lastSeq: 0,
                      },
                      ...current,
                    ],
              )
              props.onPatch({ activeChatId: chatId })
              void refreshList()
              props.onChatListChanged?.(props.deviceId)
            }}
            onNotice={props.onNotice}
          />
        </>
      )
    } else if (active !== undefined) {
      const activeState = engineState(props.device, active.engine)
      const activeIsSubtask = isSubtaskSummary(active)
      const parentResolved = activeIsSubtask
        ? resolveParentForSubtask({
            subtask: active,
            ...(props.allProjectChats === undefined ? {} : { allProjectChats: props.allProjectChats }),
            ...(props.allDeviceChats === undefined ? {} : { allDeviceChats: props.allDeviceChats }),
            ...(props.allDevices === undefined ? {} : { devices: props.allDevices }),
          })
        : null
      const subtaskRollup = !activeIsSubtask
        ? resolveSubtasksForParent({
            parentNodeId: props.deviceId,
            parentChat: active,
            ...(props.allProjectChats === undefined ? {} : { allProjectChats: props.allProjectChats }),
            ...(props.allDeviceChats === undefined ? {} : { allDeviceChats: props.allDeviceChats }),
            ...(props.loadedChatDevices === undefined
              ? {}
              : { loadedDeviceIds: props.loadedChatDevices }),
            ...(props.allDevices === undefined ? {} : { devices: props.allDevices }),
          })
        : undefined
      const openParent =
        parentResolved !== null && props.onOpenProjectChat !== undefined
          ? () =>
              props.onOpenProjectChat?.(
                parentResolved.parentProjectKey,
                parentResolved.link.parent.chatId,
              )
          : undefined
      const showTaskContextBar =
        active.kind === 'task' ||
        (subtaskRollup !== undefined && subtaskRollup.total > 0)
      body = (
        <>
          {showTaskContextBar ? (
            <TaskContextBar
              connection={props.connection}
              connectionOpen={props.connectionOpen}
              deviceOnline={online}
              deviceId={props.deviceId}
              chat={active}
              {...(subtaskRollup !== undefined && subtaskRollup.total > 0 ? { subtaskRollup } : {})}
              {...(props.onOpenTaskPanel === undefined ? {} : { onOpenTaskPanel: props.onOpenTaskPanel })}
              {...(openParent === undefined ? {} : { onOpenParentTask: openParent })}
              onRequestArchive={chat => props.onArchiveChat?.(chat)}
              onFixCi={prompt => {
                prefillSeq.current += 1
                setPrefill({ seq: prefillSeq.current, text: prompt })
              }}
              onRemoteUpdated={status =>
                setChats(current =>
                  current.map(item =>
                    item.chatId === active.chatId ? { ...item, remoteStatus: status } : item,
                  ),
                )
              }
              onNotice={props.onNotice}
            />
          ) : null}
          {activeState === 'ready' ? null : (
            <div className="cbreak warn" role="status">
              <Icon name="warn" />
              <span className="grow">
                {activeState === 'installing'
                  ? CHAT_UI.engineInstallingHint
                  : activeState === 'failed'
                    ? CHAT_UI.engineFailedHint
                    : CHAT_UI.systemEngineMissingFor(
                        getAgentPlugin(active.engine).lifecycle.binary,
                      )}
              </span>
              {activeState === 'failed' ? (
                <button type="button" className="btn sm" onClick={props.onOpenEngineSettings}>
                  {CHAT_UI.openEngineSettings}
                </button>
              ) : null}
            </div>
          )}
          {active.taskKind === 'orchestrator' || active.missionProgress !== undefined ? (
            <MissionBoard
              key={`mission:${active.chatId}`}
              connection={props.connection}
              connectionOpen={props.connectionOpen}
              deviceOnline={online}
              deviceId={props.deviceId}
              chatId={active.chatId}
              activeChatIds={activeMissionChatIds}
              onOpenStageTask={target => {
                if (loaded && !activeMissionChatIds.has(target.chatId)) return props.onNotice('该子任务已归档，请在阶段详情抽屉查看归档摘要或 PR 链接')
                const targetKey = keyForProject({ deviceId: target.deviceId ?? props.deviceId, path: target.projectPath })
                if (props.onOpenProjectChat !== undefined) props.onOpenProjectChat(targetKey, target.chatId)
                else props.onPatch({ activeChatId: target.chatId })
              }}
              onMissionChanged={() => { void refreshList(); props.onChatListChanged?.(props.deviceId) }}
              {...(props.onArchiveChat !== undefined ? { onArchiveMission: () => props.onArchiveChat?.(active) } : {})}
              onNotice={props.onNotice}
            />
          ) : (
            <ChatSession
              ref={sessionRef}
              key={`${active.chatId}:${active.engine}`}
              connection={props.connection}
              {...(parentResolved !== null ? { subtaskReadOnly: { parentProjectName: parentResolved.parentProjectName, goal: parentResolved.link.goal, ...(openParent === undefined ? {} : { onOpenParent: openParent }) } } : {})}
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
              {...(props.onOpenChildSession === undefined
                ? {}
                : { onOpenChildSession: props.onOpenChildSession })}
              onOpenTask={target => {
                const targetKey =
                  target.projectPath !== undefined
                    ? keyForProject({ deviceId: target.nodeId ?? props.deviceId, path: target.projectPath })
                    : Object.entries(props.allProjectChats ?? {}).find(([, list]) =>
                        list.some(entry => entry.chatId === target.chatId),
                      )?.[0] ?? keyForProject({ deviceId: props.deviceId, path: props.projectPath })
                if (props.onOpenProjectChat !== undefined) props.onOpenProjectChat(targetKey, target.chatId)
                else props.onPatch({ activeChatId: target.chatId })
              }}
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
          )}
        </>
      )
    } else {
      body = (
        <div className="cempty">
          <Icon name="agent" />
          <div className="cempty-t">{basename(props.projectPath)}</div>
          <div className="cempty-s">设备当前离线，连接恢复后即可新建任务或切换已有会话。</div>
          {props.onOpenDeviceHost !== undefined ? (
            <button
              type="button"
              className="btn sm"
              data-testid="chat-column-open-device-host"
              onClick={props.onOpenDeviceHost}
            >
              前往本机 Host（聚焦本项目）↗
            </button>
          ) : null}
        </div>
      )
    }

    const current = draftOpen && ready ? undefined : active
    const currentTitle =
      draftOpen && ready
        ? TASK_UI.draftBadge
        : current === undefined
          ? `${basename(props.projectPath)} · ${TASK_UI.draftBadge}`
          : titles[current.chatId] ?? current.title ?? KIND_LABEL[current.engine]
    return (
      <aside
        className="chat-col"
        style={{ width: props.width }}
        aria-label={CHAT_COLUMN_UI.label}
        data-focus-region="chat"
      >
        <ChatColumnHeader
          sidebarVisible={props.sidebarVisible}
          current={current}
          currentTitle={currentTitle}
          lastEngine={lastEngine}
          onShowSidebar={props.onShowSidebar}
          onCollapse={() => props.onPatch({ layout: { chatCollapsed: true } })}
        />
        {body}
      </aside>
    )
  },
)
