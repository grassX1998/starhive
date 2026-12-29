import {
  summarizeBotBoardCounts,
  type ChatAttachment,
  type HostAgentDelivery,
  type HostAgentQueueItem,
  type HostAgentReplyContext,
  type HostAgentScope,
  type HostAgentSendResponse,
  type HostAgentStateBoard,
  type HostAgentSummary,
  type HostAgentTranscriptEntry,
  type TaskTriggerRecord,
} from '@starhive/protocol'

import { getPersistentCache } from '../../cache'
import { readCachedHostAgent, writeCachedHostAgent } from '../../chatCore'
import type { UiConnection } from '../../conn/UiConnection'

export interface ActiveToolStatus {
  callId: string
  name: string
  inputJson?: string
  outputText?: string
  done: boolean
  isError?: boolean
  autoHandled?: boolean
  startedAt?: number
  durationMs?: number
}

/** hostAgent.retry.v1：当前轮次的自动重试提示。 */
export interface HostAgentRetryStatus {
  attempt: number
  maxRetries: number
  message: string
}

export function normalizeHostPath(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

export function sameHostScope(a: HostAgentScope, b: HostAgentScope): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'device') return true
  return (
    normalizeHostPath(a.projectPath) ===
    normalizeHostPath((b as { kind: 'project'; projectPath: string }).projectPath)
  )
}

export function scopeKeyOf(deviceId: string, scope: HostAgentScope, botId?: string): string {
  if (botId !== undefined && botId !== '') {
    return `bot:${botId}`
  }
  return scope.kind === 'device'
    ? `host:${deviceId}:device`
    : `host:${deviceId}:project:${normalizeHostPath(scope.projectPath)}`
}

/** 校验快照摘要归属是否与当前 Bot 一致，拦截并自愈跨 Bot 污染缓存。 */
export function isHostAgentSummaryOwnedByBot(
  summary: HostAgentSummary | null | undefined,
  resolvedBotId: string | undefined,
): boolean {
  if (resolvedBotId === undefined || resolvedBotId === '' || summary == null) return true
  return summary.hostId === resolvedBotId
}

export function pickOwnedCachedSnapshot<T extends { summary: HostAgentSummary | null }>(
  snap: T | undefined,
  resolvedBotId: string | undefined,
): { snapshot: T | undefined; stale: boolean } {
  if (snap === undefined) return { snapshot: undefined, stale: false }
  if (isHostAgentSummaryOwnedByBot(snap.summary, resolvedBotId)) return { snapshot: snap, stale: false }
  return { snapshot: undefined, stale: true }
}

export function pickHostAgentSessionView<
  TSnap extends {
    summary: HostAgentSummary | null
    board: HostAgentStateBoard | null
    models: readonly unknown[]
    entries: readonly HostAgentTranscriptEntry[]
    hasMore: boolean
    crons: readonly unknown[]
    recentRuns: readonly unknown[]
    triggers?: readonly TaskTriggerRecord[]
    triggerRecentRuns?: readonly unknown[]
    triggerTaskMeta?: Readonly<Record<string, unknown>>
    memoryDraft: string
    projectMemories: Readonly<Record<string, string>>
    queue?: readonly unknown[]
    queueSupported?: boolean
  },
>(sw: boolean, swr: Partial<TSnap> | undefined, live: TSnap): TSnap {
  if (!sw) return live
  return {
    summary: swr?.summary ?? null,
    board: swr?.board ?? null,
    models: swr?.models ?? [],
    entries: swr?.entries ?? [],
    hasMore: swr?.hasMore ?? false,
    crons: swr?.crons ?? [],
    recentRuns: swr?.recentRuns ?? [],
    triggers: swr?.triggers ?? [],
    triggerRecentRuns: swr?.triggerRecentRuns ?? [],
    triggerTaskMeta: swr?.triggerTaskMeta ?? {},
    memoryDraft: swr?.memoryDraft ?? '',
    projectMemories: swr?.projectMemories ?? {},
    queue: swr?.queue ?? [],
    queueSupported: swr?.queueSupported ?? false,
  } as TSnap
}

