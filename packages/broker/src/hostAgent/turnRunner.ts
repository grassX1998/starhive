import type {
  ChatAttachment,
  CronJob,
  HostAgentModelSelection,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostAgentTurnState,
  HostProposal,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { loadHostImageBlocks } from './attachments.js'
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
import type { HostTaskBridge } from './taskBridge.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import type { HostTurnOrigin, LlmStreamRequest, LlmStreamResponse } from './types.js'

export interface ExecuteHostTurnDeps {
  store: HostAgentStore
  proposals: ProposalStore
  taskBridge: HostTaskBridge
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

export async function executeHostTurn(
  deps: ExecuteHostTurnDeps,
  input: {
    hostId: string
    scope: HostAgentScope
    origin: HostTurnOrigin
    payloadText: string
    attachments?: readonly ChatAttachment[]
    currentSeq: number
    parentSignal?: AbortSignal
  },
): Promise<{ ok: boolean; text: string }> {
  const { hostId, scope, origin, payloadText, attachments, currentSeq, parentSignal } = input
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

    const board = await deps.taskBridge.buildStateBoard(scope)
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
    const { blocks: liveTailImages, missingNotes } = await loadHostImageBlocks(attachments)
    const effectivePayload = [
      payloadText.trim(),
      ...missingNotes,
      payloadText.trim().length === 0 && liveTailImages.length > 0
        ? '（请结合附带图片分析并答复）'
        : '',
    ]
      .filter(Boolean)
      .join('\n')
    const liveTailMessage = attachLiveBoardToPayload(boardText, effectivePayload)

    const excludeSeqs = new Set<number>(deps.getPendingSeqs?.(hostId) ?? [])
    excludeSeqs.add(currentSeq)

    const pruned = buildPrunedLlmMessages({
      systemPrefix,
      transcript,
      compressions,
      excludeSeqs,
      liveTailMessage,
      ...(liveTailImages.length > 0 ? { liveTailImages } : {}),
      archiveDigestCount: digests.length,
      memoryBytes: Buffer.byteLength(memory, 'utf8'),
      ...(meta.compression.lastCompressedAt !== undefined
        ? { lastCompressedAt: meta.compression.lastCompressedAt }
        : {}),
    })

    const tools = buildHostControlTools(scope, deps.store, deps.buildToolsBackend())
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
        onReasoningDelta: delta => deps.emit(hostId, scope, { type: 'reasoning_delta', delta }),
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
      ...(loopRes.reasoning !== undefined && loopRes.reasoning.length > 0
        ? { reasoning: loopRes.reasoning }
        : {}),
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

    const latestBoard = await deps.taskBridge.buildStateBoard(scope)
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
    return { ok: !loopRes.aborted, text: loopRes.text }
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
