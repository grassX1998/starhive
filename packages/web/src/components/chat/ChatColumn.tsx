import {
  getAgentPlugin,
  isSubtaskSummary,
  type ChatAttachment,
  type ChatEngine,
  type ChatSummary,
  type DeviceSummary,
  type MissionGetResponse,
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

import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_COLUMN_UI, CHAT_UI, KIND_LABEL, TASK_UI, basename, deviceCapAvailable } from '../../copy'
import { Icon } from '../../icons'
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
import type { PlanDecision } from './PlanCard'
import {
  computeDualFaceState,
  PlanMissionDualFaceBar,
  type PlanMissionFace,
} from './PlanMissionDualFaceBar'
import { collectActiveChatIds, MissionBoard } from './MissionBoard'
import { TaskContextBar } from './TaskContextBar'
import { TaskPlanReviewPanel } from './TaskStagingDrafts'
import { TaskDraftView } from './TaskDraftView'
import { useChatColumnList } from './useChatColumnList'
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
  attach: (attachment: ChatAttachment) => void
  openChildSession: (childRef: string, title: string) => void
  focusTool: (toolId: string) => void
  stopTask: (toolId: string, childRef?: string) => void
  decidePlan: (requestId: string, decision: PlanDecision) => void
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
  onOpenNonGitDiff?: (path: string, opts?: { patch?: string; status?: string; baseRootPath?: string }) => void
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
}

/**
 * 项目工作区最左侧的对话列（§8.4）。
 *
 * 对话列表 = `chat.list` 按 `projectForCwd` 过滤到当前项目；新建/切换对话走
 * `chat.create` / `chat.subscribe`；移除项目只解除归属，不结束对话。
 */