export function mergeEntriesBySeq(
  prev: readonly HostAgentTranscriptEntry[],
  incoming: readonly HostAgentTranscriptEntry[],
): HostAgentTranscriptEntry[] {
  if (prev.length === 0) return [...incoming].sort((a, b) => a.seq - b.seq)
  if (incoming.length === 0) return [...prev]
  const bySeq = new Map<number, HostAgentTranscriptEntry>()
  for (const item of prev) bySeq.set(item.seq, item)
  for (const item of incoming) bySeq.set(item.seq, item)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

export const HOST_AGENT_TRANSIENT_RETRY_DELAYS_MS = [800, 2_000, 4_000] as const

const TRANSIENT_ERROR_CODES = new Set([
  'INTERNAL',
  'UNAVAILABLE',
  'TIMEOUT',
  'OFFLINE',
  'DEVICE_OFFLINE',
])

const TRANSIENT_ERROR_PATTERNS = [
  'connection closed',
  'connection is not open',
  'failed to send frame',
  'timed out',
  'timeout',
  'network',
  'offline',
  'unreachable',
  'econnreset',
  'bad gateway',
  'service unavailable',
]

export function isHostAgentUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('PROTOCOL_UNSUPPORTED') || msg.includes('hostAgent.v1')
}

export function isHostAgentTransientError(err: unknown): boolean {
  if (isHostAgentUnsupportedError(err)) return false
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = String((err as { code?: unknown }).code ?? '').toUpperCase()
    if (TRANSIENT_ERROR_CODES.has(code)) return true
  }
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return TRANSIENT_ERROR_PATTERNS.some(pattern => lower.includes(pattern))
}

export function resolveRetryFailedTurnMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  const errCode =
    typeof err === 'object' && err !== null && 'code' in err
      ? (err as { code?: unknown }).code
      : undefined
  return errCode === 'UNSUPPORTED_BY_DEVICE' || msg.includes('UNSUPPORTED_BY_DEVICE')
    ? '设备 broker 版本过旧，不支持重试'
    : msg
}

export function appendLiveToolStart(
  prev: readonly ActiveToolStatus[],
  payload: { callId: string; name: string; inputJson?: string; autoHandled?: boolean },
): ActiveToolStatus[] {
  return [
    ...prev,
    {
      callId: payload.callId,
      name: payload.name,
      ...(payload.inputJson !== undefined ? { inputJson: payload.inputJson } : {}),
      done: false,
      startedAt: Date.now(),
      ...(payload.autoHandled === true ? { autoHandled: true } : {}),
    },
  ]
}

export function mergeEntriesAfterEpoch(
  prev: readonly HostAgentTranscriptEntry[],
  incoming: readonly HostAgentTranscriptEntry[],
  serverStartSeq: number,
  epochAdvanced: boolean,
): HostAgentTranscriptEntry[] {
  const validIncoming = incoming.filter(item => item.seq > serverStartSeq)
  if (epochAdvanced) return validIncoming
  const validPrev = prev.filter(item => item.seq > serverStartSeq)
  return mergeEntriesBySeq(validPrev, validIncoming)
}

export function markLiveToolEnded(
  prev: readonly ActiveToolStatus[],
  payload: { callId: string; outputText?: string; isError?: boolean; autoHandled?: boolean },
): ActiveToolStatus[] {
  return prev.map(t =>
    t.callId === payload.callId
      ? {
          ...t,
          done: true,
          ...(payload.outputText !== undefined ? { outputText: payload.outputText } : {}),
          ...(t.startedAt !== undefined ? { durationMs: Math.max(0, Date.now() - t.startedAt) } : {}),
          ...(payload.isError ? { isError: true } : {}),
          ...(payload.autoHandled === true ? { autoHandled: true } : {}),
        }
      : t,
  )
}

export function applyBoardToSummary(
  prev: HostAgentSummary | null,
  board: HostAgentStateBoard,
): HostAgentSummary | null {
  if (prev === null) return prev
  return {
    ...prev,
    ...summarizeBotBoardCounts({
      tasks: board.activeTasks,
      decisions: board.pendingDecisions,
      confirmations: board.pendingTaskConfirmations ?? [],
    }),
    enabledCronsCount: board.enabledCronsCount,
  }
}

export function applyCancelledTriggers(
  prev: readonly TaskTriggerRecord[],
  cancelledIds: readonly string[],
  reason?: string,
  nowIso = new Date().toISOString(),
): TaskTriggerRecord[] {
  const cancelledSet = new Set(cancelledIds)
  return prev.map(item =>
    cancelledSet.has(item.id)
      ? {
          ...item,
          status: 'cancelled' as const,
          updatedAt: nowIso,
          ...(reason !== undefined ? { cancelReason: reason } : {}),
        }
      : item,
  )
}

export interface HostAgentSendReceiptInput {
  connection: UiConnection | null
  scopeKey: string
  resolvedBotId?: string
  text: string
  attachments?: readonly ChatAttachment[]
  replyTo?: HostAgentReplyContext
  delivery?: HostAgentDelivery
  clientMessageId?: string
  res: HostAgentSendResponse
  nowIso?: string
}

export interface HostAgentSendReceiptResult {
  entry?: HostAgentTranscriptEntry
  queueItem?: HostAgentQueueItem
}

