/**
 * `starhive-memory` — candidate pipeline, file-authoritative facts, rebuildable
 * index and watermarks (docs/21 §1.1, §3, §4.6; docs/16 §1; 需求#10).
 *
 * Runtime dependencies are exactly store/flow/tasks/todo. The dshkit + agents
 * transcript seam is discovered structurally at apply time and injected as a
 * narrow port; without it, explicit extraction reports `transcript_unavailable`
 * while file/index operations keep working.
 *
 * @module @starhive/control/memory
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { flowTriggerSchema, type FlowTrigger } from '@starhive/contracts'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { provide as FLOW_SERVICE } from '../flow/index.js'
import { provide as TASKS_SERVICE } from '../tasks/index.js'
import { provide as TODO_SERVICE } from '../todo/index.js'
import { MemoryService } from './service.js'
import type { MemoryArchiveEntry, MemoryTranscriptEvent, MemoryTranscriptPort } from './types.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-memory'

/** memory depends on store, flow, tasks and todo (docs/21 §1.1). */
export const inject = [STORE_SERVICE, FLOW_SERVICE, TASKS_SERVICE, TODO_SERVICE]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.memory'

/**
 * Plugin config. When all maintenance fields are provided, apply() publishes
 * the `kind=memory_maint` backfill definition once (idempotent by name).
 */
export interface Config {
  maintenanceAgentDefId?: string
  maintenanceDeviceId?: string
  maintenanceSchedule?: unknown
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  maintenanceAgentDefId: Schema.string()
    .required(false)
    .description('expert agent definition for the memory_maint flow'),
  maintenanceDeviceId: Schema.string()
    .required(false)
    .description('device that executes the memory_maint llm_task'),
  maintenanceSchedule: Schema.any()
    .required(false)
    .description('flow trigger for periodic backfill (default: daily interval)'),
})

/** Structural slice of the agents conversation view. */
interface AgentsLike {
  listConversations(filter?: { readonly activeOnly?: boolean }): ReadonlyArray<{
    readonly id: string
    readonly activeSessionIndex?: number
    readonly sessionRefs: ReadonlyArray<{
      readonly nativeSessionId: string
      readonly archivedEventSeq?: number
    }>
  }>
}

/** Structural slice of dshkit's structured transcript reader. */
interface DshKitLike {
  readAllEvents(sessionId: string): Promise<
    ReadonlyArray<{
      readonly seq: number
      readonly type: string
      readonly time: number
      readonly data: Readonly<Record<string, unknown>>
    }>
  >
}

function archiveEntries(agents: AgentsLike): MemoryArchiveEntry[] {
  const entries: MemoryArchiveEntry[] = []
  for (const conversation of agents.listConversations()) {
    // One watermark per conversation; extractFromArchive reads the same
    // active/last session that this scan selects.
    const activeIndex = conversation.activeSessionIndex
    const ref =
      activeIndex === undefined
        ? conversation.sessionRefs[conversation.sessionRefs.length - 1]
        : conversation.sessionRefs[activeIndex]
    if (ref === undefined) continue
    entries.push({
      conversationId: conversation.id,
      nativeSessionId: ref.nativeSessionId,
      ...(ref.archivedEventSeq === undefined ? {} : { archivedEventSeq: ref.archivedEventSeq }),
    })
  }
  return entries
}

/** Build the dshkit+agents transcript adapter (structural, no imports). */
export function createArchiveAdapter(
  agents: AgentsLike,
  dshkit: DshKitLike,
): MemoryTranscriptPort {
  return {
    listArchived: () => archiveEntries(agents),
    async readWindow({ conversationId, fromSeq, toSeq }) {
      const conversation = agents.listConversations().find((item) => item.id === conversationId)
      if (conversation === undefined) {
        throw new Error(`conversation ${conversationId} does not exist`)
      }
      const activeIndex = conversation.activeSessionIndex
      const ref =
        activeIndex === undefined
          ? conversation.sessionRefs[conversation.sessionRefs.length - 1]
          : conversation.sessionRefs[activeIndex]
      if (ref === undefined) {
        throw new Error(`conversation ${conversationId} has no native session`)
      }
      const events = await dshkit.readAllEvents(ref.nativeSessionId)
      const slice: MemoryTranscriptEvent[] = events
        .filter((event) => event.seq >= fromSeq && (toSeq === undefined || event.seq <= toSeq))
        .map((event) => ({
          seq: event.seq,
          type: event.type,
          time: event.time,
          data: event.data,
        }))
      return {
        conversationId,
        nativeSessionId: ref.nativeSessionId,
        ...(ref.archivedEventSeq === undefined
          ? {}
          : { archivedEventSeq: ref.archivedEventSeq }),
        events: slice,
      }
    },
  }
}

