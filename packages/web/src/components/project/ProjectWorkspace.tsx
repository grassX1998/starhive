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
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import {
  APP_UI,
  PROJECT_UI,
  TASK_UI,
} from '../../copy'
import { Icon } from '../../icons'
import {
  collectWorktreePaths,
  filterSessionsForRoot,
  hideShellPatch,
  visibleShells,
  type ShellVisibilityPrefs,
} from '../../state/projects'
import {
  WORKSPACE_LIMITS,
  buildWorkspaceScopePatch,
  readWorkspaceScope,
  resolveWorkspaceLayout,
  type ScopeScene,
  type WorkspacePatch,
  type WorkspaceState,
} from '../../state/workspaceState'
import { ChatColumn, type ChatColumnHandle } from '../chat/ChatColumn'
import type { AgentRuntimeSnapshot } from '../editor/AgentInspectorPanel'
import { EditorWorkspace, type EditorGuard, type EditorWorkspaceHandle } from '../editor/EditorWorkspace'
import { ShellPanel } from './ShellPanel'
import { Splitter } from './Splitter'
import type { TerminalRuntime } from './terminalTab'

export interface ProjectWorkspaceHandle {
  toggleChat: () => void
  toggleTree: () => void
  toggleShell: () => void
  focusChat: () => void
  hideActiveShell: () => void
  requestCloseActive: () => void
  createShell: () => void
}

export interface ProjectWorkspaceProps {
  projectKey: string
  project: Project | undefined
  deviceId: string
  path: string
  name: string
  device: DeviceSummary | undefined
  enabledEngines?: ReadonlySet<ChatEngine>
  scene: WorkspaceState
  sessions: readonly SessionInfo[]
  /** 整台设备的全部未过滤终端，用于按 activeChat.worktree.path 严格隔离底部 ShellPanel。 */
  deviceSessions?: readonly SessionInfo[]
  /** 侧栏共享的该项目未归档对话摘要，用于新建后零延迟切换。 */
  projectChats?: readonly ChatSummary[]
  /** 全部设备与跨项目对话缓存，供右侧「Task 状态」面板去中心化本地 Join。 */
  allDevices?: readonly DeviceSummary[]
  allProjectChats?: Record<string, ChatSummary[]>
  allDeviceChats?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  onOpenProjectChat?: (key: string, chatId: string) => void
  projects: readonly Project[]
  labels: Map<string, string>
  runtime: Record<string, TerminalRuntime>
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  sidebarVisible: boolean
  active: boolean
  draftRequest?: { seq: number } | null
  onDraftDismiss?: () => void
  onArchiveChat?: (chat: ChatSummary) => void
  onArchiveProjectChat?: (projectKey: string, chat: ChatSummary) => void
  onChatListChanged?: (deviceId: string) => void
  onPatch: (patch: WorkspacePatch) => void
  onDirtyChange: (key: string, dirty: boolean) => void
  registerGuard: (key: string, guard: EditorGuard | null) => void
  onToast: (message: string) => void
  onCreateShell: (kind: SessionKind, cwd?: string) => void
  onReconnect: (key: string) => void
  onShellMenu: (event: ReactMouseEvent, session: SessionInfo) => void
  onShowSidebar: () => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onOpenUpdates: () => void
  onOpenEngineSettings: () => void
  onOpenProjectSettings?: () => void
  onReportChatTasks?: (
    deviceId: string,
    chatId: string,
    runningSubagents: number,
    runningBgTasks: number,
  ) => void
}

/**
 * v2 项目工作区（§8.2 / §8.4 / §8.12）：
 *
 * ```
 * 对话列（通高） | 文件树 | 编辑器
 *                | 底部 shell（横跨文件树与编辑器）
 * ```
 *
 * 布局与现场经 `workspace-patch` 写回 reducer 与 localStorage；响应式自动折叠不写入
 * 用户偏好。挂载策略：只挂载当前工作区（有脏文件的工作区由 App 保持挂载）。
 */
