import type { ChatAttachment, DeviceSummary, Project, SessionInfo, SessionKind } from '@starhive/protocol'
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import {
  APP_UI,
  PROJECT_UI,
} from '../../copy'
import { Icon } from '../../icons'
import {
  visibleShells,
  type ShellIdentity,
  type ShellVisibilityPrefs,
} from '../../state/projects'
import {
  WORKSPACE_LIMITS,
  type WorkspacePatch,
  type WorkspaceState,
} from '../../state/workspaceState'
import { ChatColumn, type ChatColumnHandle } from '../chat/ChatColumn'
import { EditorWorkspace, type EditorGuard, type EditorWorkspaceHandle } from '../editor/EditorWorkspace'
import { ShellPanel } from './ShellPanel'
import { Splitter } from './Splitter'
import type { TerminalRuntime } from './terminalTab'

function sameShell(session: SessionInfo, identity: ShellIdentity): boolean {
  return session.name === identity.name && session.createdAt === identity.createdAt
}

export interface ProjectWorkspaceHandle {
  toggleChat: () => void
  toggleTree: () => void
  toggleShell: () => void
  focusChat: () => void
  hideActiveShell: () => void
  requestCloseActive: () => void
}

export interface ProjectWorkspaceProps {
  projectKey: string
  project: Project | undefined
  deviceId: string
  path: string
  name: string
  device: DeviceSummary | undefined
  scene: WorkspaceState
  sessions: readonly SessionInfo[]
  projects: readonly Project[]
  labels: Map<string, string>
  runtime: Record<string, TerminalRuntime>
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  sidebarVisible: boolean
  active: boolean
  onPatch: (patch: WorkspacePatch) => void
  onDirtyChange: (key: string, dirty: boolean) => void
  registerGuard: (key: string, guard: EditorGuard | null) => void
  onToast: (message: string) => void
  onCreateShell: (kind: SessionKind) => void
  onReconnect: (key: string) => void
  onShellMenu: (event: ReactMouseEvent, session: SessionInfo) => void
  onShowSidebar: () => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onOpenUpdates: () => void
  onOpenEngineSettings: () => void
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
    const [mainWidth, setMainWidth] = useState(0)
    const [viewportWidth, setViewportWidth] = useState(() =>
      typeof window === 'undefined' ? 1440 : window.innerWidth,
    )
    const [mobile, setMobile] = useState<'chat' | 'files' | 'term'>('chat')

