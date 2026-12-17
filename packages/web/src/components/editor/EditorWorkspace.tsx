import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'

import { APP_UI, DEVICE_NEEDS_UPDATE_TEXT, EDITOR_PANE_UI } from '../../copy'
import type { TaskRemoteStatus } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { isMac } from '../../hooks/useHotkeys'
import type { EditorTab } from '../../state/appState'
import { DEFAULT_WORKSPACE_LAYOUT, WORKSPACE_LIMITS } from '../../state/workspaceState'
import {
  DEFAULT_ENGINE,
  deviceHasCap,
  isSubtaskSummary,
  type ChatAttachment,
  type ChatSummary,
  type DeviceSummary,
} from '@starhive/protocol'
import { loadChatImagePreview } from '../chat/chatImages'
import { sessionStatusOf } from '../chat/SessionStatusIcon'
import { Splitter } from '../../layout/Splitter'
import { resolveSubtasksForParent } from '../../state/subtaskGraph'
import type { AgentRuntimeSnapshot } from '../../state/chat/types'
import type { PlanDecision } from '../chat/PlanCard'
import { InspectorMissionSwitcher } from './InspectorMissionSwitcher'
import { TaskInspectorPanel } from './TaskInspectorPanel'
import { EditorArea, isFileDirty, type EditorAreaHandle } from './EditorArea'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { FileTree } from './FileTree'
import type { OpenChildSessionOptions, OpenFileOptions } from './projectFilesHelpers'
import { ScmView } from './ScmView'
import { useProjectFiles, type ProjectFilesScene } from './useProjectFiles'

export interface EditorGuard {
  hasDirty: () => boolean
  saveAll: () => Promise<boolean>
  discardAll: () => void
}

/** 快捷键等外部入口用：请求关闭当前文件（未保存时先确认）。 */
export interface EditorWorkspaceHandle {
  requestCloseActive: () => void
  /** 打开任意设备文件（含工作区外的 Markdown / HTML / 图片预览）。 */
  openFile: (path: string, options?: OpenFileOptions) => void
  /** 打开某文件的 Diff 子标签（对话 Diff 卡「在编辑器打开」）。 */
  openDiff: (path: string, ref: 'HEAD' | 'INDEX' | 'MERGE_BASE', baseRef?: string) => void
  openNonGitDiff: (path: string, opts?: { patch?: string; status?: string; baseRootPath?: string }) => void
  /** 在右侧展示区打开只读子会话查看视图（不复用左侧主对话列）。 */
  openChildSession: (options: OpenChildSessionOptions) => void
  /** 展开并切到右侧第 4 个「Task 状态」面板。 */
  openTaskPanel: () => void
  /** 切换文件/Git 侧栏视图（Host Agent 模式切到文件或 Git 视图时同步）。 */
  setSideView?: (view: 'files' | 'scm') => void
  /** 当前文件/选区的引用，含未保存内容。 */
  getAttachment: () => ChatAttachment | null
  /** 已加载目录里的文件路径，供对话输入区 @ 提及。 */
  listFiles: () => string[]
}

export interface EditorWorkspaceProps {
  tab: EditorTab
  active: boolean
  connection: UiConnection | null
  connectionOpen: boolean
  device: DeviceSummary | undefined
  canWrite: boolean
  /** 文件树列宽与折叠状态（由项目工作区管理并持久化）。 */
  treeCollapsed?: boolean
  treeWidth?: number
  /** 嵌入 Host 工作区外层 Activity Bar 时隐藏内部重复 Activity Bar。 */
  hideActivityBar?: boolean
  onTreeWidth?: (width: number) => void
  onShowTree?: () => void
  onToggleTree?: () => void
  /** 当前活跃对话的实时 Agent 运行态（驱动 Activity Bar 角标与 Agent 状态面板）。 */
  agentRuntime?: AgentRuntimeSnapshot | null
  /** 当前活跃对话摘要（驱动右侧第 4 个「Task 状态」面板）。 */
  activeChat?: ChatSummary | null
  allDevices?: readonly DeviceSummary[]
  allProjectChats?: Record<string, ChatSummary[]>
  allDeviceChats?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onSyncSubtaskSummary?: (text: string) => void
  onRequestArchiveChat?: (chat: ChatSummary) => void
  onRequestArchiveProjectChat?: (projectKey: string, chat: ChatSummary) => void
  /** Task Worktree 基线分支；传入后 SCM 面板解锁「分支总改动 vs base」。 */
  baseBranch?: string
  chatId?: string
  chatTitle?: string
  remoteStatus?: TaskRemoteStatus
  onOpenProjectSettings?: () => void
  onOpenChildSession?: (childRef: string, title: string) => void
  onFocusTool?: (toolId: string) => void
  onStopTask?: (toolId: string, childRef?: string) => void
  onDecidePlan?: (requestId: string, decision: PlanDecision) => void
  /** 首次挂载时恢复的打开文件现场。 */
  initialScene?: ProjectFilesScene | null
  /** 打开的文件/当前文件/左栏视图变化时回调，用于持久化现场。 */
  onSceneChange?: (scene: ProjectFilesScene) => void
  onDirtyChange: (key: string, dirty: boolean) => void
  registerGuard: (key: string, guard: EditorGuard | null) => void
  onToast: (message: string) => void
  /** 路径栏「引用此文件 / 引用选区」：附件为 null 时调用方给出提示。 */
  onReferenceFile?: (attachment: ChatAttachment | null) => void
}

