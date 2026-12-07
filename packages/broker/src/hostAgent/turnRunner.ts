import type {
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
import {
  buildPrunedLlmMessages,
  computeContextBudgets,
  mergeCompressionSpan,
} from './contextPruner.js'
import type { HostLlmFetch } from './llmClient.js'
import { runHostAgentLoop } from './loop.js'
import type { ProposalStore } from './proposalStore.js'
import { findUncoveredSeqRanges, summarizeSpanWithLlm } from './spanSummarizer.js'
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
    currentSeq: number
    parentSignal?: AbortSignal
  },
): Promise<{ ok: boolean; text: string }> {
  const { hostId, scope, origin, payloadText, currentSeq, parentSignal } = input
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
    const liveTailMessage = attachLiveBoardToPayload(boardText, payloadText)

    const excludeSeqs = new Set<number>(deps.getPendingSeqs?.(hostId) ?? [])
    excludeSeqs.add(currentSeq)

    const tools = buildHostControlTools(scope, deps.store, deps.buildToolsBackend())
    const exposedToolSchemas = tools
      .filter(tool => origin === 'user' || (tool.resultKind !== 'mutation' && tool.allowInEventTurn))
      .map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }))
    const { softBudgetTokens, hardBudgetTokens } = computeContextBudgets(
      routeRes.route.contextWindow,
    )

    const pruned = buildPrunedLlmMessages({
      systemPrefix,
      transcript,
      compressions,
      excludeSeqs,
      liveTailMessage,
      tools: exposedToolSchemas,
      softBudgetTokens,
      hardBudgetTokens,
      archiveDigestCount: digests.length,
      memoryBytes: Buffer.byteLength(memory, 'utf8'),
      ...(meta.compression.lastCompressedAt !== undefined
        ? { lastCompressedAt: meta.compression.lastCompressedAt }
        : {}),
    })

    const loopRes = await runHostAgentLoop({
      hostId,
      scope,
      origin,
      route: routeRes.route,
      systemPrefix,
      initialMessages: pruned.messages,
      tools,
      currentTurnSeq: currentSeq,
      hardBudgetTokens,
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

    const manualCompressed = loopRes.toolCalls.some(
      call => call.name === 'compress_history' && !call.isError,
    )
    let lastCompressedAt = manualCompressed
      ? deps.now().toISOString()
      : meta.compression.lastCompressedAt
    let didCompress = manualCompressed

    if (
      !manualCompressed &&
      !loopRes.aborted &&
      pruned.shouldAutoCompress &&
      pruned.suggestedCompressRange !== undefined
    ) {
      const allAfter = deps.store.readAllTranscript(hostId)
      const currentSpans = deps.store.readCompressions(hostId)
      const { startSeq, endSeq } = pruned.suggestedCompressRange
      const uncovered = findUncoveredSeqRanges(allAfter, currentSpans, endSeq, startSeq)
      if (uncovered.length > 0) {
        let merged = currentSpans
        const compressedAt = deps.now().toISOString()
        for (const range of uncovered) {
          const { summary } = await summarizeSpanWithLlm({
            entries: allAfter,
            startSeq: range.startSeq,
            endSeq: range.endSeq,
            route: routeRes.route,
            signal: abortController.signal,
            ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
            ...(deps.streamImpl !== undefined ? { streamImpl: deps.streamImpl } : {}),
          })
          merged = mergeCompressionSpan(merged, {
            startSeq: range.startSeq,
            endSeq: range.endSeq,
            summary,
            createdAt: compressedAt,
          })
        }
        deps.store.writeCompressions(hostId, merged)
        lastCompressedAt = compressedAt
        didCompress = true
      }
    }

    const latestBoard = await deps.taskBridge.buildStateBoard(scope)
    const latestMemory = deps.store.readMemory(hostId)
    const latestCompressions = deps.store.readCompressions(hostId)
    const latestDigests = deps.store.readArchiveDigests(hostId)
    const memoryChanged = latestMemory !== memory

    let finalStats = pruned.stats
    if (didCompress || memoryChanged) {
      const latestTranscript = deps.store.readAllTranscript(hostId)
      const latestSystemPrefix = buildLayer0SystemPrefix({
        scope,
        memory: latestMemory,
        archiveDigests: latestDigests,
      })
      const latestBoardText = renderLayer2LiveStateBoard({
        board: latestBoard,
        pendingProposals: deps.proposals.list(hostId, 'pending') as HostProposal[],
        crons: deps.listCrons(scope),
      })
      const recomputed = buildPrunedLlmMessages({
        systemPrefix: latestSystemPrefix,
        transcript: latestTranscript,
        compressions: latestCompressions,
        liveTailMessage: latestBoardText,
        tools: exposedToolSchemas,
        softBudgetTokens,
        hardBudgetTokens,
        archiveDigestCount: latestDigests.length,
        memoryBytes: Buffer.byteLength(latestMemory, 'utf8'),
        ...(lastCompressedAt !== undefined ? { lastCompressedAt } : {}),
      })
      finalStats = recomputed.stats
    } else {
      finalStats = {
        ...finalStats,
        memoryBytes: Buffer.byteLength(latestMemory, 'utf8'),
        compressedSpans: latestCompressions.length,
        archiveDigestCount: latestDigests.length,
        ...(lastCompressedAt !== undefined ? { lastCompressedAt } : {}),
      }
    }

    const updatedMeta = deps.store.updateMeta(scope, deps.now().toISOString(), cur => ({
      ...cur,
      compression: finalStats,
    }))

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

export interface ExecuteHostCompressDeps {
  store: HostAgentStore
  proposals: ProposalStore
  taskBridge: HostTaskBridge
  now: () => Date
  resolveLlmRoute: ExecuteHostTurnDeps['resolveLlmRoute']
  listCrons: ExecuteHostTurnDeps['listCrons']
  buildToolsBackend: ExecuteHostTurnDeps['buildToolsBackend']
  buildSummary: ExecuteHostTurnDeps['buildSummary']
  emit: ExecuteHostTurnDeps['emit']
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}

/**
 * 手动立即压缩：仅压缩尚未被 compressions.json 覆盖的区间（不重头覆盖已有高质量分段），
 * 优先使用 LLM 语义摘要（失败/超时降级到确定性摘要），并基于动态水位与 tools Schema 重算统计。
 */
export async function executeHostCompressNow(
  deps: ExecuteHostCompressDeps,
  meta: HostAgentMetaRecord,
): Promise<{ hostId: string; compression: HostAgentMetaRecord['compression'] }> {
  const entries = deps.store.readAllTranscript(meta.hostId)
  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  const route = routeRes.ok ? routeRes.route : undefined
  const nowIso = deps.now().toISOString()

  let lastCompressedAt = meta.compression.lastCompressedAt
  if (entries.length > 4) {
    const endIdx = Math.max(0, entries.length - 5)
    const targetEndSeq = entries[endIdx]!.seq
    const existingSpans = deps.store.readCompressions(meta.hostId)
    const uncovered = findUncoveredSeqRanges(entries, existingSpans, targetEndSeq)
    if (uncovered.length > 0) {
      let merged = existingSpans
      for (const range of uncovered) {
        const { summary } = await summarizeSpanWithLlm({
          entries,
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          ...(route !== undefined ? { route } : {}),
          ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.streamImpl !== undefined ? { streamImpl: deps.streamImpl } : {}),
        })
        merged = mergeCompressionSpan(merged, {
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          summary,
          createdAt: nowIso,
        })
      }
      deps.store.writeCompressions(meta.hostId, merged)
      lastCompressedAt = nowIso
    }
  }

  const board = await deps.taskBridge.buildStateBoard(meta.scope)
  const memory = deps.store.readMemory(meta.hostId)
  const digests = deps.store.readArchiveDigests(meta.hostId)
  const toolSchemas = buildHostControlTools(meta.scope, deps.store, deps.buildToolsBackend()).map(
    tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }),
  )
  const { softBudgetTokens, hardBudgetTokens } = computeContextBudgets(route?.contextWindow)
  const pruned = buildPrunedLlmMessages({
    systemPrefix: buildLayer0SystemPrefix({ scope: meta.scope, memory, archiveDigests: digests }),
    transcript: entries,
    compressions: deps.store.readCompressions(meta.hostId),
    liveTailMessage: renderLayer2LiveStateBoard({
      board,
      pendingProposals: deps.proposals.list(meta.hostId, 'pending') as HostProposal[],
      crons: deps.listCrons(meta.scope),
    }),
    tools: toolSchemas,
    softBudgetTokens,
    hardBudgetTokens,
    archiveDigestCount: digests.length,
    memoryBytes: Buffer.byteLength(memory, 'utf8'),
    ...(lastCompressedAt !== undefined ? { lastCompressedAt } : {}),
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