function get<T>(ctx: Context, serviceName: string): T | undefined {
  return (ctx.get as unknown as (name: string) => T | undefined)(serviceName)
}

/** Plugin entry: expose `starhive.memory`. */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-memory requires the "${STORE_SERVICE}" service`)
  }
  const flow = ctx.get(FLOW_SERVICE)
  if (flow === undefined) {
    throw new Error(`starhive-memory requires the "${FLOW_SERVICE}" service`)
  }
  const tasks = ctx.get(TASKS_SERVICE)
  if (tasks === undefined) {
    throw new Error(`starhive-memory requires the "${TASKS_SERVICE}" service`)
  }
  const todo = ctx.get(TODO_SERVICE)
  if (todo === undefined) {
    throw new Error(`starhive-memory requires the "${TODO_SERVICE}" service`)
  }

  const agents = get<AgentsLike>(ctx, 'starhive.agents')
  const dshkit = get<DshKitLike>(ctx, 'starhive.dshkit')
  const transcript =
    agents === undefined || dshkit === undefined
      ? undefined
      : createArchiveAdapter(agents, dshkit)

  const service = new MemoryService({
    store,
    flow,
    tasks,
    todo,
    ...(transcript === undefined ? {} : { transcript }),
  })
  ctx.provide(provide, service)

  if (
    config.maintenanceAgentDefId !== undefined &&
    config.maintenanceDeviceId !== undefined
  ) {
    const schedule = flowTriggerSchema.parse(
      config.maintenanceSchedule ?? {
        kind: 'interval',
        intervalMs: 86_400_000,
        catchUp: 'skip',
      },
    ) as FlowTrigger
    service.ensureMaintenance({
      agentDefId: config.maintenanceAgentDefId,
      deviceId: config.maintenanceDeviceId,
      schedule,
    })
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.memory': MemoryService
  }
}

export {
  DEFAULT_CANDIDATE_LIST_LIMIT,
  DEFAULT_FACT_LIST_LIMIT,
  MEMORY_INDEX_PATH,
  MEMORY_MAINTENANCE_PROMPT,
  MemoryService,
} from './service.js'
export { MemoryError, MEMORY_ERROR_CODES, type MemoryErrorCode } from './errors.js'
export {
  conflictKeyFor,
  eventTexts,
  extractRuleCandidates,
  hashContent,
  normalizeContent,
  redactSecrets,
} from './extraction.js'
export {
  MEMORY_CANDIDATES_TABLE,
  MEMORY_MIGRATIONS,
  MEMORY_REPOSITORY,
  MEMORY_STATEMENTS,
  MEMORY_WATERMARKS_TABLE,
  type MemoryStatementName,
} from './repository.js'
export type {
  ExtractFromArchiveInput,
  ExtractionReport,
  MaintenanceDefinitionInput,
  MaintenanceReport,
  MemoryArchiveEntry,
  MemoryCandidateFilter,
  MemoryCandidateView,
  MemoryFactFilter,
  MemoryFactView,
  MemoryFlowPort,
  MemoryIndexEntryView,
  MemoryServiceOptions,
  MemoryTasksPort,
  MemoryTodoPort,
  MemoryTranscriptEvent,
  MemoryTranscriptPort,
  MemoryTranscriptWindow,
  MemoryWatermarkView,
  RawMemoryCandidate,
  StaleConversation,
  SupersedeFactInput,
  SupersedeResult,
} from './types.js'