/**
 * 文件树 + 编辑器的容器。
 *
 * 文件/Git/保存/冲突状态都在 `useProjectFiles`；外层项目工作区负责对话列、shell 与
 * 三个分隔条的网格。这里只处理「树 + 编辑器」与焦点区域内的快捷键。
 */
export const EditorWorkspace = forwardRef<EditorWorkspaceHandle, EditorWorkspaceProps>(
  function EditorWorkspace(props, ref): ReactNode {
    const { tab, connection, connectionOpen, device, canWrite, onToast, onDirtyChange, registerGuard } =
      props
    const files = useProjectFiles({ project: tab, connection, connectionOpen, device, onToast })
    const areaRef = useRef<EditorAreaHandle>(null)
    const restoredRef = useRef(false)
    const lastSceneRef = useRef('')
    const onSceneChangeRef = useRef(props.onSceneChange)
    onSceneChangeRef.current = props.onSceneChange
    const [sceneReady, setSceneReady] = useState(false)

    useImperativeHandle(
      ref,
      () => ({
        requestCloseActive: () => areaRef.current?.requestCloseActive(),
        openFile: (path, options) => {
          void files.openFile(path, options)
        },
        openDiff: (path, diffRef, baseRef) => {
          void files.openDiff(path, diffRef, baseRef)
        },
        openNonGitDiff: (path, opts) => {
          void files.openNonGitDiff(path, opts)
        },
        openChildSession: options => {
          files.openChildSession(options)
        },
        openTaskPanel: () => {
          files.setView('task')
          if (props.onShowTree !== undefined) props.onShowTree()
          else setLocalCollapsed(false)
        },
        setSideView: view => {
          files.setView(view)
          if (props.onShowTree !== undefined) props.onShowTree()
          else setLocalCollapsed(false)
        },
        getAttachment: () => areaRef.current?.getAttachment() ?? null,
        listFiles: () => files.knownFilePaths(),
      }),
      [files],
    )

    const openLinkedFile = useCallback(
      (path: string, line?: number): void => {
        void files.openFile(path, { ...(line === undefined ? {} : { line }), preview: true })
      },
      [files.openFile],
    )

    const loadImage = useCallback(
      (path: string, mimeType: string): Promise<string> => {
        if (connection === null || !connectionOpen) {
          return Promise.reject(new Error('offline'))
        }
        return loadChatImagePreview(
          connection,
          tab.deviceId,
          path,
          mimeType,
          MAX_PREVIEW_IMAGE_BYTES,
        )
      },
      [connection, connectionOpen, tab.deviceId],
    )

    useEffect(() => {
      onDirtyChange(tab.key, files.dirty)
    }, [files.dirty, onDirtyChange, tab.key])

    // 首次连接可用后恢复现场；只做一次，坏/缺失文件由 restoreScene 自行剔除。
    useEffect(() => {
      if (restoredRef.current) return
      if (props.initialScene === undefined || props.initialScene === null) {
        restoredRef.current = true
        setSceneReady(true)
        return
      }
      if (!connectionOpen) return
      restoredRef.current = true
      void files.restoreScene(props.initialScene).then(() => setSceneReady(true))
      // 只在首次连接可用时恢复；后续滚动窗口由用户操作触发。
    }, [connectionOpen, props.initialScene])

    // 现场变化时持久化：只在打开文件集合、当前文件或左栏视图真正变化时写。
    useEffect(() => {
      const onSceneChange = onSceneChangeRef.current
      if (onSceneChange === undefined) return
      if (!sceneReady) return
      const scene = files.captureScene()
      const signature = JSON.stringify(scene)
      if (signature === lastSceneRef.current) return
      lastSceneRef.current = signature
      onSceneChange(scene)
    }, [files.captureScene, files.docs, sceneReady])

    const guard = useMemo<EditorGuard>(
      () => ({
        hasDirty: files.hasDirty,
        saveAll: files.saveAll,
        discardAll: () => undefined,
      }),
      [files.hasDirty, files.saveAll],
    )

    useEffect(() => {
      registerGuard(tab.key, guard)
      return () => registerGuard(tab.key, null)
      // 只在工作区生命周期内注册一次；guard 内部读 ref，不会拿到过期状态。
    }, [guard, registerGuard, tab.key])

    /**
     * 快捷键只在焦点位于本编辑器区域时处理：保存 ⌘S/Ctrl+S。
     * 不拦截 Ctrl+W；关闭文件由全局 ⌥W 按焦点区域分派（requestCloseActive）。
     */
    const onKeyDownCapture = useCallback(
      (event: KeyboardEvent<HTMLDivElement>): void => {
        if (!props.active) return
        const mac = isMac()
        const mod = mac ? event.metaKey : event.ctrlKey
        if (mod && event.code === 'KeyS') {
          const doc = files.activeDoc
          if (doc === undefined || doc.kind !== 'file' || !isFileDirty(doc)) return
          event.preventDefault()
          void files.saveDoc(doc.id)
        }
      },
      [files.activeDoc, files.saveDoc, props.active],
    )

    const [localCollapsed, setLocalCollapsed] = useState(false)
    const treeCollapsed = props.treeCollapsed ?? localCollapsed
    const agentStatus =
      props.agentRuntime == null
        ? 'ready'
        : sessionStatusOf({
            turnState: props.agentRuntime.turnState,
            pendingApprovals:
              props.agentRuntime.pendingApprovals.length +
              props.agentRuntime.pendingQuestionsCount,
            runningSubagents: props.agentRuntime.runningSubagents,
            runningBgTasks: props.agentRuntime.runningBgTasks,
          })

    const taskRollup = useMemo(
      () =>
        props.activeChat !== null &&
        props.activeChat !== undefined &&
        !isSubtaskSummary(props.activeChat)
          ? resolveSubtasksForParent({
              parentNodeId: tab.deviceId,
              parentChat: props.activeChat,
              ...(props.allProjectChats === undefined ? {} : { allProjectChats: props.allProjectChats }),
              ...(props.allDeviceChats === undefined ? {} : { allDeviceChats: props.allDeviceChats }),
              ...(props.loadedChatDevices === undefined
                ? {}
                : { loadedDeviceIds: props.loadedChatDevices }),
              ...(props.allDevices === undefined ? {} : { devices: props.allDevices }),
            })
          : null,
      [
        props.activeChat,
        props.allDeviceChats,
        props.allDevices,
        props.allProjectChats,
        props.loadedChatDevices,
        tab.deviceId,
      ],
    )

    const clickActivity = (target: 'files' | 'scm' | 'agent' | 'task'): void => {
      if (files.view === target && !treeCollapsed) {
        if (props.onToggleTree !== undefined) props.onToggleTree()
        else setLocalCollapsed(true)
        return
      }
      files.setView(target)
      if (treeCollapsed) {
        if (props.onShowTree !== undefined) props.onShowTree()
        else setLocalCollapsed(false)
      }
    }

    const activeScmDiff = useMemo<
      { path: string; ref: 'HEAD' | 'INDEX' | 'MERGE_BASE'; baseRef?: string } | null
    >(() => {
      const doc = files.activeDoc
      if (doc === undefined || doc.kind !== 'diff') return null
      const prefix = tab.rootPath.endsWith('/') ? tab.rootPath : `${tab.rootPath}/`
      if (!doc.path.startsWith(prefix)) return null
      const relative = doc.path.slice(prefix.length)
      if (doc.id.startsWith('diff:HEAD:')) return { path: relative, ref: 'HEAD' }
      if (doc.id.startsWith('diff:INDEX:')) return { path: relative, ref: 'INDEX' }
      if (doc.id.startsWith('diff:MERGE_BASE:')) {
        const rest = doc.id.slice('diff:MERGE_BASE:'.length)
        const suffix = `:${doc.path}`
        const baseRef = rest.endsWith(suffix) ? rest.slice(0, rest.length - suffix.length) : ''
        return baseRef.length > 0
          ? { path: relative, ref: 'MERGE_BASE', baseRef }
          : { path: relative, ref: 'MERGE_BASE' }
      }
      return null
    }, [files.activeDoc, tab.rootPath])

    const sideTitle =
      files.view === 'files'
        ? EDITOR_PANE_UI.files
        : files.view === 'scm'
          ? EDITOR_PANE_UI.changes(files.gitCount)
          : files.view === 'task'
            ? 'TASK 状态'
            : 'AGENT 状态'

    return (
      <div
        className={`editor-pane${props.active ? '' : ' hidden'}`}
        aria-label={EDITOR_PANE_UI.paneLabel(tab.label)}
        onKeyDownCapture={onKeyDownCapture}
      >
        <div className="editor-body">
          {props.hideActivityBar === true ? null : (
            <nav className="ed-actbar" role="tablist" aria-label={EDITOR_PANE_UI.viewLabel}>
            <button
              type="button"
              role="tab"
              aria-selected={!treeCollapsed && files.view === 'files'}
              className={`ed-actbtn${!treeCollapsed && files.view === 'files' ? ' on' : ''}`}
              title={EDITOR_PANE_UI.files}
              aria-label={EDITOR_PANE_UI.files}
              onClick={() => clickActivity('files')}
            >
              <Icon name="file" />
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!treeCollapsed && files.view === 'scm'}
              className={`ed-actbtn${!treeCollapsed && files.view === 'scm' ? ' on' : ''}`}
              disabled={!files.hasGit}
              title={files.hasGit ? EDITOR_PANE_UI.changes(files.gitCount) : DEVICE_NEEDS_UPDATE_TEXT}
              aria-label={EDITOR_PANE_UI.changes(files.gitCount)}
              onClick={() => clickActivity('scm')}
            >
              <Icon name="git" />
              {files.gitCount > 0 ? (
                <span className="ed-act-badge">
                  {files.gitCount > 99 ? '99+' : files.gitCount}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!treeCollapsed && files.view === 'agent'}
              className={`ed-actbtn${!treeCollapsed && files.view === 'agent' ? ' on' : ''}`}
              title="Agent 运行状态"
              aria-label="Agent 运行状态"
              onClick={() => clickActivity('agent')}
            >
              <Icon name="agent" />
              {agentStatus !== 'done' && agentStatus !== 'ready' ? (
                <span className={`ed-act-dot ${agentStatus}`} aria-hidden="true" />
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!treeCollapsed && files.view === 'task'}
              className={`ed-actbtn${!treeCollapsed && files.view === 'task' ? ' on' : ''}`}
              title="Task 状态与跨项目追踪"
              aria-label="Task 状态"
              onClick={() => clickActivity('task')}
            >
              <Icon name="worktree" />
              {taskRollup !== null && taskRollup.attention > 0 ? (
                <span className="ed-act-dot waiting" aria-hidden="true" />
              ) : taskRollup !== null && taskRollup.running > 0 ? (
                <span className="ed-act-dot running" aria-hidden="true" />
              ) : taskRollup !== null && taskRollup.total > 0 ? (
                <span className="ed-act-badge">{taskRollup.total}</span>
              ) : null}
            </button>
            </nav>
          )}
          {treeCollapsed ? null : (
            <>
              <aside
                className="ed-side"
                style={{ width: props.treeWidth ?? DEFAULT_WORKSPACE_LAYOUT.treeWidth }}
                aria-label={EDITOR_PANE_UI.sideLabel}
              >
                <div className="ed-side-head">
                  <span>{sideTitle}</span>
                </div>
                <div className={`ed-side-pane${files.view === 'files' ? '' : ' hidden'}`}>
                  {files.hasFs ? (
                    <FileTree
                      rootPath={tab.rootPath}
                      entries={files.entries}
                      expanded={files.expanded}
                      gitKinds={files.gitKinds}
                      onToggleDir={files.toggleDir}
                      onOpenFile={path => void files.openFile(path)}
                      onRefresh={path => void files.loadDir(path, true)}
                      onCreateFile={files.createFile}
                      onCreateDir={files.createDir}
                      onRename={files.rename}
                      onDelete={files.remove}
                      onDownload={files.downloadFile}
                      downloadingPaths={files.downloadingPaths}
                      onError={onToast}
                    />
                  ) : (
                    <p className="muted small">{DEVICE_NEEDS_UPDATE_TEXT}</p>
                  )}
                </div>
                <div className={`ed-side-pane${files.view === 'scm' ? '' : ' hidden'}`}>
                  {files.hasGit ? (
                    <ScmView
                      connection={connection}
                      connectionOpen={connectionOpen}
                      deviceId={tab.deviceId}
                      rootPath={tab.rootPath}
                      canWrite={canWrite}
                      refreshToken={files.gitToken}
                      {...(props.baseBranch === undefined ? {} : { baseBranch: props.baseBranch })}
                      {...(props.chatId === undefined ? {} : { chatId: props.chatId })}
                      {...(props.chatTitle === undefined ? {} : { chatTitle: props.chatTitle })}
                      {...(props.remoteStatus === undefined ? {} : { remoteStatus: props.remoteStatus })}
                      {...(props.onOpenProjectSettings === undefined
                        ? {}
                        : { onOpenProjectSettings: props.onOpenProjectSettings })}
                      onToast={onToast}
                      activeDiff={activeScmDiff}
                      onOpenDiff={(path, ref, baseRef) => void files.openDiff(path, ref, baseRef)}
                      onOpenNonGitDiff={(path, opts) => void files.openNonGitDiff(path, opts)}
                      {...(props.activeChat?.projectPath !== undefined ? { baseRootPath: props.activeChat.projectPath } : {})}
                      onChangeCount={files.setGitCount}
                      onStatus={files.onGitStatus}
                    />
                  ) : (
                    <p className="muted small">{DEVICE_NEEDS_UPDATE_TEXT}</p>
                  )}
                </div>
                <div className={`ed-side-pane${files.view === 'agent' ? '' : ' hidden'}`}>
                  <InspectorMissionSwitcher
                    activeChat={props.activeChat ?? null}
                    deviceId={tab.deviceId}
                    connection={connection}
                    connectionOpen={connectionOpen}
                    deviceOnline={device?.status === 'online'}
                    snapshot={props.agentRuntime ?? null}
                    onOpenFile={path => openLinkedFile(path)}
                    {...(props.onOpenProjectChat === undefined
                      ? {}
                      : { onOpenProjectChat: props.onOpenProjectChat })}
                    onToast={onToast}
                    {...(props.onOpenChildSession === undefined
                      ? {}
                      : { onOpenChildSession: props.onOpenChildSession })}
                    {...(props.onFocusTool === undefined ? {} : { onFocusTool: props.onFocusTool })}
                    {...(props.onStopTask === undefined ? {} : { onStopTask: props.onStopTask })}
                    {...(props.onDecidePlan === undefined ? {} : { onDecidePlan: props.onDecidePlan })}
                  />
                </div>
                <div className={`ed-side-pane${files.view === 'task' ? '' : ' hidden'}`}>
                  <TaskInspectorPanel
                    deviceId={tab.deviceId}
                    activeChat={props.activeChat ?? null}
                    {...(props.allDevices === undefined ? {} : { allDevices: props.allDevices })}
                    {...(props.allProjectChats === undefined
                      ? {}
                      : { allProjectChats: props.allProjectChats })}
                    {...(props.allDeviceChats === undefined
                      ? {}
                      : { allDeviceChats: props.allDeviceChats })}
                    {...(props.loadedChatDevices === undefined
                      ? {}
                      : { loadedChatDevices: props.loadedChatDevices })}
                    onInspectSubtask={(item, viewTab) => {
                      files.openSubtask({
                        targetNodeId: item.targetNodeId,
                        targetChatId: item.targetChatId,
                        targetProjectKey: item.targetProjectKey,
                        targetProjectName: item.targetProjectName,
                        targetProjectPath: item.targetProjectPath,
                        title: item.title,
                        ...(item.liveSummary?.worktree?.path === undefined
                          ? {}
                          : { worktreePath: item.liveSummary.worktree.path }),
                        ...(item.branch === undefined ? {} : { branch: item.branch }),
                        ...(item.baseBranch === undefined ? {} : { baseBranch: item.baseBranch }),
                        engine: item.liveSummary?.engine ?? DEFAULT_ENGINE,
                        viewTab,
                      })
                    }}
                    {...(props.onOpenProjectChat === undefined
                      ? {}
                      : { onOpenProjectChat: props.onOpenProjectChat })}
                    {...(props.onSyncSubtaskSummary === undefined
                      ? {}
                      : { onSyncSubtaskSummary: props.onSyncSubtaskSummary })}
                    {...(props.onRequestArchiveChat === undefined
                      ? {}
                      : { onRequestArchive: props.onRequestArchiveChat })}
                    {...(connection !== null && connectionOpen
                      ? {
                          onInterruptSubtask: item => {
                            void connection
                              .interruptChat(item.targetNodeId, item.targetChatId)
                              .catch(() => undefined)
                          },
                        }
                      : {})}
                    {...(props.onRequestArchiveProjectChat === undefined
                      ? {}
                      : { onRequestArchiveSubtask: props.onRequestArchiveProjectChat })}
                  />
                </div>
              </aside>
              {props.onTreeWidth === undefined ? null : (
                <Splitter
                  orientation="vertical"
                  value={props.treeWidth ?? DEFAULT_WORKSPACE_LAYOUT.treeWidth}
                  min={WORKSPACE_LIMITS.treeWidth.min}
                  max={WORKSPACE_LIMITS.treeWidth.max}
                  onChange={props.onTreeWidth}
                  label="调整文件树宽度"
                />
              )}
            </>
          )}

          <EditorArea
            ref={areaRef}
            rootPath={tab.rootPath}
            docs={files.docs}
            activeDocId={files.effectiveActiveDocId}
            connection={connection}
            deviceId={tab.deviceId}
            {...(props.device?.home === undefined ? {} : { deviceHome: props.device.home })}
            agentRuntime={props.agentRuntime ?? null}
            {...(props.allDevices === undefined ? {} : { allDevices: props.allDevices })}
            {...(props.allProjectChats === undefined
              ? {}
              : { allProjectChats: props.allProjectChats })}
            connectionOpen={connectionOpen}
            canWrite={canWrite}
            treeHidden={treeCollapsed}
            onShowTree={props.onShowTree}
            onActivateDoc={files.setActiveDocId}
            onCloseDoc={files.closeDoc}
            onChangeDoc={files.updateDocContent}
            onSaveDoc={files.saveDoc}
            onRevertDoc={files.revertDoc}
            onToggleDiffMode={files.toggleDiffMode}
            onToggleViewMode={files.toggleFileViewMode}
            onChangeSubtaskTab={files.setSubtaskDocTab}
            {...(props.onOpenProjectChat === undefined
              ? {}
              : { onOpenProjectChat: props.onOpenProjectChat })}
            {...(props.onRequestArchiveProjectChat === undefined
              ? {}
              : { onRequestArchiveSubtask: props.onRequestArchiveProjectChat })}
            onOpenFile={openLinkedFile}
            onOpenDiff={path => void files.openDiff(path, 'HEAD')}
            onOpenChildSession={(childRef, title) => {
              const currentDoc = files.activeDoc
              if (currentDoc?.kind === 'child-session') {
                files.openChildSession({
                  chatId: currentDoc.chatId,
                  childRef,
                  title,
                  engine: currentDoc.engine,
                })
                return
              }
              props.onOpenChildSession?.(childRef, title)
            }}
            loadImage={loadImage}
            onExternalViewDiff={files.externalViewDiff}
            onExternalReload={files.externalReload}
            onExternalKeep={files.externalKeep}
            onResolveConflictMine={files.resolveMine}
            onResolveConflictTheirs={files.resolveTheirs}
            onDownloadFile={files.downloadFile}
            downloadingPaths={files.downloadingPaths}
            onToast={onToast}
            onReferenceFile={() => {
              const attachment = areaRef.current?.getAttachment() ?? null
              if (props.onReferenceFile === undefined) onToast(APP_UI.referenceNoChat)
              else props.onReferenceFile(attachment)
            }}
          />
        </div>
      </div>
    )
  },
)
