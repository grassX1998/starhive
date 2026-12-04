import type {
  CronJob,
  HostAgentCompressResponse,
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
import type {
  HostPendingTurnRecord,
  HostTurnCheckpoint,
  HostTurnInterruptReason,
} from './checkpointStore.js'
import {
  buildDeterministicSpanSummary,
  buildPrunedLlmMessages,
  mergeCompressionSpan,
} from './contextPruner.js'
import type { HostLlmFetch } from './llmClient.js'
import { runHostAgentLoop } from './loop.js'
import type { ProposalStore } from './proposalStore.js'
import { buildRecoveryTailPayload } from './recovery.js'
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
  isDraining?: () => boolean
  getShutdownInterruptReason?: () => HostTurnInterruptReason | null
  saveCheckpoint?: (checkpoint: HostTurnCheckpoint) => void
  clearCheckpoint?: (hostId: string, currentSeq: number) => void
  deferPendingTurn?: (record: HostPendingTurnRecord) => void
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

function mergeToolCalls(
  prior: readonly HostAgentToolCallInfo[],
  next: readonly HostAgentToolCallInfo[],
): HostAgentToolCallInfo[] {
  if (prior.length === 0) return [...next]
  if (next.length === 0) return [...prior]
  return [...prior, ...next]
}

function mergePartialText(prior: string, next: string): string {
  const a = prior.trim()
  const b = next.trim()
  if (a.length === 0) return b
  if (b.length === 0) return a
  return `${a}\n\n${b}`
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
    resumeFrom?: HostTurnCheckpoint
  },
): Promise<{ ok: boolean; text: string }> {
  const { hostId, scope, origin, payloadText, currentSeq, parentSignal, resumeFrom } = input
  if (deps.isStopped()) return { ok: false, text: 'HostAgentManager 已停止' }
  if (deps.isDraining?.() === true && parentSignal === undefined) {
    deps.deferPendingTurn?.({
      hostId,
      scope,
      origin,
      currentSeq,
      payloadText,
      enqueuedAt: deps.now().toISOString(),
    })
    return { ok: false, text: 'Broker 正在重启/更新，消息已持久化并将在重启后自动执行' }
  }

  const meta = deps.ensureMeta(scope)
  const routeRes = deps.resolveLlmRoute(meta.modelSelection)
  if (!routeRes.ok) {
    const errEntry = deps.store.appendTranscriptEntry(meta, {
      at: deps.now().toISOString(),
      kind: 'error',
      message: routeRes.reason,
    })
    deps.clearCheckpoint?.(hostId, currentSeq)
    deps.emit(hostId, scope, { type: 'entry_appended', entry: errEntry })
    deps.emit(hostId, scope, { type: 'error', message: routeRes.reason })
    return { ok: false, text: routeRes.reason }
  }

  const startedAt = resumeFrom?.startedAt ?? deps.now().toISOString()
  const resumeAttempt = resumeFrom?.resumeAttempt ?? 0
  const priorSteps = resumeFrom?.stepsCompleted ?? 0
  const priorPartialText = resumeFrom?.partialText ?? ''
  const priorToolCalls = resumeFrom?.toolCalls ?? []
  const priorMutation = resumeFrom?.hasExecutedMutation ?? false

  let latestSteps = priorSteps
  let latestPartialText = priorPartialText
  let latestToolCalls: HostAgentToolCallInfo[] = [...priorToolCalls]
  let latestMutation = priorMutation

  const persistCheckpoint = (reason: HostTurnInterruptReason): void => {
    deps.saveCheckpoint?.({
      hostId,
      scope,
      origin,
      currentSeq,
      payloadText,
      startedAt,
      interruptedAt: deps.now().toISOString(),
      reason,
      stepsCompleted: latestSteps,
      partialText: latestPartialText,
      toolCalls: latestToolCalls,
      hasExecutedMutation: latestMutation,
      resumeAttempt,
    })
  }

  const abortController = new AbortController()
  const onParentAbort = (): void => abortController.abort()
  if (parentSignal !== undefined) {
    if (parentSignal.aborted) abortController.abort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  const handleShutdownInterrupt = async (
    reason: HostTurnInterruptReason,
    usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number },
  ): Promise<{ ok: boolean; text: string }> => {
    persistCheckpoint(reason)
    deps.setTurnState(hostId, 'idle')
    deps.emit(hostId, scope, {
      type: 'turn_end',
      ...(usage !== undefined ? { usage } : {}),
      aborted: true,
    })
    const latestMeta = deps.store.readMeta(hostId) ?? meta
    deps.emit(hostId, scope, {
      type: 'summary_updated',
      summary: await deps.buildSummary(latestMeta).catch(() => ({
        hostId: latestMeta.hostId,
        scope: latestMeta.scope,
        title: latestMeta.title,
        turnState: 'idle' as const,
        modelSelection: latestMeta.modelSelection,
        activeTasksCount: 0,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
        compression: latestMeta.compression,
        lastSeq: latestMeta.lastSeq,
        updatedAt: latestMeta.updatedAt,
      })),
    })
    return { ok: false, text: 'Broker 正在重启/更新，当前任务已保存断点并将在重启后自动续跑' }
  }

  try {
    deps.registerAbort(hostId, abortController)
    deps.setTurnState(hostId, 'running')
    persistCheckpoint('unexpected_exit')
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
    const effectivePayload =
      resumeFrom !== undefined ? buildRecoveryTailPayload(payloadText, resumeFrom) : payloadText
    const liveTailMessage = attachLiveBoardToPayload(boardText, effectivePayload)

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
      ...(priorMutation ? { disallowMutationTools: true } : {}),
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
        onSnapshot: snap => {
          latestSteps = priorSteps + snap.stepsCompleted
          latestPartialText = mergePartialText(priorPartialText, snap.partialText)
          latestToolCalls = mergeToolCalls(priorToolCalls, snap.toolCalls)
          latestMutation = priorMutation || snap.hasExecutedMutation
          persistCheckpoint(deps.getShutdownInterruptReason?.() ?? 'unexpected_exit')
        },
      },
    })

    latestSteps = priorSteps + loopRes.steps
    latestPartialText = mergePartialText(priorPartialText, loopRes.text)
    latestToolCalls = mergeToolCalls(priorToolCalls, loopRes.toolCalls)
    latestMutation = priorMutation || loopRes.hasExecutedMutation

    const shutdownReason = deps.getShutdownInterruptReason?.() ?? null
    if (loopRes.aborted && shutdownReason !== null) {
      return await handleShutdownInterrupt(shutdownReason, loopRes.usage)
    }

    const finalToolCalls = latestToolCalls
    const assistantEntry = deps.store.appendTranscriptEntry(meta, {
      at: deps.now().toISOString(),
      kind: 'assistant',
      text: loopRes.text || (loopRes.aborted ? '（已中止）' : '（已完成）'),
      ...(finalToolCalls.length > 0 ? { toolCalls: finalToolCalls } : {}),
      usage: loopRes.usage,
      origin,
    })
    deps.clearCheckpoint?.(hostId, currentSeq)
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
    const shutdownReason = deps.getShutdownInterruptReason?.() ?? null
    if (shutdownReason !== null) {
      return await handleShutdownInterrupt(shutdownReason)
    }
    const message = error instanceof Error ? error.message : String(error)
    const errEntry = deps.store.appendTranscriptEntry(meta, {
      at: deps.now().toISOString(),
      kind: 'error',
      message: message.slice(0, 4000),
    })
    deps.clearCheckpoint?.(hostId, currentSeq)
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

export async function executeHostCompress(
  deps: Pick<
    ExecuteHostTurnDeps,
    'store' | 'proposals' | 'taskBridge' | 'now' | 'listCrons' | 'buildSummary' | 'emit'
  >,
  meta: HostAgentMetaRecord,
): Promise<HostAgentCompressResponse> {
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
  const board = await deps.taskBridge.buildStateBoard(meta.scope)
  const memory = deps.store.readMemory(meta.hostId)
  const digests = deps.store.readArchiveDigests(meta.hostId)
  const pruned = buildPrunedLlmMessages({
    systemPrefix: buildLayer0SystemPrefix({ scope: meta.scope, memory, archiveDigests: digests }),
    transcript: entries,
    compressions: deps.store.readCompressions(meta.hostId),
    liveTailMessage: renderLayer2LiveStateBoard({
      board,
      pendingProposals: deps.proposals.list(meta.hostId, 'pending') as HostProposal[],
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