function buildQueueItemPreview(text: string, attachments?: readonly ChatAttachment[]): string {
  const trimmed = text.trim()
  if (trimmed.length > 0) return trimmed.slice(0, 500)
  const count = attachments?.length ?? 0
  return count > 0 ? `[附件 ×${count}]` : ''
}

export function upsertHostAgentQueueItem(
  prev: readonly HostAgentQueueItem[],
  item: HostAgentQueueItem,
): HostAgentQueueItem[] {
  const idx = prev.findIndex(existing => existing.clientMessageId === item.clientMessageId)
  if (idx === -1) return [...prev, item]
  const next = [...prev]
  next[idx] = item
  return next
}

/**
 * 将 `hostAgent.send` 服务端回执（acceptedSeq / queued / steered）直接落入目标 scopeKey 的
 * 内存 SWR 与 IndexedDB，抗“发完立即切 Bot 卸载断订阅”导致的缓存丢消息。
 */
export function recordHostAgentSendReceipt(
  input: HostAgentSendReceiptInput,
): HostAgentSendReceiptResult {
  const { connection, scopeKey, resolvedBotId, text, attachments, replyTo, delivery, res } = input
  if (res == null) return {}
  const at = input.nowIso ?? new Date().toISOString()

  let entry: HostAgentTranscriptEntry | undefined
  if (typeof res.acceptedSeq === 'number' && Number.isFinite(res.acceptedSeq) && res.acceptedSeq > 0) {
    entry = {
      seq: res.acceptedSeq,
      kind: 'user',
      text,
      at,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments: [...attachments] } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}),
    }
  }

  let queueItem: HostAgentQueueItem | undefined
  if (res.outcome === 'queued' || res.outcome === 'steered') {
    const cmId = res.clientMessageId ?? input.clientMessageId
    if (cmId !== undefined && cmId.length > 0) {
      const effectiveDelivery = res.outcome === 'steered' ? 'steer' : (delivery ?? 'queue')
      queueItem = {
        clientMessageId: cmId,
        preview: buildQueueItemPreview(text, attachments),
        delivery: effectiveDelivery,
        state: 'queued',
        version: 1,
        actions: effectiveDelivery === 'steer' ? ['cancel', 'replace'] : ['cancel', 'steer', 'replace'],
      }
    }
  }

  if (entry === undefined && queueItem === undefined) return {}

  const owned = pickOwnedCachedSnapshot(readCachedHostAgent(connection, scopeKey), resolvedBotId).snapshot
  const nextEntries =
    entry !== undefined ? mergeEntriesBySeq(owned?.entries ?? [], [entry]) : (owned?.entries ?? [])
  const nextQueue =
    queueItem !== undefined ? upsertHostAgentQueueItem(owned?.queue ?? [], queueItem) : (owned?.queue ?? [])
  const nextQueueSupported = queueItem !== undefined ? true : (owned?.queueSupported ?? false)
  const nextSummary =
    owned?.summary != null && entry !== undefined
      ? { ...owned.summary, lastSeq: Math.max(owned.summary.lastSeq, entry.seq) }
      : (owned?.summary ?? null)

  if (nextSummary !== null || nextEntries.length > 0) {
    writeCachedHostAgent(connection, scopeKey, {
      summary: nextSummary,
      board: owned?.board ?? null,
      models: owned?.models ?? [],
      entries: nextEntries,
      hasMore: owned?.hasMore ?? false,
      crons: owned?.crons ?? [],
      recentRuns: owned?.recentRuns ?? [],
      ...(owned?.triggers !== undefined ? { triggers: owned.triggers } : {}),
      ...(owned?.triggerRecentRuns !== undefined ? { triggerRecentRuns: owned.triggerRecentRuns } : {}),
      ...(owned?.triggerTaskMeta !== undefined ? { triggerTaskMeta: owned.triggerTaskMeta } : {}),
      memoryDraft: owned?.memoryDraft ?? '',
      projectMemories: owned?.projectMemories ?? {},
      queue: nextQueue,
      queueSupported: nextQueueSupported,
    })
    void getPersistentCache().writeHostAgentSnapshot(scopeKey, {
      summary: nextSummary,
      board: owned?.board ?? null,
      crons: owned?.crons ?? [],
      recentRuns: owned?.recentRuns ?? [],
      models: owned?.models ?? [],
      entries: nextEntries,
      hasMore: owned?.hasMore ?? false,
      queue: nextQueue,
      queueSupported: nextQueueSupported,
    })
  }

  return {
    ...(entry !== undefined ? { entry } : {}),
    ...(queueItem !== undefined ? { queueItem } : {}),
  }
}
