/**
 * Client-side wrapper over the control `starhive` RPC endpoint.
 *
 * The transport is DSH's public Connection RPC caller
 * (`ctx.connection.rpc.call(channel, endpoint, payload)`); the Host owns the
 * exact `/api/starhive` Fetch route (see `packages/web/README.md`). This module
 * owns no transport details beyond unwrapping `{ ok, value | error }`.
 *
 * Pull + manual refresh is the M1 projection strategy; WS push projection is
 * M2 (see `packages/web/README.md`).
 */
import type { ConnectionRpc } from '../client-context'
import type {
  AgentDefinitionView,
  AuditRecordView,
  ConversationView,
  DeviceView,
  ProjectView,
  ResourceView,
  ScenarioView,
  SubmitTaskInput,
  TaskView,
  TodoProposalView,
  TodoStatus,
  TodoSubjectKind,
  TranscriptPageView,
  TtyAttachModeView,
  TtyAttachResultView,
  TtyDetachResultView,
  TtyInputKeyView,
  TtyInputOpView,
  TtyInputResultView,
  TtySessionsView,
  TtyStreamResultView,
  TtyTerminateResultView,
  MemoryCandidateView,
  MemoryCandidateStatusView,
  MemoryWatermarkView,
  ReviewConfigureResultView,
  ReviewListEntryView,
  ReviewResultRecordView,
  VaultCredentialView,
  VaultGrantView,
  VaultStatusView,
  VaultUnlockResultView,
  ReviewConfigView,
} from './types'

/** Connection channel and endpoint owned by `@starhive/control/api`. */
export const STARHIVE_API_CHANNEL = '/api'
export const STARHIVE_API_ENDPOINT = 'starhive'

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

export interface CancelResultView {
  readonly accepted: boolean
  readonly cancelRequested: boolean
  readonly status: TaskView['task']['status']
}

