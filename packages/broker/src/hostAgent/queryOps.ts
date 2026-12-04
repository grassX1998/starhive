import type {
  HostAgentConfigureResponse,
  HostAgentGetResponse,
  HostAgentHistoryResponse,
  HostAgentListResponse,
  HostAgentModelOption,
  HostAgentModelSelection,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSubscribeResponse,
  HostAgentSummary,
  HostAgentTurnState,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import {
  hostIdForScope,
  normalizeProjectPath,
  type HostAgentMetaRecord,
  type HostAgentStore,
} from './store.js'
import type { HostTaskBridge } from './taskBridge.js'

export interface HostQueryOpsDeps {
  store: HostAgentStore
  taskBridge: HostTaskBridge
  listManagedProjects: () => string[]
  listLlmModels: () => HostAgentModelOption[]
  resolveLlmRoute: (
    selection?: HostAgentModelSelection,
  ) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  getTurnState: (hostId: string) => HostAgentTurnState | undefined
  now: () => Date
  assertManagedScope: (scope: HostAgentScope) => HostAgentScope
  ensureMeta: (scope: HostAgentScope) => HostAgentMetaRecord
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
}

export async function buildHostSummary(
  deps: HostQueryOpsDeps,
  meta: HostAgentMetaRecord,
  existingBoard?: HostAgentStateBoard,
): Promise<HostAgentSummary> {
  const board = existingBoard ?? (await deps.taskBridge.buildStateBoard(meta.scope))
  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  return {
    hostId: meta.hostId,
    scope: meta.scope,
    title: meta.title,
    turnState: deps.getTurnState(meta.hostId) ?? 'idle',
    modelSelection: meta.modelSelection,
    ...(routeRes.ok
      ? { resolvedProviderId: routeRes.route.providerId, resolvedModel: routeRes.route.model }
      : {}),
    activeTasksCount: board.activeTasks.length,
    pendingDecisionsCount: board.pendingDecisions.length,
    pendingProposalsCount: board.pendingProposalsCount,
    enabledCronsCount: board.enabledCronsCount,
    compression: meta.compression,
    lastSeq: meta.lastSeq,
    updatedAt: meta.updatedAt,
  }
}

export async function listHostAgents(deps: HostQueryOpsDeps): Promise<HostAgentListResponse> {
  const scopes: HostAgentScope[] = [{ kind: 'device' }]
  const seen = new Set<string>()
  for (const proj of deps.listManagedProjects()) {
    const norm = normalizeProjectPath(proj)
    if (seen.has(norm)) continue
    seen.add(norm)
    scopes.push({ kind: 'project', projectPath: norm })
  }
  const agents: HostAgentSummary[] = []
  for (const scope of scopes) {
    agents.push(await buildHostSummary(deps, deps.ensureMeta(scope)))
  }
  return { agents, models: deps.listLlmModels() }
}

export async function getHostAgent(
  deps: HostQueryOpsDeps,
  scopeInput: HostAgentScope,
): Promise<HostAgentGetResponse> {
  const meta = deps.ensureMeta(scopeInput)
  const board = await deps.taskBridge.buildStateBoard(meta.scope)
  return {
    summary: await buildHostSummary(deps, meta, board),
    board,
    memory: deps.store.readMemory(meta.hostId),
    models: deps.listLlmModels(),
  }
}

export async function configureHostAgent(
  deps: HostQueryOpsDeps,
  input: {
    scope: HostAgentScope
    modelSelection?: HostAgentModelSelection
    memory?: string
  },
): Promise<HostAgentConfigureResponse> {
  const scope = deps.assertManagedScope(input.scope)
  const hostId = hostIdForScope(scope)
  const nowIso = deps.now().toISOString()
  let memoryBytes: number | undefined
  if (input.memory !== undefined) {
    const saved = deps.store.writeMemory(hostId, input.memory)
    memoryBytes = Buffer.byteLength(saved, 'utf8')
  }
  const updated = deps.store.updateMeta(scope, nowIso, current => ({
    ...current,
    ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
    ...(memoryBytes !== undefined
      ? { compression: { ...current.compression, memoryBytes } }
      : {}),
  }))
  const summary = await buildHostSummary(deps, updated)
  deps.emit(updated.hostId, updated.scope, { type: 'summary_updated', summary })
  return { summary }
}

export async function subscribeHostAgent(
  deps: HostQueryOpsDeps,
  scopeInput: HostAgentScope,
  fromSeq?: number,
): Promise<HostAgentSubscribeResponse> {
  const meta = deps.ensureMeta(scopeInput)
  const board = await deps.taskBridge.buildStateBoard(meta.scope)
  const summary = await buildHostSummary(deps, meta, board)
  const page =
    fromSeq !== undefined
      ? deps.store.readTranscriptPage(meta.hostId, { afterSeq: fromSeq, limit: 200 })
      : deps.store.readTranscriptPage(meta.hostId, { limit: 100 })
  return { hostId: meta.hostId, summary, board, entries: page.entries }
}

export async function getHostAgentHistory(
  deps: HostQueryOpsDeps,
  scopeInput: HostAgentScope,
  beforeSeq?: number,
  limit?: number,
): Promise<HostAgentHistoryResponse> {
  const meta = deps.ensureMeta(scopeInput)
  const page = deps.store.readTranscriptPage(meta.hostId, {
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
  })
  return { hostId: meta.hostId, entries: page.entries, hasMore: page.hasMore }
}
