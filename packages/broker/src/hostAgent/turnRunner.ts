import type {
  CronJob,
  HostAgentModelSelection,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostAgentToolCallInfo,
  HostAgentTurnState,
  HostProposal,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import {
  buildDeterministicSpanSummary,
  buildPrunedLlmMessages,
  mergeCompressionSpan,
} from './contextPruner.js'
import type { HostLlmFetch } from './llmClient.js'
import { runHostAgentLoop } from './loop.js'
import type { ProposalStore } from './proposalStore.js'
import {
  attachLiveBoardToPayload,
  buildLayer0SystemPrefix,
  renderLayer2LiveStateBoard,
} from './stateProjection.js'
import type { HostAgentMetaRecord, HostAgentStore } from './store.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'

function extractAffectedChatIds(toolCalls: readonly HostAgentToolCallInfo[]): string[] {
  const ids = new Set<string>()
  for (const call of toolCalls) {
    if (call.isError === true || !call.outputText) continue
    if (call.name !== 'create_task' && call.name !== 'approve_proposal' && call.name !== 'send_to_task') {
      continue
    }
    try {
      const parsed = JSON.parse(call.outputText) as { chatId?: unknown; taskChatId?: unknown }
      if (typeof parsed.chatId === 'string' && parsed.chatId.length > 0) ids.add(parsed.chatId)
      if (typeof parsed.taskChatId === 'string' && parsed.taskChatId.length > 0) {
        ids.add(parsed.taskChatId)
      }
    } catch {
      // ignore non-JSON tool output
    }
  }
  return [...ids].slice(0, 32)
}
import type { HostTurnOrigin, LlmStreamRequest, LlmStreamResponse } from './types.js'

export interface ExecuteHostTurnDeps {
  store: HostAgentStore
  proposals: ProposalStore
  buildStateBoard: (scope: HostAgentScope) => Promise<HostAgentStateBoard>
  now: () => Date
  isStopped: () => boolean
  ensureMeta: (scope: HostAgentScope) => HostAgentMetaRecord
  resolveLlmRoute: (
    selection?: HostAgentModelSelection,
  ) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  listCrons: (scope: HostAgentScope) => CronJob[]
  buildToolsBackend: () => HostToolsBackend
  buildSummary: (
    meta: HostAgentMetaRecord,
    board?: HostAgentStateBoard,
  ) => Promise<HostAgentSummary>
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  setTurnState: (hostId: string, state: HostAgentTurnState) => void
  getTurnState: (hostId: string) => HostAgentTurnState | undefined
  getPendingSeqs?: (hostId: string) => ReadonlySet<number>
  registerAbort: (hostId: string, ctrl: AbortController) => void
  clearAbort: (hostId: string, ctrl: AbortController) => void
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}

export async function executeManualCompress(
  deps: {
    store: HostAgentStore
    proposals: ProposalStore
    buildStateBoard: (scope: HostAgentScope) => Promise<HostAgentStateBoard>
    buildSummary: (meta: HostAgentMetaRecord, board?: HostAgentStateBoard) => Promise<HostAgentSummary>
    listCrons: (scope: HostAgentScope) => CronJob[]
    emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
    now: () => Date
  },
  meta: HostAgentMetaRecord,
): Promise<{ hostId: string; compression: HostAgentMetaRecord['compression'] }> {
  const entries = deps.store.readAllTranscript(meta.hostId)
  if (entries.length > 4) {
    const endIdx = Math.max(0, entries.length - 5)
    const startSeq = entries[0]!.seq
    const endSeq = entries[endIdx]!.seq
    const summary = buildDeterministicSpanSummary(entries, startSeq, endSeq)
    const merged = mergeCompressionSpan(deps.store.readCompressions(meta.hostId), {
      startSeq,
      endSeq,
      summary,
      createdAt: deps.now().toISOString(),
    })
    deps.store.writeCompressions(meta.hostId, merged)
  }
  const board = await deps.buildStateBoard(meta.scope)
  const memory = deps.store.readMemory(meta.hostId)
  const digests = deps.store.readArchiveDigests(meta.hostId)
  const pruned = buildPrunedLlmMessages({
    systemPrefix: buildLayer0SystemPrefix({ scope: meta.scope, memory, archiveDigests: digests }),
    transcript: entries,
    compressions: deps.store.readCompressions(meta.hostId),
    liveTailMessage: renderLayer2LiveStateBoard({
      board,
      pendingProposals: deps.proposals.list(meta.hostId, 'pending'),
      crons: deps.listCrons(meta.scope),
    }),
    archiveDigestCount: digests.length,
    memoryBytes: Buffer.byteLength(memory, 'utf8'),
    lastCompressedAt: deps.now().toISOString(),
  })
  const updated = deps.store.updateMeta(meta.scope, deps.now().toISOString(), cur => ({
    ...cur,
    compression: pruned.stats,
  }))
  deps.emit(updated.hostId, updated.scope, {
    type: 'summary_updated',
    summary: await deps.buildSummary(updated, board),
  })
  return { hostId: updated.hostId, compression: updated.compression }
}

export async function executeHostTurn(
  deps: ExecuteHostTurnDeps,
  input: {
    hostId: string
    scope: HostAgentScope
    origin: HostTurnOrigin
    payloadText: string
    currentSeq: number
    parentSignal?: AbortSignal
    isRemoteDelegatedTurn?: boolean
  },
): Promise<{ ok: boolean; text: string; affectedChatIds?: string[] }> {
  const { hostId, scope, origin, payloadText, currentSeq, parentSignal, isRemoteDelegatedTurn } =
    input
  if (deps.isStopped()) return { ok: false, text: 'HostAgentManager 已停止' }

  const meta = deps.ensureMeta(scope)
  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  if (!routeRes.ok) {
    const errEntry = deps.store.appendTranscriptEntry(meta, {
      at: deps.now().toISOString(),
      kind: 'error',
      message: routeRes.reason,
    })
    deps.emit(hostId, scope, { type: 'entry_appended', entry: errEntry })
    deps.emit(hostId, scope, { type: 'error', message: routeRes.reason })
    return { ok: false, text: routeRes.reason }
  }

  const abortController = new AbortController()
  const onParentAbort = (): void => abortController.abort()
  if (parentSignal !== undefined) {
    if (parentSignal.aborted) abortController.abort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  try {
    deps.registerAbort(hostId, abortController)
    deps.setTurnState(hostId, 'running')
    deps.emit(hostId, scope, { type: 'turn_start', origin })

    const board = await deps.buildStateBoard(scope)
    deps.emit(hostId, scope, { type: 'state_board', board })

    const memory = deps.store.readMemory(hostId)
    const digests = deps.store.readArchiveDigests(hostId)
    const transcript = deps.store.readAllTranscript(hostId)
    const compressions = deps.store.readCompressions(hostId)
    const systemPrefix = buildLayer0SystemPrefix({ scope, memory, archiveDigests: digests })
    const boardText = renderLayer2LiveStateBoard({
      board,
      pendingProposals: deps.proposals.list(hostId, 'pending') as HostProposal[],
      crons: deps.listCrons(scope),
    })
    const liveTailMessage = attachLiveBoardToPayload(boardText, payloadText)

    const excludeSeqs = new Set<number>(deps.getPendingSeqs?.(hostId) ?? [])
    excludeSeqs.add(currentSeq)

    const pruned = buildPrunedLlmMessages({
      systemPrefix,
      transcript,
      compressions,
      excludeSeqs,
      liveTailMessage,
      archiveDigestCount: digests.length,
      memoryBytes: Buffer.byteLength(memory, 'utf8'),
      ...(meta.compression.lastCompressedAt !== undefined
        ? { lastCompressedAt: meta.compression.lastCompressedAt }
        : {}),
    })

    const tools = buildHostControlTools(scope, deps.store, deps.buildToolsBackend(), {
      ...(isRemoteDelegatedTurn === true ? { isRemoteDelegatedTurn: true } : {}),
    })
    const loopRes = await runHostAgentLoop({
      hostId,
      scope,
      origin,
      route: routeRes.route,
      systemPrefix,
      initialMessages: pruned.messages,
      tools,
      signal: abortController.signal,
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.streamImpl !== undefined ? { streamImpl: deps.streamImpl } : {}),
      hooks: {
        onTextDelta: delta => deps.emit(hostId, scope, { type: 'text_delta', delta }),
        onToolStart: (callId, name, inputJson) =>
          deps.emit(hostId, scope, { type: 'tool_start', callId, name, inputJson }),
        onToolEnd: (callId, name, outputText, isError) =>
          deps.emit(hostId, scope, {
            type: 'tool_end',
            callId,
            name,
            outputText,
            ...(isError ? { isError: true } : {}),
          }),
      },
    })

    const assistantEntry = deps.store.appendTranscriptEntry(meta, {
      at: deps.now().toISOString(),
      kind: 'assistant',
      text: loopRes.text || (loopRes.aborted ? '（已中止）' : '（已完成）'),
      ...(loopRes.toolCalls.length > 0 ? { toolCalls: loopRes.toolCalls } : {}),
      usage: loopRes.usage,
      origin,
    })
    deps.emit(hostId, scope, { type: 'entry_appended', entry: assistantEntry })

    let finalStats = pruned.stats
    if (pruned.shouldAutoCompress && pruned.suggestedCompressRange !== undefined) {
      const allAfter = deps.store.readAllTranscript(hostId)
      const { startSeq, endSeq } = pruned.suggestedCompressRange
      const autoSummary = buildDeterministicSpanSummary(allAfter, startSeq, endSeq)
      const merged = mergeCompressionSpan(deps.store.readCompressions(hostId), {
        startSeq,
        endSeq,
        summary: autoSummary,
        createdAt: deps.now().toISOString(),
      })
      deps.store.writeCompressions(hostId, merged)
      finalStats = {
        ...finalStats,
        compressedSpans: merged.length,
        lastCompressedAt: deps.now().toISOString(),
      }
    }

    const latestMemory = deps.store.readMemory(hostId)
    const latestCompressions = deps.store.readCompressions(hostId)
    const latestDigests = deps.store.readArchiveDigests(hostId)
    finalStats = {
      ...finalStats,
      memoryBytes: Buffer.byteLength(latestMemory, 'utf8'),
      compressedSpans: latestCompressions.length,
      archiveDigestCount: latestDigests.length,
    }

    const updatedMeta = deps.store.updateMeta(scope, deps.now().toISOString(), cur => ({
      ...cur,
      compression: finalStats,
    }))

    const latestBoard = await deps.buildStateBoard(scope)
    deps.emit(hostId, scope, { type: 'state_board', board: latestBoard })
    deps.emit(hostId, scope, {
      type: 'turn_end',
      usage: loopRes.usage,
      ...(loopRes.aborted ? { aborted: true } : {}),
    })
    deps.setTurnState(hostId, 'idle')
    deps.emit(hostId, scope, {
      type: 'summary_updated',
      summary: await deps.buildSummary(updatedMeta, latestBoard),
    })
    const affectedChatIds = extractAffectedChatIds(loopRes.toolCalls)
    return {
      ok: !loopRes.aborted,
      text: loopRes.text,
      ...(affectedChatIds.length > 0 ? { affectedChatIds } : {}),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const errEntry = deps.store.appendTranscriptEntry(meta, {
      at: deps.now().toISOString(),
      kind: 'error',
      message: message.slice(0, 4000),
    })
    deps.setTurnState(hostId, 'error')
    deps.emit(hostId, scope, { type: 'entry_appended', entry: errEntry })
    deps.emit(hostId, scope, { type: 'error', message: message.slice(0, 4000) })
    deps.emit(hostId, scope, { type: 'turn_end', aborted: abortController.signal.aborted })
    const latestMeta = deps.store.readMeta(hostId) ?? meta
    deps.emit(hostId, scope, {
      type: 'summary_updated',
      summary: await deps.buildSummary(latestMeta),
    })
    return { ok: false, text: message }
  } finally {
    parentSignal?.removeEventListener('abort', onParentAbort)
    deps.clearAbort(hostId, abortController)
    if (deps.getTurnState(hostId) === 'running') {
      deps.setTurnState(hostId, 'idle')
    }
  }
}