export interface OpenConversationResultView {
  readonly conversation: ConversationView
  readonly created: boolean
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

export interface ScenarioUpsertResultView {
  readonly scenario: ScenarioView
  readonly created: boolean
}

export interface ProjectUpsertResultView {
  readonly project: ProjectView
  readonly created: boolean
}

export interface ResourceRegisterResultView {
  readonly resource: ResourceView
  readonly created: boolean
}

export interface TaskListFilterView {
  readonly status?: TaskView['task']['status']
  readonly kind?: TaskView['task']['kind']
  readonly delivery?: TaskView['task']['delivery']
  readonly stalled?: boolean
  readonly cancelRequested?: boolean
  readonly deviceId?: string
  readonly limit?: number
}

/** Typed command surface used by the M1 views. */
export interface StarhiveApi {
  devicesList(): Promise<readonly DeviceView[]>
  agentsList(filter?: { deviceId?: string }): Promise<readonly AgentDefinitionView[]>
  conversationsOpen(input: {
    agentDefId: string
    deviceId: string
    topicKey: string
    title?: string
  }): Promise<OpenConversationResultView>
  conversationsList(filter?: {
    agentDefId?: string
    deviceId?: string
    activeOnly?: boolean
  }): Promise<readonly ConversationView[]>
  conversationsGet(conversationId: string): Promise<ConversationView | null>
  conversationsRename(input: {
    conversationId: string
    title: string
  }): Promise<ConversationView>
  tasksSubmit(input: SubmitTaskInput): Promise<{ created: boolean; task: TaskView }>
  tasksGet(taskId: string): Promise<TaskView | null>
  tasksList(filter?: TaskListFilterView): Promise<readonly TaskView[]>
  tasksCancel(taskId: string, reason?: string): Promise<CancelResultView>
  tasksResolve(input: {
    taskId: string
    to: 'succeeded' | 'failed' | 'cancelled'
    by: 'human' | 'verification'
    rationale: string
  }): Promise<TaskView>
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
  scenariosUpsert(input: {
    scenarioId?: string
    name: string
    description?: string
    resourceRefs?: readonly string[]
    flowIds?: readonly string[]
  }): Promise<ScenarioUpsertResultView>
  scenariosDelete(scenarioId: string): Promise<{ deleted: boolean }>
  projectsList(filter?: { scenarioId?: string }): Promise<readonly ProjectView[]>
  projectsUpsert(input: {
    projectId?: string
    name: string
    repoPath?: string
    scenarioId: string
    lastReviewedAt?: string
  }): Promise<ProjectUpsertResultView>
  projectsDelete(projectId: string): Promise<{ deleted: boolean }>
  resourcesList(): Promise<readonly ResourceView[]>
  resourcesRegister(input: {
    resourceId?: string
    description?: string
    deviceId?: string
  }): Promise<ResourceRegisterResultView>
  auditList(filter?: {
    subject?: string
    action?: string
    limit?: number
  }): Promise<readonly AuditRecordView[]>
  transcriptRead(input: {
    conversationId: string
    cursor?: string
    limit?: number
  }): Promise<TranscriptPageView>
  ttySessions(filter?: { deviceId?: string }): Promise<TtySessionsView>
  ttyAttach(input: {
    deviceId: string
    streamId: string
    mode?: TtyAttachModeView
    sessionGeneration?: number
  }): Promise<TtyAttachResultView>
  ttyDetach(attachId: string, force?: boolean): Promise<TtyDetachResultView>
  ttyInput(attachId: string, op: TtyInputOpView): Promise<TtyInputResultView>
  ttyTerminate(input: {
    deviceId: string
    streamId: string
    generation?: number
    reason?: string
  }): Promise<TtyTerminateResultView>
  ttyStream(attachId: string, cursor?: string): Promise<TtyStreamResultView>
  reviewList(): Promise<readonly ReviewListEntryView[]>
  reviewConfigure(input: {
    reviewId?: string
    name?: string
    config: ReviewConfigView
  }): Promise<ReviewConfigureResultView>
  reviewResults(filter?: {
    definitionId?: string
    limit?: number
  }): Promise<readonly ReviewResultRecordView[]>
  memoryQueueList(filter?: {
    status?: MemoryCandidateStatusView
    conversationId?: string
    limit?: number
  }): Promise<readonly MemoryCandidateView[]>
  memoryFactsConfirm(candidateId: string): Promise<unknown>
  memoryFactsReject(candidateId: string): Promise<MemoryCandidateView>
  memoryIndexRebuild(): Promise<unknown>
  memoryWatermarks(): Promise<readonly MemoryWatermarkView[]>
  vaultStatus(): Promise<VaultStatusView>
  vaultUnlock(passphrase: string): Promise<VaultUnlockResultView>
  vaultLock(): Promise<{ unlocked: false }>
  vaultList(): Promise<{ credentials: readonly VaultCredentialView[] }>
  vaultGrants(): Promise<{ grants: readonly VaultGrantView[] }>
}

/** Input op with an explicit key union at the call site. */
export type TtyInputKey = TtyInputKeyView

function unwrap<T>(result: Awaited<ReturnType<ConnectionRpc['call']>>): T {
  if (result.ok) return result.value as T
  throw new StarhiveApiError(result.error.code, result.error.message, result.error.details)
}

/** Bind the typed surface to one Connection RPC caller. */
export function createStarhiveApi(rpc: ConnectionRpc): StarhiveApi {
  const call = async <T>(endpoint: string, payload: unknown = {}): Promise<T> =>
    unwrap<T>(
      await rpc.call(STARHIVE_API_CHANNEL, STARHIVE_API_ENDPOINT, { endpoint, payload }),
    )

  return {
    devicesList: () => call('devices/list'),
    agentsList: (filter = {}) => call('agents/list', filter),
    conversationsOpen: (input) => call('conversations/open', input),
    conversationsList: (filter = {}) => call('conversations/list', filter),
    conversationsGet: (conversationId) => call('conversations/get', { conversationId }),
    conversationsRename: (input) => call('conversations/rename', input),
    tasksSubmit: (input) => call('tasks/submit', input),
    tasksGet: (taskId) => call('tasks/get', { taskId }),
    tasksList: (filter = {}) => call('tasks/list', filter),
    tasksCancel: (taskId, reason) =>
      call('tasks/cancel', reason === undefined ? { taskId } : { taskId, reason }),
    tasksResolve: (input) => call('tasks/resolve', input),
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
    scenariosUpsert: (input) => call('scenarios/upsert', input),
    scenariosDelete: (scenarioId) => call('scenarios/delete', { scenarioId }),
    projectsList: (filter = {}) => call('projects/list', filter),
    projectsUpsert: (input) => call('projects/upsert', input),
    projectsDelete: (projectId) => call('projects/delete', { projectId }),
    resourcesList: () => call('resources/list'),
    resourcesRegister: (input) => call('resources/register', input),
    auditList: (filter = {}) => call('audit/list', filter),
    transcriptRead: (input) => call('transcript/read', input),
    ttySessions: (filter = {}) => call('tty/sessions', filter),
    ttyAttach: (input) => call('tty/attach', input),
    ttyDetach: (attachId, force) =>
      call('tty/detach', force === undefined ? { attachId } : { attachId, force }),
    ttyInput: (attachId, op) => call('tty/input', { attachId, ...op }),
    ttyTerminate: (input) => call('tty/terminate', input),
    ttyStream: (attachId, cursor) =>
      call('tty/stream', cursor === undefined ? { attachId } : { attachId, cursor }),
    reviewList: () => call('review/list'),
    reviewConfigure: (input) => call('review/configure', input),
    reviewResults: (filter = {}) => call('review/results', filter),
    memoryQueueList: (filter = {}) => call('memory/queue/list', filter),
    memoryFactsConfirm: (candidateId) => call('memory/facts/confirm', { candidateId }),
    memoryFactsReject: (candidateId) => call('memory/facts/reject', { candidateId }),
    memoryIndexRebuild: () => call('memory/index/rebuild'),
    memoryWatermarks: () => call('memory/watermarks'),
    vaultStatus: () => call('vault/status'),
    vaultUnlock: (passphrase) => call('vault/unlock', { passphrase }),
    vaultLock: () => call('vault/lock'),
    vaultList: () => call('vault/list'),
    vaultGrants: () => call('vault/grants'),
  }
}
