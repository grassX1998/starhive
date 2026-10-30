/**
 * Minimal structural DTOs the web client renders.
 *
 * These mirror the control-side contracts but are declared locally: the web
 * bundle must not runtime-import `@starhive/contracts` (that would pull zod into
 * the browser bundle and trip the D-4 external manifest check). Validation and
 * authority stay server-side in `@starhive/control/api`.
 *
 * v3 keeps the ToDo/task/device/scenario read models plus the P1 tty relay DTOs.
 * The old chat/transcript/review/memory/vault web facades were retired with the
 * native-direct conversation column.
 */

export interface DeviceView {
  readonly id: string
  readonly name: string
  readonly capabilities: Record<string, unknown>
  readonly lastSeenAt?: string
  readonly online: boolean
}

export interface AgentDefinitionView {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly runtime: 'dsh' | 'tty'
  readonly modelGroup?: string
  readonly tools: readonly string[]
  readonly deviceId: string
}

export interface RequestKeyView {
  readonly key: string
  readonly requestHash: string
  readonly callerScope: string
}

export interface TaskDtoView {
  readonly taskId: string
  readonly kind: 'job' | 'message'
  readonly runtime: 'dsh' | 'tty'
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
  readonly delivery: 'pending' | 'sent' | 'acked'
  readonly cancelRequested: boolean
  readonly stalled: boolean
  readonly attemptId?: string
  readonly requestKey: RequestKeyView
  readonly rootInteractionId: string
  readonly replyToTaskId?: string
  readonly dispatchTarget: { readonly agentDefId: string; readonly version: string; readonly deviceId: string }
  readonly principal: Record<string, unknown>
  readonly prompt: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface AttemptView {
  readonly attemptId: string
  readonly taskId: string
  readonly token: number
  readonly state: 'dispatched' | 'started' | 'finished'
  readonly createdAt: string
  readonly updatedAt: string
}

export interface TaskView {
  readonly task: TaskDtoView
  readonly origin: {
    readonly entry: 'direct' | 'relay' | 'tool_dispatch' | 'agent_message'
    readonly policyEntry: 'direct' | 'relay' | 'agent_message'
    readonly rootInteractionId: string
    readonly replyToTaskId?: string
  }
  readonly executionSnapshot: {
    readonly definitionVersion: string
    readonly inputSnapshotHash: string
    readonly resolvedTarget: {
      readonly kind: 'native_session' | 'new_session'
      readonly deviceId: string
      readonly sessionGeneration: string
      readonly nativeSessionId?: string
    }
    readonly frozenAt: string
  }
  readonly deadline?: string
  readonly attempt: AttemptView
  readonly attempts: readonly AttemptView[]
}

export type TodoStatus = 'proposed' | 'accepted' | 'rejected' | 'deferred' | 'dismissed'

export type TodoSubjectKind =
  | 'device'
  | 'agent'
  | 'scenario'
  | 'project'
  | 'roadmap'
  | 'review'
  | 'system'

export interface TodoProposalView {
  readonly id: string
  readonly subject: string
  readonly subjectKind: TodoSubjectKind
  readonly subjectId?: string
  /** Real Scenario association used by the v3 roadmap badge/filter. */
  readonly scenarioId?: string
  /** Flow reference; absent means "未关联 Flow". */
  readonly flowRef?: string
  /** Read-only delivered fact; never enters the decision state machine. */
  readonly delivered?: boolean
  readonly title: string
  readonly body: string
  readonly dedupKey: string
  readonly proposedAt: string
  readonly status: TodoStatus
  readonly decidedAt?: string
  readonly decidedBy?: string
  readonly promptSupplement?: string
  /** Tasks dispatched from this Todo; INV-2: Todo decisions never touch them. */
  readonly dispatchedTaskIds: readonly string[]
}

export interface ScenarioView {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly resourceRefs: readonly string[]
  readonly projectIds: readonly string[]
  readonly flowIds?: readonly string[]
  readonly createdAt: string
}

/**
 * Session-management Project (docs/21 §1.3): an independent organisation
 * bucket, not a Scenario component. Membership lives on the managed-session
 * projection (`projectId`), not on this row.
 */
export interface ProjectView {
  readonly id: string
  readonly name: string
  readonly createdAt?: string
}

export interface ProjectUpsertResultView {
  readonly project: ProjectView
  readonly created: boolean
}

/** One `sessions-managed/list` projection row (control `ManagedSession`). */
export interface ManagedSessionView {
  readonly sessionId: string
  /** DSH list ordering key (epoch ms). */
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  /** Last human prompt; `null` when the Host has no such fact. */
  readonly lastPromptAt: number | null
  readonly retainedBy: Readonly<Record<string, number>>
  readonly pinned: boolean
  readonly archived: boolean
  readonly projectId: string | null
  readonly restoredAt: string | null
  readonly unstarredAt: string | null
  /** `max(lastPromptAt ?? updatedAt, restoredAt, unstarredAt)`. */
  readonly effectiveActiveAt: number | null
  /** `effectiveActiveAt + 7 days`; `null` when not computable. */
  readonly autoArchiveAt: number | null
}

export interface SessionsManagedResultView {
  readonly sessions: readonly ManagedSessionView[]
}

export type ClockResetKindView = 'unstar' | 'restore'

export interface AuditRecordView {
  readonly id: number
  readonly actor: string
  readonly action: string
  readonly subject: string
  readonly detail?: unknown
  readonly createdAt: string
}

// ---------------------------------------------------------------------------
// tty / web-term (P1, docs/21 §4.4)
// ---------------------------------------------------------------------------

export type TtyAttachModeView = 'agent' | 'ops_shell'

export type TtyInputKeyView =
  | 'Enter'
  | 'BSpace'
  | 'Tab'
  | 'Escape'
  | 'Up'
  | 'Down'
  | 'Left'
  | 'Right'
  | 'Home'
  | 'End'
  | 'DC'
  | 'IC'
  | 'C-c'
  | 'C-d'

export interface TtyAgentView {
  readonly agentDefId: string
  readonly name: string
  readonly version: string
}

export interface TtyDeviceView {
  readonly id: string
  readonly name: string
  readonly online: boolean
  readonly ttyAgents: readonly TtyAgentView[]
}

export interface TtySessionView {
  readonly deviceId: string
  readonly deviceName: string
  readonly online: boolean
  readonly streamId: string
  readonly paneId?: string
  readonly generation: number
  readonly lastSeq?: number
  readonly mode?: TtyAttachModeView
  readonly attached: boolean
  readonly claimed: boolean
  readonly lastSeenAt?: string
}

export interface TtySessionsView {
  readonly devices: readonly TtyDeviceView[]
  readonly sessions: readonly TtySessionView[]
}

/**
 * Wire frame as the web client sees it. The server validates frames with the
 * contracts schema; this DTO mirrors only the fields web-term renders
 * (contracts must not be runtime-imported by the browser bundle, D-4).
 */
export interface TtyFrameView {
  readonly streamId: string
  readonly generation: number
  readonly paneId: string
  readonly seq: number
  readonly kind: 'output' | 'snapshot' | 'control' | 'exit'
  readonly data?: string
  readonly seqAtRequest?: number
  readonly windowFrames?: number
  readonly lines?: readonly string[]
  readonly truncated?: boolean
  readonly cursor?: { readonly x: number; readonly y: number; readonly alternateOn: boolean }
  readonly event?: 'attached' | 'detached' | 'control_transferred' | 'terminated' | 'gap'
  readonly inputGeneration?: number
  readonly fromSeq?: number
  readonly toSeq?: number
  readonly reason?: string
  readonly code?: number
}

export interface TtyAttachResultView {
  readonly attachId: string
  readonly deviceId: string
  readonly streamId: string
  readonly paneId: string
  readonly mode: TtyAttachModeView
  readonly generation: number
  readonly inputGeneration: number
  readonly attachedAt: string
}

export interface TtyDetachResultView {
  readonly detached: boolean
  readonly streamId?: string
}

export interface TtyInputResultView {
  readonly accepted: true
  readonly generation: number
  readonly inputGeneration: number
}

export interface TtyTerminateResultView {
  readonly terminated: true
  readonly streamId: string
}

export interface TtyStreamResultView {
  readonly attachId: string
  readonly frames: readonly TtyFrameView[]
  readonly cursor?: string
  readonly reset: boolean
  readonly gap?: { readonly fromSeq: number; readonly toSeq: number }
  readonly generation: number
  readonly inputGeneration: number
  readonly attached: boolean
}

export type TtyInputOpView =
  | { readonly op: 'input'; readonly data: string }
  | { readonly op: 'key'; readonly key: TtyInputKeyView }
  | { readonly op: 'resize'; readonly cols: number; readonly rows: number }
  | { readonly op: 'snapshot' }