    useEffect(() => {
      const root = rootRef.current
      if (root === null || typeof ResizeObserver === 'undefined') return
      const observer = new ResizeObserver(entries => {
        const width = entries[0]?.contentRect.width
        if (width !== undefined) setMainWidth(width)
      })
      observer.observe(root)
      setMainWidth(root.clientWidth)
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

    const shellSessions = sessions.filter(session => session.kind === 'shell')
    const chatTerminalSessions = sessions.filter(session => session.kind !== 'shell')

    const shellPrefs: ShellVisibilityPrefs = {
      hiddenShells: workspace.hiddenShells,
      activeShell: workspace.activeShell,
    }

    const areaRef = useRef<EditorWorkspaceHandle>(null)
    const chatRef = useRef<ChatColumnHandle>(null)
    const latest = useRef({ props, layout, shellSessions, shellPrefs })
    latest.current = { props, layout, shellSessions, shellPrefs }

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
          const { active } = visibleShells(current.shellSessions, current.shellPrefs)
          if (active === undefined) return
          const hidden = [...current.shellPrefs.hiddenShells ?? [], {
            name: active.name,
            createdAt: active.createdAt,
          }]
          const remaining = current.shellSessions.filter(
            session => !hidden.some(identity => sameShell(session, identity)),
          )
          const nextActive =
            remaining.length === 0
              ? null
              : { name: remaining[0]?.name ?? '', createdAt: remaining[0]?.createdAt ?? '' }
          current.props.onPatch({ hiddenShells: hidden, activeShell: nextActive })
        },
        requestCloseActive: () => areaRef.current?.requestCloseActive(),
      }),
      [],
    )

    const setLayout = (partial: WorkspacePatch['layout']): void => {
      props.onPatch({ layout: partial })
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

    const chatWidth = layout.chatWidth
    const treeWidth = layout.treeWidth
    const shellHeight = layout.shellHeight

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
            projectName={props.name}
            device={device}
            projects={props.projects}
            width={chatWidth}
            collapsed={chatCollapsed}
            sidebarVisible={props.sidebarVisible}
            connection={props.connection}
            connectionOpen={props.connectionOpen}
            canWrite={props.canWrite}
            activeChatId={workspace.activeChatId}
            activeChatTerminal={workspace.activeChatTerminal}
            terminalSessions={chatTerminalSessions}
            labels={props.labels}
            runtime={runtime}
            chatVisible={props.active && !chatCollapsed && (!narrow || mobile === 'chat')}
            onPatch={props.onPatch}
            onShowSidebar={props.onShowSidebar}
            onNotice={props.onToast}
            onOpenDiff={path => areaRef.current?.openDiff(path, 'HEAD')}
            onOpenEngineSettings={props.onOpenEngineSettings}
            onOpenUpdates={props.onOpenUpdates}
            onDeviceUpdate={props.onDeviceUpdate}
            onCreateTerminal={kind => props.onCreateShell(kind)}
            onReconnectTerminal={props.onReconnect}
            onTerminalMenu={props.onShellMenu}
            requestAttachment={() => areaRef.current?.getAttachment() ?? null}
            listMentionFiles={() => areaRef.current?.listFiles() ?? []}
          />
          {chatCollapsed || narrow ? null : (
            <Splitter
              orientation="vertical"
              value={chatWidth}
              min={WORKSPACE_LIMITS.chatWidth.min}
              max={WORKSPACE_LIMITS.chatWidth.max}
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
            <div className="ws-upper">
              <EditorWorkspace
                ref={areaRef}
                tab={{
                  type: 'editor',
                  key: props.projectKey,
                  deviceId: props.deviceId,
                  rootPath: props.path,
                  label: props.name,
                }}
                active={props.active}
                connection={props.connection}
                connectionOpen={props.connectionOpen}
                device={device}
                canWrite={props.canWrite}
                treeCollapsed={treeCollapsed}
                treeWidth={treeWidth}
                onTreeWidth={width => setLayout({ treeWidth: width })}
                onShowTree={() => setLayout({ treeCollapsed: false })}
                initialScene={
                  workspace.openFiles.length === 0 &&
                  workspace.activeFile === null &&
                  workspace.treeView === 'files'
                    ? null
                    : {
                        version: 1,
                        view: workspace.treeView === 'changes' ? 'scm' : 'files',
                        activePath: workspace.activeFile,
                        openFiles: workspace.openFiles.map(file => file.path),
                      }
                }
                onSceneChange={scene =>
                  props.onPatch({
                    openFiles: scene.openFiles.map(path => ({ path })),
                    activeFile: scene.activePath,
                    treeView: scene.view === 'scm' ? 'changes' : 'files',
                  })
                }
                onDirtyChange={props.onDirtyChange}
                registerGuard={props.registerGuard}
                onToast={props.onToast}
                onReferenceFile={(attachment: ChatAttachment | null) => {
                  if (attachment === null) {
                    props.onToast(APP_UI.referenceUnavailable)
                    return
                  }
                  chatRef.current?.attach(attachment)
                }}
              />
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
              projectPath={props.path}
              projectName={props.name}
              device={device}
              connection={props.connection}
              connectionOpen={props.connectionOpen}
              canWrite={props.canWrite}
              sessions={shellSessions}
              labels={props.labels}
              layout={layout}
              shellPrefs={shellPrefs}
              runtime={runtime}
              // 只有本项目当前活跃、且终端真的在屏幕上（桌面布局，或窄屏的终端页）时才实例化 xterm；
              // 被 CSS display:none 隐藏的终端若继续 fit，会把尺寸发给 tmux 共享窗口。
              workspaceVisible={props.active && (!narrow || mobile === 'term')}
              onPatch={props.onPatch}
              onCreate={props.onCreateShell}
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
