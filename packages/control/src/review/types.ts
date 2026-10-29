/**
 * Public types for the review domain (docs/21 §1.1, §3, §4.6; INV-4).
 *
 * The service is a thin wrapper over `flow` and `todo`: it publishes
 * `kind=review` definitions, parses the expert's JSON output and opens one
 * deduped Todo per target/window. It owns no scheduler and no independent
 * state machine.
 *
 * @module @starhive/control/review/types
 */
import type {
  FlowDefinitionDto,
  FlowRunDto,
  ReviewConfig,
  ReviewResult,
  ReviewTarget,
} from '@starhive/contracts'
import type { StoreService } from '../core/store/index.js'
import type { FlowService } from '../flow/index.js'
import type { TodoService } from '../todo/index.js'

/** Narrow flow port; keeps the compile edge to the public flow entry. */
export type ReviewFlowPort = Pick<
  FlowService,
  'publishDefinition' | 'getDefinition' | 'listDefinitions' | 'getRun' | 'listRuns'
>

/** Narrow todo port: review only proposes Todo rows (it never decides them). */
export type ReviewTodoPort = Pick<TodoService, 'propose'>

export interface ReviewServiceOptions {
  readonly store: StoreService
  readonly flow: ReviewFlowPort
  readonly todo: ReviewTodoPort
  /**
   * Optional reader for the expert's raw LLM output. Until the transcript
   * pipeline exposes task results (P1), omitting it makes every processed run
   * conservatively `不可评估` (P10).
   */
  readonly output?: ReviewOutputPort
  /** Milliseconds clock; injectable for deterministic windows/tests. */
  readonly now?: () => number
}

/** Read the expert's JSON output for a finished review FlowRun. */
export interface ReviewOutputPort {
  readRunOutput(run: FlowRunDto): Promise<string | undefined> | string | undefined
}

export interface ReviewConfigureInput {
  /** Existing flow id to republish; omit to create a fresh `flw_` identity. */
  readonly flowId?: string
  /** Display-name override (defaults to the config name or the targets). */
  readonly name?: string
  readonly config: ReviewConfig
}

/** Persisted review configuration row. */
export interface ReviewConfigRecord {
  readonly definitionId: string
  readonly definitionVersion: string
  readonly name: string
  readonly config: ReviewConfig
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ReviewConfigureResult {
  readonly definition: FlowDefinitionDto
  readonly config: ReviewConfigRecord
}

/** One ingested review result (a parsed contract + its Todo link). */
export interface ReviewResultRecord {
  readonly resultId: number
  readonly flowRunId: string
  readonly definitionId: string
  readonly definitionVersion: string
  readonly target: ReviewTarget
  readonly targetKey: string
  readonly windowKey: string
  readonly dedupKey: string
  readonly evidenceSufficient: boolean
  readonly conclusion: ReviewResult['conclusion']
  readonly result: ReviewResult
  readonly todoId?: string
  readonly createdAt: string
}

export interface ReviewResultFilter {
  readonly definitionId?: string
  readonly limit?: number
}

export interface ReviewProcessResult {
  readonly runId: string
  /** Newly created result rows; repeated windows return existing rows here. */
  readonly results: readonly ReviewResultRecord[]
  readonly created: number
}

export interface ReviewListEntry {
  readonly config: ReviewConfigRecord
  readonly definition?: FlowDefinitionDto
}