export const ChatColumn = forwardRef<ChatColumnHandle, ChatColumnProps>(
  function ChatColumn(props, ref): ReactNode {
    const [titles, setTitles] = useState<Record<string, string>>({})
    const [attachments, setAttachments] = useState<ChatAttachment[]>([])
    const [sheet, setSheet] = useState<CatalogSheetKind | null>(null)
    const [prefill, setPrefill] = useState<{ seq: number; text: string } | null>(null)
    const [draftOpen, setDraftOpen] = useState(() => (props.draftRequest?.seq ?? 0) > 0)
    const [dualFace, setDualFace] = useState<PlanMissionFace>('plan')
    const [liveMissionData, setLiveMissionData] = useState<MissionGetResponse | null>(null)
    const lastDraftSeq = useRef(props.draftRequest?.seq ?? 0)
    const prevActiveChatId = useRef<string | null>(props.activeChatId)
    const syncedDualFaceChatIdRef = useRef<string | null>(null)
    const prefillSeq = useRef(0)
    const pendingActive = useRef<string | null>(null)
    const syncActiveRef = useRef<{ chatId: string; startedAtVersion: number } | null>(null)
    const onPatchRef = useRef(props.onPatch)
    onPatchRef.current = props.onPatch
    const sessionRef = useRef<ChatSessionHandle>(null)

    const chatCapable = deviceCapAvailable(props.device, 'chat')
    const online = props.device?.status === 'online'
    const ready = props.connectionOpen && online && chatCapable

    const {
      chats,
      loaded,
      listVersion,
      managedByDeviceCache,
      refreshList,
      addOptimisticChat,
      updateRemoteStatus,
    } = useChatColumnList({
      deviceId: props.deviceId,
      projectPath: props.projectPath,
      device: props.device,
      projects: props.projects,
      connection: props.connection,
      ready,
      ...(props.knownChats !== undefined ? { knownChats: props.knownChats } : {}),
      ...(props.allDeviceChats !== undefined ? { allDeviceChats: props.allDeviceChats } : {}),
      ...(props.loadedChatDevices !== undefined ? { loadedChatDevices: props.loadedChatDevices } : {}),
      onNotice: props.onNotice,
      ...(props.onChatListChanged !== undefined ? { onChatListChanged: props.onChatListChanged } : {}),
    })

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
        syncedDualFaceChatIdRef.current = null
        setDraftOpen(false)
        setLiveMissionData(null)
      }
      if (props.activeChatId !== null && active?.chatId === props.activeChatId && syncedDualFaceChatIdRef.current !== props.activeChatId) {
        syncedDualFaceChatIdRef.current = props.activeChatId
        setDualFace(active.taskKind === 'orchestrator' || active.missionProgress !== undefined ? 'mission' : 'plan')
      }
    }, [props.activeChatId, active])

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
        decidePlan: (requestId, decision) => {
          sessionRef.current?.decidePlan(requestId, decision)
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
    let canOpenChanges = false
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
              addOptimisticChat({
                chatId,
                engine,
                cwd: props.projectPath,
                mode: modesForEngine(engine)[0] ?? 'default',
                turnState: 'idle',
                pendingApprovals: 0,
                createdAt: nowIso,
                updatedAt: nowIso,
                lastSeq: 0,
              })
              props.onPatch({ activeChatId: chatId })
              if (!managedByDeviceCache) void refreshList()
              props.onChatListChanged?.(props.deviceId)
            }}
            onNotice={props.onNotice}
          />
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
      const openChatById = (targetChatId: string, projectPathHint?: string, targetDeviceId?: string): void => {
        const effectiveDevId = targetDeviceId ?? props.deviceId
        const targetKey =
          projectPathHint !== undefined
            ? keyForProject({ deviceId: effectiveDevId, path: projectPathHint })
            : Object.entries(props.allProjectChats ?? {}).find(([, list]) =>
                list.some(entry => entry.chatId === targetChatId),
              )?.[0] ?? keyForProject({ deviceId: effectiveDevId, path: props.projectPath })
        if (props.onOpenProjectChat !== undefined) props.onOpenProjectChat(targetKey, targetChatId)
        else props.onPatch({ activeChatId: targetChatId })
      }
      const df = computeDualFaceState({
        active,
        chats,
        ...(props.knownChats !== undefined ? { knownChats: props.knownChats } : {}),
        ...(props.allProjectChats !== undefined ? { allProjectChats: props.allProjectChats } : {}),
        ...(props.allDeviceChats !== undefined ? { allDeviceChats: props.allDeviceChats } : {}),
        activeChatIds: activeMissionChatIds,
        loaded,
        dualFace,
        liveMissionData,
      })
      const missionDeviceId = df.effectiveMissionDeviceId ?? props.deviceId
      const missionDeviceOnline =
        missionDeviceId === props.deviceId
          ? online
          : props.allDevices?.find(d => d.deviceId === missionDeviceId)?.status === 'online'
      const showTaskContextBar =
        df.contextBarChat.kind === 'task' || (subtaskRollup !== undefined && subtaskRollup.total > 0)
      canOpenChanges = !df.renderMissionFace
      body = (
        <>
          {showTaskContextBar ? (
            <TaskContextBar
              connection={props.connection}
              connectionOpen={props.connectionOpen}
              deviceOnline={online}
              deviceId={props.deviceId}
              chat={df.contextBarChat}
              {...(subtaskRollup !== undefined && subtaskRollup.total > 0 ? { subtaskRollup } : {})}
              {...(props.onOpenTaskPanel === undefined ? {} : { onOpenTaskPanel: props.onOpenTaskPanel })}
              {...(openParent === undefined ? {} : { onOpenParentTask: openParent })}
              missionArchived={df.pair.isMissionArchived}
              onMissionDataChange={setLiveMissionData}
              onOpenMission={missionChatId => {
                if (df.pair.paired && df.pair.missionChatId === missionChatId) setDualFace('mission')
                else openChatById(missionChatId)
              }}
              onProposeMission={prompt => {
                prefillSeq.current += 1
                setPrefill({ seq: prefillSeq.current, text: prompt })
              }}
              onWorkspacePromoted={() => {
                if (!managedByDeviceCache) void refreshList()
                props.onChatListChanged?.(props.deviceId)
              }}
              onRequestArchive={chat => props.onArchiveChat?.(df.pair.paired && dualFace === 'mission' ? df.effectiveMissionChat : chat)}
              onFixCi={prompt => { prefillSeq.current += 1; setPrefill({ seq: prefillSeq.current, text: prompt }) }}
              onRemoteUpdated={status => updateRemoteStatus(df.contextBarChat.chatId, status)}
              onNotice={props.onNotice}
              {...(props.onOpenNonGitDiff !== undefined ? { onOpenNonGitDiff: props.onOpenNonGitDiff } : {})}
            />
          ) : null}
          {df.pair.paired ? (
            <PlanMissionDualFaceBar
              face={dualFace} onChangeFace={setDualFace}
              {...(df.missionPhase !== undefined ? { missionPhase: df.missionPhase } : {})}
              doneStages={df.doneStages} totalStages={df.totalStages}
              planAttention={(df.effectivePlanChat.pendingApprovals ?? 0) > 0}
            />
          ) : null}
          {!df.renderMissionFace && df.effectivePlanChat.kind === 'task' ? (
            <TaskPlanReviewPanel
              connection={props.connection} connectionOpen={props.connectionOpen}
              deviceOnline={online} deviceId={props.deviceId} chat={df.effectivePlanChat}
              onDraftsUpdated={() => {
                if (!managedByDeviceCache) void refreshList()
                props.onChatListChanged?.(props.deviceId)
              }}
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
          {df.renderMissionFace ? (
            <MissionBoard
              key={`mission:${missionDeviceId}:${df.effectiveMissionChatId}`}
              connection={props.connection}
              connectionOpen={props.connectionOpen}
              deviceOnline={missionDeviceOnline}
              deviceId={missionDeviceId}
              chatId={df.effectiveMissionChatId}
              activeChatIds={activeMissionChatIds}
              onDataChange={setLiveMissionData}
              onOpenStageTask={target => {
                const isHiddenWorkspace =
                  target.workspaceTarget === 'device_workspace' || target.workspaceTarget === 'bot_ui'
                const canCheckArchive = !isHiddenWorkspace || props.allDeviceChats !== undefined
                if (loaded && canCheckArchive && !activeMissionChatIds.has(target.chatId)) {
                  return props.onNotice('该子任务已归档，请在阶段详情抽屉查看归档摘要或 PR 链接')
                }
                const targetKey = keyForProject({ deviceId: target.deviceId ?? missionDeviceId, path: target.projectPath })
                if (props.onOpenProjectChat !== undefined) props.onOpenProjectChat(targetKey, target.chatId)
                else props.onPatch({ activeChatId: target.chatId })
              }}
              onOpenOwnerPlan={target => {
                if (df.pair.paired && df.pair.planChat?.chatId === target.chatId) setDualFace('plan')
                else openChatById(target.chatId, target.projectPath, df.pair.planDeviceId)
              }}
              onMissionChanged={() => {
                if (!managedByDeviceCache) void refreshList()
                props.onChatListChanged?.(missionDeviceId)
              }}
              {...(props.onArchiveChat !== undefined ? { onArchiveMission: () => props.onArchiveChat?.(df.effectiveMissionChat) } : {})}
              onNotice={props.onNotice}
            />
          ) : (
            <ChatSession
              ref={sessionRef}
              key={`${df.effectivePlanChat.chatId}:${df.effectivePlanChat.engine}`}
              connection={props.connection}
              {...(parentResolved !== null ? { subtaskReadOnly: { parentProjectName: parentResolved.parentProjectName, goal: parentResolved.link.goal, ...(openParent === undefined ? {} : { onOpenParent: openParent }) } } : {})}
              deviceId={props.deviceId}
              chatId={df.effectivePlanChat.chatId}
              engine={df.effectivePlanChat.engine}
              summary={df.effectivePlanChat}
              connectionOpen={props.connectionOpen}
              deviceOnline={online}
              deviceHome={props.device?.home}
              attachments={attachments}
              onClearAttachments={() => setAttachments([])}
              onRemoveAttachment={index =>
                setAttachments(current => current.filter((_, cursor) => cursor !== index))
              }
              onAttach={attachFromEditor}
              onTitle={title => setTitles(current => ({ ...current, [df.effectivePlanChat.chatId]: title }))}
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
          chats={activeChats}
          titles={titles}
          canCreate={ready}
          canOpenChanges={canOpenChanges}
          onSelectChat={chatId => {
            setDraftOpen(false)
            props.onPatch({ activeChatId: chatId })
          }}
          onNewChat={() => setDraftOpen(true)}
          onOpenChanges={() => setSheet('changes')}
          onShowSidebar={props.onShowSidebar}
          onCollapse={() => props.onPatch({ layout: { chatCollapsed: true } })}
        />
        {body}
      </aside>
    )
  },
)
