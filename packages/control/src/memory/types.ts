/**
 * Public types for the memory domain (docs/21 §1.1, §3, §4.6; docs/16 §1).
 *
 * The transcript/agent adapters are injected as narrow structural ports, so
 * the memory domain never imports dshkit or agents directly. The plugin
 * declares store/flow/tasks/todo as runtime dependencies; task/todo ports exist
 * for the LLM-backed `memory_maint` extraction flow (P1) and stay unwired in
 * the M4 rule-based path.
 *
 * @module @starhive/control/memory/types
 */
import type {
  FlowDefinitionDto,
  FlowTrigger,
  MemoryCandidate,
  MemoryCandidateStatus,
  MemoryFact,
  MemoryFactStatus,
  MemoryIndexEntry,
  MemoryKind,
  MemoryScope,
  MemorySourceRef,
  MemoryWatermark,
} from '@starhive/contracts'
import type { StoreService } from '../core/store/index.js'
import type { FlowService } from '../flow/index.js'
import type { TaskService } from '../tasks/index.js'
import type { TodoService } from '../todo/index.js'

/** Narrow flow port: publish the memory_maint definition. */
export type MemoryFlowPort = Pick<FlowService, 'publishDefinition' | 'listDefinitions'>

/** Narrow tasks port reserved for LLM extraction dispatch (P1). */
export type MemoryTasksPort = Pick<TaskService, 'submit'>

/** Narrow todo port reserved for optional review-style confirmations (P1). */
export type MemoryTodoPort = Pick<TodoService, 'propose'>

/** One structured transcript event as visible through the adapter. */
export interface MemoryTranscriptEvent {
  readonly seq: number
  readonly type: string
  readonly time?: number
  readonly data?: Record<string, unknown>
  readonly text?: string
}

/** One archived conversation/session the maintenance scan sees. */
export interface MemoryArchiveEntry {
  readonly conversationId: string
  readonly nativeSessionId?: string
  /** Last archived event seq (`-1`/undefined = nothing archived yet). */
  readonly archivedEventSeq?: number
}

/** A transcript slice read from the archive seam. */
export interface MemoryTranscriptWindow {
  readonly conversationId: string
  readonly nativeSessionId?: string
  /** Archived boundary for this session; required for extraction. */
  readonly archivedEventSeq?: number
  readonly events: readonly MemoryTranscriptEvent[]
}

/** dshkit/agents adapter injected by the plugin or a test. */
export interface MemoryTranscriptPort {
  listArchived(): Promise<readonly MemoryArchiveEntry[]> | readonly MemoryArchiveEntry[]
  readWindow(input: {
    readonly conversationId: string
    readonly fromSeq: number
    readonly toSeq?: number
  }): Promise<MemoryTranscriptWindow> | MemoryTranscriptWindow
}

export interface MemoryServiceOptions {
  readonly store: StoreService
  readonly flow?: MemoryFlowPort
  readonly tasks?: MemoryTasksPort
  readonly todo?: MemoryTodoPort
  /** Transcript adapter; extraction reports `transcript_unavailable` without it. */
  readonly transcript?: MemoryTranscriptPort
  /** Milliseconds clock; injectable for deterministic rows/tests. */
  readonly now?: () => number
}

export interface ExtractFromArchiveInput {
  readonly conversationId: string
  /** Inclusive start seq; defaults to the watermark + 1 (or 0). */
  readonly fromSeq?: number
  /** Inclusive end seq; clamped to the archived boundary. */
  readonly toSeq?: number
  /** Optional override used when a caller knows the scope (e.g. project). */
  readonly scope?: MemoryScope
  readonly scopeId?: string
  readonly kind?: MemoryKind
}

/** One extracted candidate before duplicate/conflict classification. */
export interface RawMemoryCandidate {
  readonly scope: MemoryScope
  readonly scopeId?: string
  readonly kind: MemoryKind
  readonly content: string
  readonly source: MemorySourceRef
  readonly conflictKey: string
  readonly fromSeq: number
  readonly toSeq: number
}

export interface ExtractionReport {
  readonly conversationId: string
  readonly fromSeq: number
  readonly toSeq: number
  readonly extracted: number
  readonly autoConfirmed: number
  readonly queued: number
  readonly conflicts: number
  readonly duplicates: number
  readonly factIds: readonly string[]
  readonly candidateIds: readonly string[]
  readonly watermarkAdvanced: boolean
  readonly skipped?: 'no_new_events' | 'not_archived'
}

export interface MemoryFactFilter {
  readonly scope?: MemoryScope
  readonly kind?: MemoryKind
  readonly status?: MemoryFactStatus
  readonly limit?: number
}

export interface MemoryCandidateFilter {
  readonly status?: MemoryCandidateStatus
  readonly conversationId?: string
  readonly limit?: number
}

export interface SupersedeFactInput {
  readonly content: string
}

export interface SupersedeResult {
  readonly previous: MemoryFact
  readonly next: MemoryFact
}

/** Input for the P1 LLM-backed maintenance flow (and the M4 wiring point). */
export interface MaintenanceDefinitionInput {
  readonly name?: string
  readonly agentDefId: string
  readonly deviceId: string
  readonly schedule: FlowTrigger
}

/** One stale conversation discovered by the maintenance scan. */
export interface StaleConversation {
  readonly conversationId: string
  readonly nativeSessionId?: string
  readonly archivedEventSeq: number
  readonly watermarkSeq: number
}

export interface MaintenanceReport {
  readonly scanned: number
  readonly stale: readonly StaleConversation[]
  readonly extracted: readonly ExtractionReport[]
  readonly errors: readonly { readonly conversationId: string; readonly message: string }[]
}

/** Re-exported convenience aliases. */
export type MemoryCandidateView = MemoryCandidate
export type MemoryFactView = MemoryFact
export type MemoryIndexEntryView = MemoryIndexEntry
export type MemoryWatermarkView = MemoryWatermark
export type FlowDefinition = FlowDefinitionDto