export const ProjectWorkspace = forwardRef<ProjectWorkspaceHandle, ProjectWorkspaceProps>(
  function ProjectWorkspace(props, ref): ReactNode {
    const { sessions, runtime, device } = props
    const workspace = props.scene
    const layout = workspace.layout
    const rootRef = useRef<HTMLElement>(null)
    const [mainSize, setMainSize] = useState({ width: 0, height: 0 })
    const mainWidth = mainSize.width
    const [viewportWidth, setViewportWidth] = useState(() =>
      typeof window === 'undefined' ? 1440 : window.innerWidth,
    )
    const [mobile, setMobile] = useState<'chat' | 'files' | 'term'>('chat')
    const [agentRuntime, setAgentRuntime] = useState<AgentRuntimeSnapshot | null>(null)
    const [reportedActiveChat, setReportedActiveChat] = useState<ChatSummary | undefined>(undefined)
    const [dirtyByRoot, setDirtyByRoot] = useState<Record<string, boolean>>({})

    useEffect(() => {
      const root = rootRef.current
      if (root === null || typeof ResizeObserver === 'undefined') return
      const update = (width: number, height: number): void => {
        setMainSize(prev =>
          prev.width === width && prev.height === height ? prev : { width, height },
        )
      }
      const observer = new ResizeObserver(entries => {
        const rect = entries[0]?.contentRect
        if (rect !== undefined) update(rect.width, rect.height)
      })
      observer.observe(root)
      update(root.clientWidth, root.clientHeight)
      return () => observer.disconnect()
    }, [])

    useEffect(() => {
      const onResize = (): void => setViewportWidth(window.innerWidth)
      window.addEventListener('resize', onResize)
      return () => window.removeEventListener('resize', onResize)
    }, [])

    const narrow = viewportWidth < 760
    const autoTree = !narrow && mainWidth > 0 && mainWidth < 1100
    const autoChat = !narrow && mainWidth > 0 && mainWidth < 860
    const treeCollapsed = narrow ? false : layout.treeCollapsed || autoTree
    const chatCollapsed = narrow ? false : layout.chatCollapsed || autoChat

    const activeChat = useMemo(() => {
      if (workspace.activeChatId === null) return undefined
      if (reportedActiveChat !== undefined && reportedActiveChat.chatId === workspace.activeChatId) {
        return reportedActiveChat
      }
      return props.projectChats?.find(chat => chat.chatId === workspace.activeChatId)
    }, [props.projectChats, reportedActiveChat, workspace.activeChatId])

    const activeWorktree =
      activeChat?.kind === 'task' &&
      activeChat.worktree !== undefined &&
      activeChat.worktree.cleanedAt === undefined
        ? activeChat.worktree
        : undefined
    const effectiveRoot = activeWorktree?.path ?? props.path
    const isTaskScope = effectiveRoot !== props.path
    const knownWorktreePaths = useMemo(
      () => collectWorktreePaths(props.projectChats ?? []),
      [props.projectChats],
    )
    const scopedSessions = useMemo(() => {
      if (props.deviceSessions === undefined && !isTaskScope && knownWorktreePaths.length === 0) {
        return [...sessions]
      }
      return filterSessionsForRoot(
        props.deviceSessions ?? sessions,
        effectiveRoot,
        device?.home,
        knownWorktreePaths,
      )
    }, [device?.home, effectiveRoot, isTaskScope, knownWorktreePaths, props.deviceSessions, sessions])

    const activeScope = readWorkspaceScope(workspace, effectiveRoot, props.path)
    const shellPrefs: ShellVisibilityPrefs = {
      hiddenShells: activeScope.hiddenShells,
      activeShell: activeScope.activeShell,
    }

    const dirtyRoots = useMemo(
      () =>
        Object.keys(dirtyByRoot).filter(
          root => dirtyByRoot[root] === true && root !== effectiveRoot,
        ),
      [dirtyByRoot, effectiveRoot],
    )
    const mountedRoots = useMemo(
      () => [effectiveRoot, ...dirtyRoots],
      [dirtyRoots, effectiveRoot],
    )
    const anyDirty = useMemo(
      () => Object.values(dirtyByRoot).some(Boolean),
      [dirtyByRoot],
    )
    const { onDirtyChange, projectKey, registerGuard } = props

    useEffect(() => {
      onDirtyChange(projectKey, anyDirty)
    }, [anyDirty, onDirtyChange, projectKey])

    const editorRefs = useRef(new Map<string, EditorWorkspaceHandle>())
    const guardsRef = useRef(new Map<string, EditorGuard>())
    const chatRef = useRef<ChatColumnHandle>(null)
    const latest = useRef({ props, layout, sessions: scopedSessions, shellPrefs, effectiveRoot })
    latest.current = { props, layout, sessions: scopedSessions, shellPrefs, effectiveRoot }

    useEffect(() => {
      const combinedGuard: EditorGuard = {
        hasDirty: () => [...guardsRef.current.values()].some(guard => guard.hasDirty()),
        saveAll: async () => {
          for (const guard of guardsRef.current.values()) {
            if (guard.hasDirty() && !(await guard.saveAll())) return false
          }
          return true
        },
        discardAll: () => {
          for (const guard of guardsRef.current.values()) guard.discardAll()
        },
      }
      registerGuard(projectKey, combinedGuard)
      return () => registerGuard(projectKey, null)
    }, [projectKey, registerGuard])

    const handleScopeDirty = useCallback((root: string, dirty: boolean) => {
      setDirtyByRoot(current => {
        const prev = current[root] === true
        if (prev === dirty) return current
        if (!dirty) {
          const next = { ...current }
          delete next[root]
          return next
        }
        return { ...current, [root]: true }
      })
    }, [])

    const handleScopeGuard = useCallback((root: string, guard: EditorGuard | null) => {
      if (guard === null) guardsRef.current.delete(root)
      else guardsRef.current.set(root, guard)
    }, [])

    useImperativeHandle(
      ref,
      () => ({
        toggleChat: () => {
          const current = latest.current.props.scene.layout
          latest.current.props.onPatch({ layout: { chatCollapsed: !current.chatCollapsed } })
        },
        toggleTree: () => {
          const current = latest.current.props.scene.layout
          latest.current.props.onPatch({ layout: { treeCollapsed: !current.treeCollapsed } })
        },
        toggleShell: () => {
          const current = latest.current.props.scene.layout
          latest.current.props.onPatch({ layout: { shellCollapsed: !current.shellCollapsed } })
        },
        focusChat: () => {
          latest.current.props.onPatch({ layout: { chatCollapsed: false } })
          window.setTimeout(() => {
            const input = rootRef.current?.querySelector<HTMLElement>('[data-chat-focus]')
            input?.focus()
          }, 0)
        },
        hideActiveShell: () => {
          const current = latest.current
          const { active } = visibleShells(current.sessions, current.shellPrefs)
          if (active === undefined) return
          const patch = hideShellPatch(current.sessions, current.shellPrefs, active, active)
          current.props.onPatch(
            buildWorkspaceScopePatch(
              current.props.scene,
              current.effectiveRoot,
              current.props.path,
              patch,
            ),
          )
        },
        requestCloseActive: () => editorRefs.current.get(latest.current.effectiveRoot)?.requestCloseActive(),
        createShell: () => {
          latest.current.props.onCreateShell('shell', latest.current.effectiveRoot)
        },
      }),
      [],
    )

    const setLayout = (partial: WorkspacePatch['layout']): void => {
      props.onPatch({ layout: partial })
    }

    const handleShellPatch = (patch: WorkspacePatch): void => {
      const scopePartial: Partial<ScopeScene> = {}
      if (patch.hiddenShells !== undefined) scopePartial.hiddenShells = patch.hiddenShells
      if (patch.activeShell !== undefined) scopePartial.activeShell = patch.activeShell
      const scoped =
        patch.hiddenShells !== undefined || patch.activeShell !== undefined
          ? buildWorkspaceScopePatch(workspace, effectiveRoot, props.path, scopePartial)
          : {}
      props.onPatch({
        ...scoped,
        ...(patch.layout === undefined ? {} : { layout: patch.layout }),
      })
    }

    const banner =
      workspace.localReason === 'device-deleted'
        ? PROJECT_UI.deviceDeletedBanner
        : workspace.localReason === 'removed'
          ? PROJECT_UI.removedBanner
          : device !== undefined && device.status !== 'online'
            ? PROJECT_UI.deviceOfflineBanner
            : undefined
    const bannerTone = workspace.localReason === 'device-deleted' ? 'err' : 'warn'

    const { chatWidth, treeWidth, shellHeight, maxChatWidth } = resolveWorkspaceLayout(
      layout,
      mainSize.width,
      mainSize.height,
    )
    const effectiveLayout = {
      ...layout,
      chatWidth,
      treeWidth,
      shellHeight,
    }

    return (
      <section
        ref={rootRef}
        className={`proj-ws${narrow ? ' narrow' : ''}${props.active ? '' : ' hidden'}`}
        data-m={narrow ? mobile : undefined}
      >
        {narrow ? (
          <div className="seg" role="tablist" aria-label="工作区视图">
            {(
              [
                ['chat', '对话'],
                ['files', '文件'],
                ['term', '终端'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={mobile === value}
                className={mobile === value ? 'on' : ''}
                onClick={() => setMobile(value)}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
        <div className="ws-grid">
          <ChatColumn
            ref={chatRef}
            deviceId={props.deviceId}
            projectPath={props.path}
            device={device}
            {...(props.enabledEngines === undefined ? {} : { enabledEngines: props.enabledEngines })}
            projects={props.projects}
            width={chatWidth}
            collapsed={chatCollapsed}
            sidebarVisible={props.sidebarVisible}
            connection={props.connection}
            connectionOpen={props.connectionOpen}
            activeChatId={workspace.activeChatId}
            {...(props.projectChats === undefined ? {} : { knownChats: props.projectChats })}
            {...(props.allDevices === undefined ? {} : { allDevices: props.allDevices })}
            {...(props.allProjectChats === undefined ? {} : { allProjectChats: props.allProjectChats })}
            {...(props.allDeviceChats === undefined ? {} : { allDeviceChats: props.allDeviceChats })}
            {...(props.loadedChatDevices === undefined
              ? {}
              : { loadedChatDevices: props.loadedChatDevices })}
            {...(props.onOpenProjectChat === undefined
              ? {}
              : { onOpenProjectChat: props.onOpenProjectChat })}
            onOpenTaskPanel={() => {
              editorRefs.current.get(effectiveRoot)?.openTaskPanel()
              if (narrow) setMobile('files')
            }}
            onPatch={props.onPatch}
            onShowSidebar={props.onShowSidebar}
            onNotice={props.onToast}
            onOpenDiff={path => {
              editorRefs.current.get(effectiveRoot)?.openDiff(path, 'HEAD')
              if (narrow) setMobile('files')
            }}
            onOpenFile={(path, line) => {
              editorRefs.current.get(effectiveRoot)?.openFile(path, {
                ...(line === undefined ? {} : { line }),
                preview: true,
              })
              if (narrow) setMobile('files')
            }}
            onOpenChildSession={info => {
              editorRefs.current.get(effectiveRoot)?.openChildSession(info)
              if (narrow) setMobile('files')
            }}
            onOpenEngineSettings={props.onOpenEngineSettings}
            onOpenUpdates={props.onOpenUpdates}
            onDeviceUpdate={props.onDeviceUpdate}
            requestAttachment={() => editorRefs.current.get(effectiveRoot)?.getAttachment() ?? null}
            listMentionFiles={() => editorRefs.current.get(effectiveRoot)?.listFiles() ?? []}
            draftRequest={props.draftRequest ?? null}
            {...(props.onDraftDismiss === undefined ? {} : { onDraftDismiss: props.onDraftDismiss })}
            {...(props.onArchiveChat === undefined ? {} : { onArchiveChat: props.onArchiveChat })}
            {...(props.onChatListChanged === undefined
              ? {}
              : { onChatListChanged: props.onChatListChanged })}
            onActiveChatChange={setReportedActiveChat}
            onAgentRuntime={snapshot => {
              setAgentRuntime(snapshot)
              if (snapshot !== null) {
                props.onReportChatTasks?.(
                  snapshot.deviceId,
                  snapshot.chatId,
                  snapshot.runningSubagents,
                  snapshot.runningBgTasks,
                )
              }
            }}
          />
          {chatCollapsed || narrow ? null : (
            <Splitter
              orientation="vertical"
              value={chatWidth}
              min={WORKSPACE_LIMITS.chatWidth.min}
              max={maxChatWidth}
              onChange={width => setLayout({ chatWidth: width })}
              label="调整对话列宽度"
            />
          )}
          <div className="ws-right">
            {banner === undefined ? null : (
              <div className={`strip ${bannerTone}`} role="status">
                <Icon name={bannerTone === 'err' ? 'alert' : 'warn'} />
                {banner}
              </div>
            )}
            {isTaskScope || (props.projectChats?.some(chat => chat.kind === 'task') ?? false) ? (
              <div
                className={`ws-scope-bar${isTaskScope ? ' task' : ''}`}
                role="status"
                aria-label="当前工作区作用域"
              >
                <span className={`ws-scope-badge${isTaskScope ? ' task' : ''}`}>
                  <Icon name={isTaskScope ? 'worktree' : 'project'} />
                  {isTaskScope ? TASK_UI.scopeTaskBadge : TASK_UI.scopePrimaryBadge}
                </span>
                {activeWorktree !== undefined ? (
                  <span className="ws-scope-branch">
                    <Icon name="branch" />
                    <code>{activeWorktree.branch}</code>
                  </span>
                ) : null}
                <span className="ws-scope-path mono" title={effectiveRoot}>
                  {effectiveRoot}
                </span>
              </div>
            ) : null}
            <div className="ws-upper">
              {mountedRoots.map(root => {
                const scopeScene = readWorkspaceScope(workspace, root, props.path)
                const isRootActive = root === effectiveRoot
                const rootTabKey =
                  root === props.path ? props.projectKey : `${props.projectKey}\u0000wt:${root}`
                const rootBaseBranch =
                  isRootActive && activeWorktree !== undefined
                    ? activeWorktree.baseBranch
                    : undefined
                return (
                  <EditorWorkspace
                    key={root}
                    ref={handle => {
                      if (handle === null) editorRefs.current.delete(root)
                      else editorRefs.current.set(root, handle)
                    }}
                    tab={{
                      type: 'editor',
                      key: rootTabKey,
                      deviceId: props.deviceId,
                      rootPath: root,
                      label:
                        root === props.path
                          ? props.name
                          : `${props.name} · ${activeWorktree?.branch ?? 'worktree'}`,
                    }}
                    active={props.active && isRootActive}
                    connection={props.connection}
                    connectionOpen={props.connectionOpen}
                    device={device}
                    canWrite={props.canWrite}
                    treeCollapsed={treeCollapsed}
                    treeWidth={treeWidth}
                    onTreeWidth={width => setLayout({ treeWidth: width })}
                    onShowTree={() => setLayout({ treeCollapsed: false })}
                    onToggleTree={() => setLayout({ treeCollapsed: !treeCollapsed })}
                    agentRuntime={isRootActive ? agentRuntime : null}
                    activeChat={isRootActive ? (activeChat ?? null) : null}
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
                    {...(props.onOpenProjectChat === undefined
                      ? {}
                      : { onOpenProjectChat: props.onOpenProjectChat })}
                    onSyncSubtaskSummary={text => {
                      chatRef.current?.prefillInput(text)
                      if (narrow) setMobile('chat')
                    }}
                    {...(props.onArchiveChat === undefined
                      ? {}
                      : { onRequestArchiveChat: props.onArchiveChat })}
                    {...(props.onArchiveProjectChat === undefined
                      ? {}
                      : { onRequestArchiveProjectChat: props.onArchiveProjectChat })}
                    {...(rootBaseBranch === undefined ? {} : { baseBranch: rootBaseBranch })}
                    {...(isRootActive && activeChat !== undefined
                      ? {
                          chatId: activeChat.chatId,
                          ...(activeChat.title !== undefined ? { chatTitle: activeChat.title } : {}),
                          ...(activeChat.remoteStatus !== undefined
                            ? { remoteStatus: activeChat.remoteStatus }
                            : {}),
                        }
                      : {})}
                    {...(props.onOpenProjectSettings !== undefined
                      ? { onOpenProjectSettings: props.onOpenProjectSettings }
                      : {})}
                    onOpenChildSession={(childRef, title) => {
                      if (agentRuntime !== null && isRootActive) {
                        editorRefs.current.get(root)?.openChildSession({
                          chatId: agentRuntime.chatId,
                          childRef,
                          title,
                          engine: agentRuntime.engine,
                        })
                        if (narrow) setMobile('files')
                        return
                      }
                      chatRef.current?.openChildSession(childRef, title)
                      if (narrow) setMobile('chat')
                    }}
                    onFocusTool={toolId => {
                      chatRef.current?.focusTool(toolId)
                      if (narrow) setMobile('chat')
                    }}
                    onStopTask={(toolId, childRef) => {
                      chatRef.current?.stopTask(toolId, childRef)
                    }}
                    initialScene={
                      scopeScene.openFiles.length === 0 &&
                      scopeScene.activeFile === null &&
                      scopeScene.treeView === 'files'
                        ? null
                        : {
                            version: 1,
                            view:
                              scopeScene.treeView === 'changes'
                                ? 'scm'
                                : scopeScene.treeView === 'agent'
                                  ? 'agent'
                                  : 'files',
                            activePath: scopeScene.activeFile,
                            openFiles: scopeScene.openFiles.map(file => file.path),
                          }
                    }
                    onSceneChange={scene =>
                      props.onPatch(
                        buildWorkspaceScopePatch(latest.current.props.scene, root, props.path, {
                          openFiles: scene.openFiles.map(filePath => ({ path: filePath })),
                          activeFile: scene.activePath,
                          treeView:
                            scene.view === 'scm'
                              ? 'changes'
                              : scene.view === 'agent'
                                ? 'agent'
                                : 'files',
                        }),
                      )
                    }
                    onDirtyChange={(_key, dirty) => handleScopeDirty(root, dirty)}
                    registerGuard={(_key, guard) => handleScopeGuard(root, guard)}
                    onToast={props.onToast}
                    onReferenceFile={(attachment: ChatAttachment | null) => {
                      if (attachment === null) {
                        props.onToast(APP_UI.referenceUnavailable)
                        return
                      }
                      chatRef.current?.attach(attachment)
                    }}
                  />
                )
              })}
            </div>
            {narrow ? null : (
              <Splitter
                orientation="horizontal"
                value={shellHeight}
                min={WORKSPACE_LIMITS.shellHeight.min}
                max={() => Math.round((rootRef.current?.clientHeight ?? 600) * 0.6)}
                onChange={height => setLayout({ shellHeight: height })}
                label="调整终端高度"
              />
            )}
            <ShellPanel
              deviceId={props.deviceId}
              projectPath={effectiveRoot}
              projectName={isTaskScope && activeWorktree !== undefined ? activeWorktree.branch : props.name}
              device={device}
              connection={props.connection}
              connectionOpen={props.connectionOpen}
              canWrite={props.canWrite}
              sessions={scopedSessions}
              labels={props.labels}
              layout={effectiveLayout}
              shellPrefs={shellPrefs}
              runtime={runtime}
              // 只有本项目当前活跃、且终端真的在屏幕上（桌面布局，或窄屏的终端页）时才实例化 xterm；
              // 被 CSS display:none 隐藏的终端若继续 fit，会把尺寸发给 tmux 共享窗口。
              workspaceVisible={props.active && (!narrow || mobile === 'term')}
              onPatch={handleShellPatch}
              onCreate={kind => props.onCreateShell(kind, effectiveRoot)}
              onReconnect={props.onReconnect}
              onCloseShell={() => undefined}
              onShellMenu={props.onShellMenu}
            />
          </div>
        </div>
      </section>
    )
  },
)
