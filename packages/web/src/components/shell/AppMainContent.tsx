import {
  isHiddenSystemWorkspacePath,
  type BotDefinition,
  type ChatEngine,
  type ChatSummary,
  type DeviceSummary,
  type SessionInfo,
  type SessionKind,
} from '@starhive/protocol'
import {
  Suspense,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react'

import type { ApiClient } from '../../api/client'
import { lazyWithRecovery } from '../../lazy'
import type { AgentSection } from '../../state/agent'
import { resolveWorkspacePermissions } from '../../state/workspacePermissions'
import { BotWorkspace } from '../bot/BotWorkspace'
import type { PendingBotForward } from '../chat/BotForwardContext'
import type { BotReturnTarget, DesktopBotFocusIntent } from '../bot/useBotShellController'
import type { EditorGuard } from '../editor/EditorWorkspace'
import { EmptyState } from '../EmptyState'
import { ErrorBoundary } from '../ErrorBoundary'
import { DeviceOverviewWorkspace } from '../hostAgent/DeviceOverviewWorkspace'
import type { HostDeviceOperations } from '../hostAgent/hostDeviceTypes'
import { ProjectWorkspace, type ProjectWorkspaceHandle } from '../project/ProjectWorkspace'
import type { ProjectMark } from '../ProjectStatusDot'
import { latestUpdateFor } from '../sidebar/SidebarDeviceMarker'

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
import type { TerminalRuntime } from '../project/terminalTab'
import type { UiConnection } from '../../conn/UiConnection'
import { basename, sessionDisplayName, type ConnectionPhase } from '../../copy'
import type { ArchivedChatEntry } from '../../hooks/useProjectChatActions'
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
  isWorkspaceRoot?: boolean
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
  onTasksArchived?: (entries: readonly ArchivedChatEntry[]) => void
  onOpenProjectChat?: (key: string, chatId: string) => void
  onOpenProjectFile?: (projectKey: string, filePath: string, line?: number) => void
  onActivateProject?: (key: string) => void
  onChatListChanged?: (deviceId: string) => void
  now?: number
  availableVersionFor?: (device: DeviceSummary) => string | undefined
  projectMarks?: Record<string, ProjectMark[]>
  hints?: readonly string[]
  onOpenFolder?: (deviceId: string) => void
  onDismissSuggestion?: (deviceId: string, path: string) => void
  onStartTaskDraft?: (key: string) => void
  onProjectMenu?: (event: ReactMouseEvent, key: string) => void
  onDeviceInfo?: (deviceId: string) => void
  onNewSession?: (deviceId: string) => void
  onRunCommand?: (deviceId: string) => void
  onActivateLoose?: (deviceId: string, session: SessionInfo) => void
  onUnsupported?: (message: string) => void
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
  bots?: readonly BotDefinition[]
  returnToBot?: BotReturnTarget | null
  botFocusIntent?: DesktopBotFocusIntent | null
  onActivateBot?: (botId: string) => void
  onCreateBot?: () => void
  onEditBot?: (bot: BotDefinition) => void
  onOpenBotProjectChat?: (projectKey: string, chatId: string, fromBot: BotReturnTarget) => void
  onOpenBotProject?: (projectPath: string, deviceId: string, fromBot: BotReturnTarget) => void
  pendingBotForward?: PendingBotForward | null
  onConsumeBotForward?: (seq: number) => void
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
    const resolvedProjectChats =
      props.projectChatsByKey?.[key] ??
      (isHiddenSystemWorkspacePath(path)
        ? (props.chatsByDevice?.[ref.deviceId] ?? []).filter(
            chat =>
              chat.archived !== true &&
              (chat.projectPath === path || chat.cwd === path || chat.chatId === scene.activeChatId),
          )
        : undefined)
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
        {...(resolvedProjectChats === undefined
          ? {}
          : { projectChats: resolvedProjectChats })}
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

  const activeDeviceOps: HostDeviceOperations | undefined = (() => {
    if (activeDeviceTarget === undefined) return undefined
    const devId = activeDeviceTarget.deviceId
    const group = selectDeviceGroups(ws, devId)
    const update = latestUpdateFor(state.updates, devId)
    const ackedUpdate = update !== undefined && state.ackedUpdates.includes(update.updateId)
    const rawAvailable = props.availableVersionFor?.(activeDeviceTarget)
    const availableVersion =
      update !== undefined &&
      (update.status === 'succeeded'
        ? update.to === rawAvailable
        : update.status === 'pending' || update.status === 'running')
        ? undefined
        : rawAvailable
    return {
      connectionPhase: props.connectionPhase,
      canWrite: props.canWrite,
      now: props.now ?? Date.now(),
      ...(availableVersion !== undefined ? { availableVersion } : {}),
      ...(update !== undefined ? { update } : {}),
      ackedUpdate,
      gatewayUpdating: state.gatewayUpdating,
      ...(props.projectMarks !== undefined ? { projectMarks: props.projectMarks } : {}),
      suggestions: group.suggestions,
      ...(props.hints !== undefined ? { dismissedHints: props.hints } : {}),
      looseSessions: group.loose,
      ...(props.onOpenFolder !== undefined ? { onOpenFolder: () => props.onOpenFolder?.(devId) } : {}),
      onAddProject: path => props.onAddProject(devId, path),
      ...(props.onDismissSuggestion !== undefined
        ? { onDismissSuggestion: path => props.onDismissSuggestion?.(devId, path) }
        : {}),
      ...(props.onStartTaskDraft !== undefined ? { onStartTaskDraft: props.onStartTaskDraft } : {}),
      ...(props.onProjectMenu !== undefined ? { onProjectMenu: props.onProjectMenu } : {}),
      ...(props.onDeviceInfo !== undefined ? { onDeviceInfo: () => props.onDeviceInfo?.(devId) } : {}),
      onDeviceUpdate: version => props.onDeviceUpdate(devId, version),
      ...(props.onNewSession !== undefined ? { onNewSession: () => props.onNewSession?.(devId) } : {}),
      ...(props.onRunCommand !== undefined ? { onRunCommand: () => props.onRunCommand?.(devId) } : {}),
      ...(props.onActivateLoose !== undefined
        ? { onActivateLoose: session => props.onActivateLoose?.(devId, session) }
        : {}),
      ...(props.onUnsupported !== undefined ? { onUnsupported: props.onUnsupported } : {}),
    }
  })()

  const activeBotTarget = (() => {
    if (ws.active?.type !== 'bot') return undefined
    const targetId = ws.active.botId
    return props.bots?.find(b => b.id === targetId)
  })()

  return (
    <main className="main">
      {ws.active?.type === 'project' && props.returnToBot != null ? (
        <div
          data-testid="bot-return-breadcrumb"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '6px 12px',
            borderBottom: '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
            fontSize: 12,
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            className="btn"
            data-testid="bot-return-breadcrumb-btn"
            onClick={() => props.onActivateBot?.(props.returnToBot!.botId)}
          >
            ← 返回 {props.returnToBot.botName}
          </button>
          <span style={{ opacity: 0.7 }}>正在深度项目工作区排查底层任务细节</span>
        </div>
      ) : null}
      <div className="work">
        {ws.active?.type === 'bot' && activeBotTarget !== undefined ? (
          <ErrorBoundary variant="panel" resetKey={`bot:${activeBotTarget.id}`}>
            <BotWorkspace
              key={activeBotTarget.id}
              bot={activeBotTarget}
              allBots={props.bots ?? []}
              devices={ws.devices}
              projects={ws.projects}
              {...(props.enabledEnginesByDevice !== undefined
                ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
                : {})}
              {...(props.chatsByDevice !== undefined ? { chatsByDevice: props.chatsByDevice } : {})}
              api={props.api}
              connection={props.connection}
              connectionOpen={state.connection === 'open'}
              canWrite={props.canWrite}
              {...(props.isWorkspaceRoot !== undefined ? { isWorkspaceRoot: props.isWorkspaceRoot } : {})}
              {...(props.botFocusIntent?.botId === activeBotTarget.id
                ? {
                    ...(props.botFocusIntent.focusReportSeq !== undefined
                      ? { focusReportSeq: props.botFocusIntent.focusReportSeq }
                      : {}),
                    ...(props.botFocusIntent.focusConfirmationId !== undefined
                      ? { focusConfirmationId: props.botFocusIntent.focusConfirmationId }
                      : {}),
                    ...(props.botFocusIntent.focusChatId !== undefined
                      ? { focusChatId: props.botFocusIntent.focusChatId }
                      : {}),
                    focusNonce: props.botFocusIntent.focusNonce,
                  }
                : {})}
              sidebarVisible={state.sidebar}
              onShowSidebar={props.onShowSidebar}
              onOpenUpdates={props.onOpenUpdates}
              onOpenSettings={() => props.onOpenEngineSettings()}
              onOpenFolder={props.onOpenFolder}
              {...(props.onActivateProject !== undefined
                ? { onActivateProject: props.onActivateProject }
                : {})}
              onAddDevice={props.onAddDevice}
              {...(props.onCreateBot !== undefined ? { onCreateBot: props.onCreateBot } : {})}
              {...(props.onEditBot !== undefined ? { onEditBot: props.onEditBot } : {})}
              {...(props.onArchiveChat !== undefined
                ? { onArchiveProjectChat: props.onArchiveChat }
                : {})}
              {...(props.onTasksArchived !== undefined
                ? { onTasksArchived: props.onTasksArchived }
                : {})}
              {...(props.onOpenBotProjectChat !== undefined
                ? { onOpenProjectChat: props.onOpenBotProjectChat }
                : {})}
              {...(props.onOpenBotProject !== undefined
                ? { onOpenProject: props.onOpenBotProject }
                : {})}
              {...(props.pendingBotForward !== undefined
                ? { pendingForwardPrefill: props.pendingBotForward }
                : {})}
              {...(props.onConsumeBotForward !== undefined
                ? { onConsumeForwardPrefill: props.onConsumeBotForward }
                : {})}
              onToast={message => props.onToast(message)}
            />
          </ErrorBoundary>
        ) : null}
        {ws.active?.type === 'device' && activeDeviceTarget !== undefined ? (
          <ErrorBoundary variant="panel" resetKey={`device-overview:${activeDeviceTarget.deviceId}`}>
            <DeviceOverviewWorkspace
              key={activeDeviceTarget.deviceId}
              device={activeDeviceTarget}
              projects={ws.projects}
              {...(props.chatsByDevice?.[activeDeviceTarget.deviceId] !== undefined
                ? { deviceChats: props.chatsByDevice[activeDeviceTarget.deviceId]! }
                : {})}
              initialFocusProjectPath={ws.active.focusProjectPath ?? null}
              sidebarVisible={state.sidebar}
              onShowSidebar={props.onShowSidebar}
              {...(props.onOpenProjectChat !== undefined
                ? { onOpenProjectChat: props.onOpenProjectChat }
                : {})}
              {...(props.onArchiveChat !== undefined
                ? { onArchiveProjectChat: props.onArchiveChat }
                : {})}
              {...(activeDeviceOps !== undefined ? { deviceOps: activeDeviceOps } : {})}
              onOpenProject={(projectPath, nodeId) => {
                if (isHiddenSystemWorkspacePath(projectPath)) {
                  props.onToast('设备级隐藏系统工作区不支持作为常规项目打开，请在任务详情中查看')
                  return
                }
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
                canWrite={
                  resolveWorkspacePermissions({
                    connectionCanWrite: props.canWrite,
                    gatewayWorkspace: state.gatewayInfo?.workspace,
                  }).canWriteWorkspace
                }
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
                canWrite={
                  resolveWorkspacePermissions({
                    connectionCanWrite: props.canWrite,
                    gatewayWorkspace: state.gatewayInfo?.workspace,
                  }).canWriteWorkspace
                }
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
        (ws.active?.type === 'bot' && activeBotTarget !== undefined) ||
        (ws.active?.type === 'device' && activeDeviceTarget !== undefined) ||
        props.showAgentConfig ||
        props.showNetworkPolicy === true ||
        (ws.active?.type === 'loose' && props.looseSession !== undefined) ? null : (
          <EmptyState
            devices={ws.devices}
            projects={ws.projects}
            {...(props.enabledEnginesByDevice !== undefined
              ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
              : {})}
            api={props.api}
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
            onOpenFolder={props.onOpenFolder}
            onActivateProject={props.onActivateProject}
            {...(props.onStartTaskDraft !== undefined ? { onCreateTask: props.onStartTaskDraft } : {})}
            onOpenAgentConfig={props.onOpenEngineSettings}
            onToast={props.onToast}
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
