/**
 * Minimal structural DTOs the web client renders.
 *
 * These mirror the control-side contracts but are declared locally: the web
 * bundle must not runtime-import `@starhive/contracts` (that would pull zod into
 * the browser bundle and trip the D-4 external manifest check). Validation and
 * authority stay server-side in `@starhive/control/api`.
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

export interface SessionRefView {
  readonly nodeId: string
  readonly nativeSessionId: string
  readonly syncCursor?: unknown
  readonly archivedEventSeq?: number
}

export interface ConversationView {
  readonly id: string
  readonly title?: string
  readonly origin: 'direct' | 'relayed' | 'agent_message'
  readonly agentDefId: string
  readonly deviceId: string
  readonly sessionRefs: readonly SessionRefView[]
  readonly activeSessionIndex?: number
  readonly createdAt: string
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

export interface TodoProposalView {
  readonly id: string
  readonly subject: string
  readonly title: string
  readonly body: string
  readonly dedupKey: string
  readonly proposedAt: string
}

export interface TranscriptEventView {
  readonly streamId: string
  readonly epoch: number
  readonly seq: number
  readonly type: string
  readonly occurredAt: string
  readonly data: unknown
}

export interface TranscriptPageView {
  readonly sessionId: string
  readonly fromSeq: number
  readonly nextSeq: number
  readonly hasMore: boolean
  readonly events: readonly TranscriptEventView[]
  /** Opaque composite cursor (conversation + native session + nextSeq). */
  readonly nextCursor?: string
}

export interface SubmitTaskInput {
  readonly agentDefId: string
  readonly version: string
  readonly deviceId: string
  readonly kind?: 'job' | 'message'
  readonly prompt: string
  readonly draftId: string
  readonly command?: {
    readonly command: string
    readonly args?: readonly string[]
    readonly cwd?: string
  }
}
