/**
 * Public types for the flow domain (docs/21 §1.1, §3, §3.11, §4.6).
 *
 * The service talks to `tasks` and `todo` through narrow structural ports so
 * tests can substitute spies without a transport, and so the compile edge stays
 * exactly the whitelist in docs/21 §2 (`flow → store/tasks/todo/policy`).
 *
 * @module @starhive/control/flow/types
 */
import type {
  AgentId,
  DeviceId,
  FlowDefinitionDto,
  FlowId,
  FlowKind,
  FlowRunId,
  FlowRunStatus,
  FlowTrigger,
  FlowTriggerRecord,
  Principal,
  ScenarioId,
  StepDef,
  TaskId,
  TaskRuntime,
} from '@starhive/contracts'
import type { Decision } from '../core/policy/index.js'
import type {
  SubmitInput,
  SubmitResult,
  TaskTerminalListener,
  TaskView,
} from '../tasks/index.js'
import type {
  ProposeTodoInput,
  ProposeTodoResult,
  TodoDecisionListener,
} from '../todo/index.js'
import type { StoreService } from '../core/store/index.js'

/** Narrow tasks port: acceptance, query (resume) and terminal observation. */
export interface FlowTasksPort {
  submit(input: SubmitInput): SubmitResult
  get(taskId: TaskId): TaskView | undefined
  onTaskTerminal(listener: TaskTerminalListener): () => void
}

/** Narrow todo port: human-approval creation and decision observation. */
export interface FlowTodoPort {
  propose(input: ProposeTodoInput): ProposeTodoResult
  onDecision(listener: TodoDecisionListener): () => void
}

/** Policy port kept per docs/21 §1.1; M3 flowRun credentials are still a slot. */
export interface FlowPolicyPort {
  authorize(principal: Principal, action: string, scope: unknown): Decision
}

/**
 * One executable step after template resolution at snapshot-freeze time.
 *
 * Prompts are rendered once; resume never re-renders from the current
 * definition or live inputs.
 */
export interface FlowStepSnapshot {
  readonly stepIndex: number
  readonly kind: StepDef['kind']
  /** Resolved human/agent prompt (literal text for approval steps). */
  readonly prompt: string
  readonly agentDefId?: AgentId
  readonly version?: string
  readonly deviceId?: DeviceId
  readonly runtime?: TaskRuntime
  readonly command?: {
    readonly command: string
    readonly args?: readonly string[]
    readonly cwd?: string
  }
  readonly timeoutMs?: number
}

/** Frozen configuration snapshot stored on every Run (docs/21 §3). */
export interface FlowSnapshot {
  readonly definitionId: FlowId
  readonly definitionVersion: string
  readonly kind: FlowKind
  readonly name: string
  readonly inputs: Record<string, unknown>
  readonly steps: readonly FlowStepSnapshot[]
  readonly frozenAt: string
}

export interface FlowServiceOptions {
  readonly store: StoreService
  readonly tasks: FlowTasksPort
  readonly todo: FlowTodoPort
  /** Injected for §1.1 parity; no M3 flow action rule exists yet. */
  readonly policy?: FlowPolicyPort
  /** Milliseconds clock; injectable for deterministic scheduling tests. */
  readonly now?: () => number
  /**
   * Principal used to land step Tasks. M3 uses the initiating web user and
   * records `origin.flowRunId`; a flowRun principal + Grant is M3/P1 follow-up
   * and deliberately does not change policy now.
   */
  readonly principal?: Principal
}

/** Publish (create or re-version) a FlowDefinition. */
export interface PublishFlowDefinitionInput {
  /** Omit to create a fresh `flw_` identity. */
  readonly id?: FlowId
  readonly name: string
  readonly kind: FlowKind
  /** Omit to auto-increment `v1`/`v2`/…; an existing revision is rejected. */
  readonly version?: string
  readonly stepDefs: readonly StepDef[]
  readonly trigger?: FlowTrigger
  readonly scenarioIds?: readonly ScenarioId[]
}

export interface FlowRunListFilter {
  readonly definitionId?: FlowId
  readonly status?: FlowRunStatus
  readonly limit?: number
}

/** Scheduler report for one catch-up pass (tests and audit). */
export interface FlowScheduleReport {
  readonly fired: FlowRunId[]
  readonly skippedOccurrences: number
  readonly triggersScanned: number
}

/** Re-exported convenience aliases. */
export type FlowDefinition = FlowDefinitionDto
export type FlowTriggerView = FlowTriggerRecord
