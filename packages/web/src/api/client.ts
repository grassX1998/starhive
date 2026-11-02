/**
 * Client-side wrapper over the control `starhive` RPC endpoint.
 *
 * The transport is DSH's public Connection RPC caller
 * (`ctx.connection.rpc.call(channel, endpoint, payload)`); the Host owns the
 * exact `/api/starhive` Fetch route (see `packages/web/README.md`). This module
 * owns no transport details beyond unwrapping `{ ok, value | error }`.
 *
 * v3 keeps only the surfaces the remaining views use: the ToDo decision flow,
 * device/agent/scenario reads, task facts, audit rows, and the P1 tty relay.
 * The native-direct conversation column does **not** use this client.
 */
import type { ConnectionRpc } from '../client-context'
import type {
  AgentDefinitionView,
  AgentKindView,
  AgentListView,
  AgentOperationView,
  AuditRecordView,
  ClockResetKindView,
  DeploymentOperationView,
  DeviceV2View,
  DeviceView,
  EnrollmentTicketCreatedView,
  EnrollmentTicketView,
  FsListView,
  GatewayStatusView,
  GatewayView,
  ProjectUpsertResultView,
  ProjectView,
  ScenarioView,
  SessionsManagedResultView,
  TaskView,
  TodoProposalView,
  TodoStatus,
  TodoSubjectKind,
  ToolchainManifestsView,
  ToolStatusView,
  TtyAttachModeView,
  TtyAttachResultView,
  TtyControlResultView,
  TtyDetachResultView,
  TtyInputKeyView,
  TtyInputOpView,
  TtyInputResultView,
  TtySessionsView,
  TtyStreamResultView,
  TtyTerminateResultView,
  WorkspaceListView,
  WorkspaceRootsView,
  WorkspaceSelectView,
} from './types'

/** Connection channel and endpoint owned by `@starhive/control/api`. */
export const STARHIVE_API_CHANNEL = '/api'
export const STARHIVE_API_ENDPOINT = 'starhive'

/** Exact same-origin route for the one-shot enrollment command reveal. */
export const ENROLLMENT_REVEAL_PATH = '/api/starhive/enrollment-reveal'

/** Stable client error carrying the server's machine-readable code. */
export class StarhiveApiError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'StarhiveApiError'
    this.code = code
    this.details = details
  }
}

export interface ProposeTodoResultView {
  readonly todo: TodoProposalView
  readonly created: boolean
}

export interface TodoListFilterView {
  readonly subjectKind?: TodoSubjectKind
  readonly status?: TodoStatus
  /** Same-dimension OR over Scenario ids. */
  readonly scenarioIds?: readonly string[]
  /** Flow association state; v3 roadmap filters use linked/unlinked. */
  readonly flowState?: 'linked' | 'unlinked'
}

export type TodoDecisionActionView = 'accept' | 'reject' | 'defer' | 'dismiss'

export interface TodoDispatchResultView {
  readonly todo: TodoProposalView
  readonly task: TaskView
  readonly taskCreated: boolean
}

