import type { ChatEngine, ChatSummary, DeviceSummary, SessionInfo, SessionKind } from '@starhive/protocol'
import {
  Suspense,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react'

import type { ApiClient } from '../../api/client'
import { lazyWithRecovery } from '../../lazy'
import type { AgentSection } from '../../state/agent'
import type { EditorGuard } from '../editor/EditorWorkspace'
import { EmptyState } from '../EmptyState'
import { ErrorBoundary } from '../ErrorBoundary'
import { HostAgentView } from '../hostAgent/HostAgentView'
import { ProjectWorkspace, type ProjectWorkspaceHandle } from '../project/ProjectWorkspace'

const AgentConfigView = lazyWithRecovery(() =>
  import('../agent/AgentConfigView').then(module => ({ default: module.AgentConfigView })),
)
const NetworkPolicyView = lazyWithRecovery(() =>
  import('../network/NetworkPolicyView').then(module => ({ default: module.NetworkPolicyView })),
)
const ExecPanel = lazyWithRecovery(() =>
  import('../ExecPanel').then(module => ({ default: module.ExecPanel })),
)
const LooseSessionView = lazyWithRecovery(() =>
  import('../project/LooseSessionView').then(module => ({ default: module.LooseSessionView })),
)
const DEVICE_HOST_SCOPE = { kind: 'device' as const }
import type { TerminalRuntime } from '../project/terminalTab'
import type { UiConnection } from '../../conn/UiConnection'
import { basename, sessionDisplayName, type ConnectionPhase } from '../../copy'
import type { AppState, ExecRun, ToastTone } from '../../state/appState'
import { parseProjectKey } from '../../state/projects'
import { terminalKey } from '../../state/terminalKey'
import {
  createWorkspaceState,
  keyForProject,
  selectDeviceGroups,
  type WorkspacePatch,
  type WorkspaceV2State,
} from '../../state/workspaceState'

export interface AppMainContentProps {
  api: ApiClient
  ws: WorkspaceV2State
  state: AppState
  connection: UiConnection | null
  connectionPhase: ConnectionPhase
  canWrite: boolean
  showAgentConfig: boolean
  showNetworkPolicy?: boolean
  networkPolicyDeviceId?: string
  looseSession: SessionInfo | undefined
  looseDevice: DeviceSummary | undefined
  sessionLabels: Map<string, string>
  sessionsMap: Record<string, SessionInfo[]>
  projectChatsByKey?: Record<string, ChatSummary[]>
  chatsByDevice?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  terminalRuntime: Record<string, TerminalRuntime>
  mountedKeys: readonly string[]
  agentConfigDirtyRef: MutableRefObject<boolean>
  networkPolicyDirtyRef?: MutableRefObject<boolean>
  cwdForDevice: (deviceId: string) => string
  onRegisterWorkspaceHandle: (key: string, handle: ProjectWorkspaceHandle | null) => void
  onPatchProject: (key: string, patch: WorkspacePatch) => void
  onDirtyChange: (key: string, dirty: boolean) => void
  onRegisterEditorGuard: (key: string, guard: EditorGuard | null) => void
  onToast: (message: string, actionLabel?: string, action?: () => void, tone?: ToastTone) => void
  onCreateProjectShell: (deviceId: string, path: string, kind: SessionKind, key: string) => void
  onReconnectTerminal: (key: string) => void
  onShellMenu: (event: ReactMouseEvent, session: SessionInfo) => void
  onShowSidebar: () => void
  onAddProject: (deviceId: string, path: string) => void
  onOpenSessionAnywhere: (deviceId: string, session: SessionInfo) => void
  onCreateFromEmpty: (deviceId: string, kind: SessionKind) => void
  onAddDevice: () => void
  onMoreSessionOptions: (deviceId: string) => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onOpenUpdates: () => void
  onOpenEngineSettings: (section?: AgentSection) => void
  onOpenProjectSettings?: (key: string) => void
  onOpenLoginTerminal?: (deviceId: string, engine: ChatEngine, cmd: string) => Promise<void>
  draftRequests?: Record<string, { seq: number } | undefined>
  onDraftDismiss?: (key: string) => void
  onArchiveChat?: (key: string, chat: ChatSummary) => void
  onOpenProjectChat?: (key: string, chatId: string) => void
  onActivateProject?: (key: string) => void
  onChatListChanged?: (deviceId: string) => void
  onReportChatTasks?: (
    deviceId: string,
    chatId: string,
    runningSubagents: number,
    runningBgTasks: number,
  ) => void
  onCloseExecPanel: () => void
  onSelectExec: (id: string | null) => void
  onExecDeviceChange: (deviceId: string | null) => void
  onRunExec: (cmd: string) => void
  onKillExec: (run: ExecRun) => void
}

export function AppMainContent(props: AppMainContentProps): ReactNode {
  const { ws, state } = props

  const renderProjectWorkspace = (key: string, active: boolean): ReactNode => {
    const ref = parseProjectKey(key)
    if (ref === undefined) return null
    const project = ws.projects.find(item => keyForProject(item) === key)
    const path = project?.path ?? ref.path
    const name = basename(path)
    const device = ws.devices.find(item => item.deviceId === ref.deviceId)
    const scene = ws.workspaces[key] ?? createWorkspaceState()
    const group = selectDeviceGroups(ws, ref.deviceId).groups.find(item => item.key === key)
    const sessions = group?.sessions ?? []
    const writable =
      props.canWrite && device?.status === 'online' && scene.localReason !== 'device-deleted'
    return (
      <ProjectWorkspace
        key={key}
        ref={handle => props.onRegisterWorkspaceHandle(key, handle)}
        projectKey={key}
        project={project}
        deviceId={ref.deviceId}
        path={path}
        name={name}
        device={device}
        {...(props.enabledEnginesByDevice?.[ref.deviceId] === undefined
          ? {}
          : { enabledEngines: props.enabledEnginesByDevice[ref.deviceId] })}
        scene={scene}
        sessions={sessions}
        deviceSessions={props.sessionsMap[ref.deviceId] ?? []}
        {...(props.projectChatsByKey?.[key] === undefined
          ? {}
          : { projectChats: props.projectChatsByKey[key] })}
        allDevices={ws.devices}
        {...(props.projectChatsByKey === undefined
          ? {}
          : { allProjectChats: props.projectChatsByKey })}
        {...(props.chatsByDevice === undefined ? {} : { allDeviceChats: props.chatsByDevice })}
        {...(props.loadedChatDevices === undefined
          ? {}
          : { loadedChatDevices: props.loadedChatDevices })}
        {...(props.onOpenProjectChat === undefined
          ? {}
          : { onOpenProjectChat: props.onOpenProjectChat })}
        {...(props.draftRequests?.[key] === undefined
          ? {}
          : { draftRequest: props.draftRequests[key] })}
        {...(props.onDraftDismiss === undefined
          ? {}
          : { onDraftDismiss: () => props.onDraftDismiss?.(key) })}
        {...(props.onArchiveChat === undefined
          ? {}
          : {
              onArchiveChat: (chat: ChatSummary) => props.onArchiveChat?.(key, chat),
              onArchiveProjectChat: props.onArchiveChat,
            })}
        {...(props.onChatListChanged === undefined
          ? {}
          : { onChatListChanged: props.onChatListChanged })}
        projects={ws.projects}
        labels={props.sessionLabels}
        runtime={props.terminalRuntime}
        connection={props.connection}
        connectionOpen={state.connection === 'open'}
        canWrite={writable}
        sidebarVisible={state.sidebar}
        active={active}
        onPatch={patch => props.onPatchProject(key, patch)}
        onDirtyChange={props.onDirtyChange}
        registerGuard={props.onRegisterEditorGuard}
        onToast={props.onToast}
        onCreateShell={(kind, cwd) => props.onCreateProjectShell(ref.deviceId, cwd ?? path, kind, key)}
        onReconnect={props.onReconnectTerminal}
        onShellMenu={props.onShellMenu}
        onShowSidebar={props.onShowSidebar}
        onDeviceUpdate={props.onDeviceUpdate}
        onOpenUpdates={props.onOpenUpdates}
        onOpenEngineSettings={() => props.onOpenEngineSettings('engines')}
        {...(props.onOpenProjectSettings !== undefined
          ? { onOpenProjectSettings: () => props.onOpenProjectSettings?.(key) }
          : {})}
        {...(props.onReportChatTasks === undefined
          ? {}
          : { onReportChatTasks: props.onReportChatTasks })}
      />
    )
  }

  const activeDeviceTarget = (() => {
    if (ws.active?.type !== 'device') return undefined
    const targetId = ws.active.deviceId
    return ws.devices.find(item => item.deviceId === targetId)
  })()

  return (
    <main className="main">
      <div className="work">
        {ws.active?.type === 'device' && activeDeviceTarget !== undefined ? (
          <ErrorBoundary variant="panel" resetKey={`device-host:${activeDeviceTarget.deviceId}`}>
            <Suspense fallback={null}>
              <HostAgentView
                variant="page"
                deviceId={activeDeviceTarget.deviceId}
                device={activeDeviceTarget}
                scope={DEVICE_HOST_SCOPE}
                title={activeDeviceTarget.hostname}
                connection={props.connection}
                connectionOpen={state.connection === 'open'}
                sidebarVisible={state.sidebar}
                onShowSidebar={props.onShowSidebar}
                onOpenUpdates={props.onOpenUpdates}
                {...(props.onOpenProjectChat !== undefined
                  ? {
                      onOpenTask: (chatId, projectPath) => {
                        const norm = projectPath.replace(/[\\/]+$/, '')
                        if (norm !== '') {
                          const target = ws.projects.find(
                            p =>
                              p.deviceId === activeDeviceTarget.deviceId &&
                              p.path.replace(/[\\/]+$/, '') === norm,
                          )
                          if (target !== undefined) {
                            props.onOpenProjectChat?.(keyForProject(target), chatId)
                            return
                          }
                        }
                        if (props.projectChatsByKey !== undefined) {
                          for (const [projectKey, list] of Object.entries(props.projectChatsByKey)) {
                            if (list.some(entry => entry.chatId === chatId)) {
                              props.onOpenProjectChat?.(projectKey, chatId)
                              return
                            }
                          }
                        }
                        if (norm !== '') {
                          props.onOpenProjectChat?.(
                            keyForProject({ deviceId: activeDeviceTarget.deviceId, path: projectPath }),
                            chatId,
                          )
                        } else {
                          props.onToast(`未找到对应的托管项目：${chatId}`)
                        }
                      },
                    }
                  : {})}
                onOpenProject={(projectPath, nodeId) => {
                  const targetDeviceId = nodeId ?? activeDeviceTarget.deviceId
                  const targetKey = keyForProject({ deviceId: targetDeviceId, path: projectPath })
                  if (
                    props.onActivateProject !== undefined &&
                    ws.projects.some(item => keyForProject(item) === targetKey)
                  ) {
                    props.onActivateProject(targetKey)
                  } else {
                    props.onAddProject(targetDeviceId, projectPath)
                  }
                }}
                onToast={message => props.onToast(message)}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}
        {ws.active?.type === 'loose' && props.looseSession !== undefined ? (
          <ErrorBoundary variant="panel" resetKey={`loose:${ws.active.deviceId}:${ws.active.session}`}>
            <Suspense fallback={null}>
              <LooseSessionView
                deviceId={ws.active.deviceId}
                session={props.looseSession}
                device={props.looseDevice}
                label={
                  props.sessionLabels.get(terminalKey(ws.active.deviceId, props.looseSession.name)) ??
                  sessionDisplayName(props.looseSession)
                }
                connection={props.connection}
                connectionOpen={state.connection === 'open'}
                runtime={props.terminalRuntime[terminalKey(ws.active.deviceId, props.looseSession.name)]}
                sidebarVisible={state.sidebar}
                onShowSidebar={props.onShowSidebar}
                onOpenAsProject={props.onAddProject}
                onReconnect={props.onReconnectTerminal}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}
        {props.showAgentConfig ? (
          <ErrorBoundary variant="panel" resetKey="agent-config">
            <Suspense fallback={null}>
              <AgentConfigView
                api={props.api}
                devices={ws.devices}
                connection={props.connection}
                connectionPhase={props.connectionPhase}
                canWrite={props.canWrite && (state.gatewayInfo?.workspace?.canWrite ?? true)}
                sidebarVisible={state.sidebar}
                onShowSidebar={props.onShowSidebar}
                onToast={props.onToast}
                onDirtyChange={dirty => {
                  props.agentConfigDirtyRef.current = dirty
                }}
                {...(props.onOpenLoginTerminal === undefined
                  ? {}
                  : { onOpenLoginTerminal: props.onOpenLoginTerminal })}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}
        {props.showNetworkPolicy === true ? (
          <ErrorBoundary variant="panel" resetKey="network-policy">
            <Suspense fallback={null}>
              <NetworkPolicyView
                api={props.api}
                canWrite={props.canWrite && (state.gatewayInfo?.workspace?.canWrite ?? true)}
                {...(state.gatewayInfo?.workspace?.role !== undefined
                  ? { workspaceRole: state.gatewayInfo.workspace.role }
                  : {})}
                {...(props.networkPolicyDeviceId !== undefined
                  ? { initialDeviceId: props.networkPolicyDeviceId }
                  : {})}
                sidebarVisible={state.sidebar}
                onShowSidebar={props.onShowSidebar}
                onToast={message => props.onToast(message)}
                onDirtyChange={dirty => {
                  if (props.networkPolicyDirtyRef !== undefined) {
                    props.networkPolicyDirtyRef.current = dirty
                  }
                }}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}
        {ws.active?.type === 'project' ||
        (ws.active?.type === 'device' && activeDeviceTarget !== undefined) ||
        props.showAgentConfig ||
        props.showNetworkPolicy === true ||
        (ws.active?.type === 'loose' && props.looseSession !== undefined) ? null : (
          <EmptyState
            devices={ws.devices}
            sessions={props.sessionsMap}
            connection={props.connectionPhase}
            canWrite={props.canWrite}
            sidebarVisible={state.sidebar}
            creatingKind={null}
            creatingDeviceId={null}
            cwdForDevice={props.cwdForDevice}
            onSelectDevice={() => undefined}
            onOpenSession={props.onOpenSessionAnywhere}
            onCreate={props.onCreateFromEmpty}
            onAddDevice={props.onAddDevice}
            onShowSidebar={props.onShowSidebar}
            onMoreOptions={props.onMoreSessionOptions}
          />
        )}
        {props.mountedKeys.length > 0 ? (
          <div
            className="workspace-stack"
            style={ws.active?.type === 'project' ? undefined : { display: 'none' }}
          >
            {props.mountedKeys.map(key =>
              renderProjectWorkspace(
                key,
                ws.active?.type === 'project' && ws.active.key === key,
              ),
            )}
          </div>
        ) : null}
      </div>
      {state.panel ? (
        <ErrorBoundary variant="panel" resetKey="exec-panel">
          <Suspense fallback={null}>
            <ExecPanel
              execs={state.execs}
              selectedId={state.execSelected}
              execDevice={state.execDevice}
              devices={ws.devices}
              connection={props.connectionPhase}
              canWrite={props.canWrite}
              onClose={props.onCloseExecPanel}
              onSelect={props.onSelectExec}
              onDeviceChange={props.onExecDeviceChange}
              onRun={props.onRunExec}
              onKill={props.onKillExec}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}
    </main>
  )
}
