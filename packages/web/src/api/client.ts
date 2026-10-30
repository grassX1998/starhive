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
  AuditRecordView,
  DeviceView,
  ScenarioView,
  TaskView,
  TodoProposalView,
  TodoStatus,
  TodoSubjectKind,
  TtyAttachModeView,
  TtyAttachResultView,
  TtyDetachResultView,
  TtyInputKeyView,
  TtyInputOpView,
  TtyInputResultView,
  TtySessionsView,
  TtyStreamResultView,
  TtyTerminateResultView,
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

/** Bind the typed surface to one Connection RPC caller. */
export function createStarhiveApi(rpc: ConnectionRpc): StarhiveApi {
  const call = async <T>(endpoint: string, payload: unknown = {}): Promise<T> =>
    unwrap<T>(
      await rpc.call(STARHIVE_API_CHANNEL, STARHIVE_API_ENDPOINT, { endpoint, payload }),
    )

  return {
    devicesList: () => call('devices/list'),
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
    auditList: (filter = {}) => call('audit/list', filter),
    ttySessions: (filter = {}) => call('tty/sessions', filter),
    ttyAttach: (input) => call('tty/attach', input),
    ttyDetach: (attachId, force) =>
      call('tty/detach', force === undefined ? { attachId } : { attachId, force }),
    ttyInput: (attachId, op) => call('tty/input', { attachId, ...op }),
    ttyTerminate: (input) => call('tty/terminate', input),
    ttyStream: (attachId, cursor) =>
      call('tty/stream', cursor === undefined ? { attachId } : { attachId, cursor }),
  }
}