/** Typed command surface used by the remaining views. */
export interface StarhiveApi {
  devicesList(): Promise<readonly DeviceView[]>
  /** v2 device governance list; pending rows require the approve scope. */
  devicesV2List(includePending?: boolean): Promise<readonly DeviceV2View[]>
  devicesV2Get(deviceId: string): Promise<DeviceV2View>
  devicesMetrics(
    deviceId: string,
    limit?: number,
  ): Promise<{ latest: unknown; samples: readonly unknown[] }>
  devicesToolsStatus(deviceId: string, refresh?: boolean): Promise<{
    tools: readonly ToolStatusView[]
    refreshed?: boolean
  }>
  manifests(): Promise<ToolchainManifestsView>
  /**
   * One-time enrollment ticket metadata. The rendered command (which embeds
   * the secret) is only available through {@link revealEnrollmentCommand}.
   */
  enrollmentTicketCreate(input: {
    requestKey: string
    name?: string
  }): Promise<EnrollmentTicketCreatedView>
  enrollmentTicketsList(): Promise<{ readonly tickets: readonly EnrollmentTicketView[] }>
  enrollmentTicketGet(ticketId: string): Promise<EnrollmentTicketView>
  enrollmentTicketRevoke(input: {
    requestKey: string
    ticketId: string
  }): Promise<{ readonly ticket: EnrollmentTicketView; readonly revoked: boolean }>
  /**
   * Raw same-origin `POST` (not an RPC envelope); the response body is the
   * plain-text command. Failures stay JSON `{ok:false,error}` and surface as
   * {@link StarhiveApiError}. Callers hold the returned text in memory only.
   */
  revealEnrollmentCommand(input: { requestKey: string; ticketId: string }): Promise<string>
  gatewaysList(): Promise<{
    readonly gateways: readonly GatewayView[]
    /** Server-authoritative answer: this request's real Origin is trusted. */
    readonly enrollmentOriginTrusted: boolean
  }>
  gatewaysGet(gatewayId: string): Promise<{ readonly gateway: GatewayView }>
  gatewayStatus(gatewayId: string): Promise<GatewayStatusView>
  devicesApprove(input: {
    requestKey: string
    deviceId: string
    expectedRevision: number
    expectedFingerprint: string
  }): Promise<DeviceV2View>
  devicesReject(input: {
    requestKey: string
    deviceId: string
    expectedRevision: number
    reason: string
  }): Promise<DeviceV2View>
  devicesRevoke(input: {
    requestKey: string
    deviceId: string
    expectedRevision: number
    reason: string
  }): Promise<DeviceV2View>
  deploymentsGet(operationId: string): Promise<DeploymentOperationView>
  deploymentsRetry(operationId: string, requestKey: string): Promise<DeploymentOperationView>
  deploymentsUpgrade(input: {
    requestKey: string
    deviceId: string
    toolchainManifestId: string
  }): Promise<DeploymentOperationView>
  deploymentsRollback(input: {
    requestKey: string
    deviceId: string
    releaseDigest: string
  }): Promise<DeploymentOperationView>
  deploymentsUninstall(input: {
    requestKey: string
    deviceId: string
    purge: boolean
  }): Promise<DeploymentOperationView>
  workspacesRoots(deviceId: string): Promise<WorkspaceRootsView>
  workspacesList(deviceId: string): Promise<WorkspaceListView>
  workspacesSelect(deviceId: string, path: string): Promise<WorkspaceSelectView>
  fsList(input: {
    deviceId: string
    path: string
    showHidden?: boolean
    limit?: number
    cursor?: string
  }): Promise<FsListView>
  agentSessionsList(deviceId: string, workspaceId: string): Promise<AgentListView>
  agentsV2Create(input: {
    requestKey: string
    deviceId: string
    workspaceId: string
    agentKind: AgentKindView
  }): Promise<{ operationId: string; instanceId: string; status: string }>
  agentsV2Get(operationId: string): Promise<AgentOperationView>
  agentsV2Rename(input: {
    requestKey: string
    instanceId: string
    displayName: string
  }): Promise<{ instanceId: string; displayName: string; renamed: boolean }>
  agentsV2Terminate(input: {
    requestKey: string
    instanceId: string
    expectedGeneration: number
    reason?: string
  }): Promise<{ operationId: string; instanceId: string; status: string }>
  agentsList(filter?: { deviceId?: string }): Promise<readonly AgentDefinitionView[]>
  tasksGet(taskId: string): Promise<TaskView | null>
  todoList(filter?: TodoListFilterView): Promise<readonly TodoProposalView[]>
  todoGet(todoId: string): Promise<TodoProposalView | null>
  todoPropose(input: {
    subject: string
    subjectKind?: TodoSubjectKind
    subjectId?: string
    scenarioId?: string
    flowRef?: string
    title: string
    body: string
    dedupKey: string
  }): Promise<ProposeTodoResultView>
  todoDecide(
    todoId: string,
    action: TodoDecisionActionView,
    promptSupplement?: string,
  ): Promise<TodoProposalView>
  todoDispatch(input: {
    todoId: string
    agentDefId: string
    deviceId: string
    version?: string
    prompt?: string
  }): Promise<TodoDispatchResultView>
  scenariosList(): Promise<readonly ScenarioView[]>
  /**
   * Session-management Projects. The `sm-` namespace avoids colliding with the
   * Scenario-bound `projects/*` review targets (control `handlers.ts`).
   */
  projectsList(): Promise<readonly ProjectView[]>
  projectsUpsert(input: { projectId?: string; name: string }): Promise<ProjectUpsertResultView>
  projectsDelete(projectId: string): Promise<{ deleted: boolean }>
  /** Managed-session projection: pins, archive set, project binding and clocks. */
  sessionsManagedList(): Promise<SessionsManagedResultView>
  /** One Session belongs to at most one Project; `null` unbinds it. */
  sessionProjectSet(input: {
    nativeSessionId: string
    projectId: string | null
  }): Promise<unknown>
  /** Reset the 7-day auto-archive clock after unstar / restore (docs/21 §1.3). */
  clockResetRecord(input: {
    nativeSessionId: string
    kind: ClockResetKindView
  }): Promise<unknown>
  auditList(filter?: {
    subject?: string
    action?: string
    limit?: number
  }): Promise<readonly AuditRecordView[]>
  ttySessions(filter?: { deviceId?: string }): Promise<TtySessionsView>
  ttyAttach(input: {
    deviceId: string
    streamId: string
    mode?: TtyAttachModeView
    sessionGeneration?: number
  }): Promise<TtyAttachResultView>
  /** v2 discovery attach: opaque agentSessionId; the node mints the stream id. */
  ttyAttachV2(input: {
    deviceId: string
    workspaceId: string
    agentSessionId: string
    expectedGeneration: number
    mode?: TtyAttachModeView
  }): Promise<TtyAttachResultView>
  /**
   * Input ownership. `acquire` advances inputGeneration; `release` detaches the
   * attachment by design (v2 has no "stay connected but stop typing" action).
   */
  ttyControl(input: {
    attachId: string
    action: 'acquire' | 'release'
    inputGeneration?: number
    generation?: number
  }): Promise<TtyControlResultView>
  ttyDetach(attachId: string, force?: boolean): Promise<TtyDetachResultView>
  ttyInput(attachId: string, op: TtyInputOpView): Promise<TtyInputResultView>
  ttyTerminate(input: {
    deviceId: string
    streamId: string
    generation?: number
    reason?: string
  }): Promise<TtyTerminateResultView>
  ttyStream(attachId: string, cursor?: string): Promise<TtyStreamResultView>
}

/** Input op with an explicit key union at the call site. */
export type TtyInputKey = TtyInputKeyView

function unwrap<T>(result: Awaited<ReturnType<ConnectionRpc['call']>>): T {
  if (result.ok) return result.value as T
  throw new StarhiveApiError(result.error.code, result.error.message, result.error.details)
}

/** Optional transport injection (tests use a fake same-origin fetch). */
export interface StarhiveApiOptions {
  readonly fetch?: typeof fetch
}

interface RevealFailureBody {
  readonly ok?: false
  readonly error?: {
    readonly code?: string
    readonly message?: string
    readonly details?: Record<string, unknown>
  }
}

async function revealFailure(response: Response): Promise<StarhiveApiError> {
  let body: RevealFailureBody = {}
  try {
    body = (await response.json()) as RevealFailureBody
  } catch {
    // Fall through to a stable generic code; raw response text is never shown.
  }
  const code = body.error?.code ?? 'REQUEST_FAILED'
  const message = body.error?.message ?? 'enrollment reveal failed'
  return new StarhiveApiError(code, message, body.error?.details ?? {})
}

/** Bind the typed surface to one Connection RPC caller. */
export function createStarhiveApi(
  rpc: ConnectionRpc,
  options: StarhiveApiOptions = {},
): StarhiveApi {
  const call = async <T>(endpoint: string, payload: unknown = {}): Promise<T> =>
    unwrap<T>(
      await rpc.call(STARHIVE_API_CHANNEL, STARHIVE_API_ENDPOINT, { endpoint, payload }),
    )
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)

  return {
    devicesList: () => call('devices/list'),
    devicesV2List: (includePending) =>
      call('devices/list', includePending === undefined ? {} : { includePending }),
    devicesV2Get: (deviceId) => call('devices/get', { deviceId }),
    devicesMetrics: (deviceId, limit) =>
      call('devices/metrics', limit === undefined ? { deviceId } : { deviceId, limit }),
    devicesToolsStatus: (deviceId, refresh) =>
      call('devices/tools-status', refresh === undefined ? { deviceId } : { deviceId, refresh }),
    manifests: () => call('devices/manifests'),
    enrollmentTicketCreate: (input) => call('enrollment-tickets/create', input),
    enrollmentTicketsList: () => call('enrollment-tickets/list', {}),
    enrollmentTicketGet: (ticketId) => call('enrollment-tickets/get', { ticketId }),
    enrollmentTicketRevoke: (input) => call('enrollment-tickets/revoke', input),
    revealEnrollmentCommand: async (input) => {
      const response = await fetchImpl(ENROLLMENT_REVEAL_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!response.ok) throw await revealFailure(response)
      const text = await response.text()
      if (text.length === 0) {
        throw new StarhiveApiError('INTERNAL', 'enrollment reveal returned no command')
      }
      return text
    },
    gatewaysList: () => call('gateways/list', {}),
    gatewaysGet: (gatewayId) => call('gateways/get', { gatewayId }),
    gatewayStatus: (gatewayId) => call('gateways/status', { gatewayId }),
    devicesApprove: (input) => call('devices/approve', input),
    devicesReject: (input) => call('devices/reject', input),
    devicesRevoke: (input) => call('devices/revoke', input),
    deploymentsGet: (operationId) => call('deployments/get', { operationId }),
    deploymentsRetry: (operationId, requestKey) =>
      call('deployments/retry', { requestKey, operationId }),
    deploymentsUpgrade: (input) => call('deployments/upgrade', input),
    deploymentsRollback: (input) => call('deployments/rollback', input),
    deploymentsUninstall: (input) => call('deployments/uninstall', input),
    workspacesRoots: (deviceId) => call('workspaces/roots', { deviceId }),
    workspacesList: (deviceId) => call('workspaces/list', { deviceId }),
    workspacesSelect: (deviceId, path) => call('workspaces/select', { deviceId, path }),
    fsList: (input) => call('fs/list', input),
    agentSessionsList: (deviceId, workspaceId) =>
      call('agents/sessions/list', { deviceId, workspaceId }),
    agentsV2Create: (input) => call('agents/sessions/create', input),
    agentsV2Get: (operationId) => call('agents/sessions/get', { operationId }),
    agentsV2Rename: (input) => call('agents/sessions/rename', input),
    agentsV2Terminate: (input) => call('agents/sessions/terminate', input),
    agentsList: (filter = {}) => call('agents/list', filter),
    tasksGet: (taskId) => call('tasks/get', { taskId }),
    todoList: (filter = {}) => call('todo/list', filter),
    todoGet: (todoId) => call('todo/get', { todoId }),
    todoPropose: (input) => call('todo/propose', input),
    todoDecide: (todoId, action, promptSupplement) =>
      call(
        'todo/decide',
        promptSupplement === undefined
          ? { todoId, action }
          : { todoId, action, promptSupplement },
      ),
    todoDispatch: (input) => call('todo/dispatch', input),
    scenariosList: () => call('scenarios/list'),
    projectsList: () => call('sm-projects/list'),
    projectsUpsert: (input) => call('sm-projects/upsert', input),
    projectsDelete: (projectId) => call('sm-projects/delete', { projectId }),
    sessionsManagedList: () => call('sessions-managed/list'),
    sessionProjectSet: (input) => call('session-project/set', input),
    clockResetRecord: (input) => call('clock-reset/record', input),
    auditList: (filter = {}) => call('audit/list', filter),
    ttySessions: (filter = {}) => call('tty/sessions', filter),
    ttyAttach: (input) => call('tty/attach', input),
    ttyAttachV2: (input) => call('tty/attach', input),
    ttyControl: (input) => call('tty/control', input),
    ttyDetach: (attachId, force) =>
      call('tty/detach', force === undefined ? { attachId } : { attachId, force }),
    ttyInput: (attachId, op) => call('tty/input', { attachId, ...op }),
    ttyTerminate: (input) => call('tty/terminate', input),
    ttyStream: (attachId, cursor) =>
      call('tty/stream', cursor === undefined ? { attachId } : { attachId, cursor }),
  }
}
