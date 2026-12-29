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
import { deleteCachedHostAgent, readCachedHostAgent, writeCachedHostAgent } from '../../chatCore'
import type { CachedHostAgentSnapshot } from '../../chatCore/types'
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

/** 校验消息条目序列是否严格单调连续、高于 contextStartSeq 且不超过权威上界 maxSeq。 */
export function isHostAgentEntriesHealthy(
  entries: readonly HostAgentTranscriptEntry[],
  opts?: { maxSeq?: number; contextStartSeq?: number },
): boolean {
  if (entries.length === 0) return true
  const maxSeq = opts?.maxSeq
  const contextStartSeq = opts?.contextStartSeq ?? 0
  let prevSeq: number | null = null
  for (const item of entries) {
    const seq = item.seq
    if (!Number.isInteger(seq) || seq <= 0) return false
    if (seq <= contextStartSeq) return false
    if (maxSeq !== undefined && Number.isFinite(maxSeq) && seq > maxSeq) return false
    if (prevSeq !== null && seq !== prevSeq + 1) return false
    prevSeq = seq
  }
  return true
}

/** 综合校验快照的 Bot 归属（ownerBotId + summary.hostId）与消息序列健康度。 */
export function isHostAgentSnapshotOwnedByBot(
  snap: {
    ownerBotId?: string | undefined
    summary: HostAgentSummary | null
    entries: readonly HostAgentTranscriptEntry[]
    contextStartSeq?: number | undefined
  },
  resolvedBotId: string | undefined,
): boolean {
  if (resolvedBotId !== undefined && resolvedBotId !== '') {
    if (snap.ownerBotId !== resolvedBotId) return false
    if (snap.summary === null || snap.summary.hostId !== resolvedBotId) return false
  } else {
    if (snap.ownerBotId !== undefined) return false
    if (snap.entries.length > 0 && snap.summary === null) return false
  }
  const maxSeq = snap.summary?.lastSeq
  const contextStartSeq = snap.summary?.contextStartSeq ?? snap.contextStartSeq ?? 0
  return isHostAgentEntriesHealthy(snap.entries, {
    ...(maxSeq !== undefined ? { maxSeq } : {}),
    contextStartSeq,
  })
}

export function pickOwnedCachedSnapshot<
  T extends {
    ownerBotId?: string | undefined
    summary: HostAgentSummary | null
    entries: readonly HostAgentTranscriptEntry[]
    contextStartSeq?: number | undefined
  },
>(
  snap: T | undefined,
  resolvedBotId: string | undefined,
): { snapshot: T | undefined; stale: boolean } {
  if (snap === undefined) return { snapshot: undefined, stale: false }
  if (isHostAgentSnapshotOwnedByBot(snap, resolvedBotId)) return { snapshot: snap, stale: false }
  return { snapshot: undefined, stale: true }
}

/** 判断实时 entry_appended 是否可连续合入当前窗口（幂等重复或紧接尾 seq），跳号返回 'gap'。 */
export function canAppendEntryContiguously(
  entries: readonly HostAgentTranscriptEntry[],
  entry: HostAgentTranscriptEntry,
  contextStartSeq: number,
  summaryLastSeq?: number,
): 'append' | 'gap' | 'ignore' {
  if (!Number.isInteger(entry.seq) || entry.seq <= contextStartSeq) return 'ignore'
  if (entries.length === 0) {
    const baseSeq = Math.max(contextStartSeq, summaryLastSeq ?? 0)
    return entry.seq === baseSeq + 1 ? 'append' : 'gap'
  }
  const firstSeq = entries[0]!.seq
  const lastSeq = entries[entries.length - 1]!.seq
  if (entry.seq < firstSeq) return 'ignore'
  if (entry.seq <= lastSeq) return 'append'
  return entry.seq === lastSeq + 1 ? 'append' : 'gap'
}

/** 校验 subscribe 响应与本地窗口合并后的连续性与上界一致性，异常时指示触发全量尾页自愈。 */
export function evaluateSubscribeSyncHealth(
  prev: readonly HostAgentTranscriptEntry[],
  incoming: readonly HostAgentTranscriptEntry[],
  summary: HostAgentSummary,
  fromSeq: number | undefined,
  hasMore: boolean,
): { needsFullHeal: boolean; entries: HostAgentTranscriptEntry[] } {
  const serverStartSeq = summary.contextStartSeq ?? 0
  const serverLastSeq = summary.lastSeq
  if (fromSeq === undefined) {
    const valid = incoming
      .filter(item => item.seq > serverStartSeq)
      .sort((a, b) => a.seq - b.seq)
    return { needsFullHeal: false, entries: valid }
  }
  const hasOvershootPrev = prev.some(item => item.seq > serverLastSeq)
  if (hasOvershootPrev || hasMore) {
    return { needsFullHeal: true, entries: [] }
  }
  const merged = mergeEntriesAfterEpoch(prev, incoming, serverStartSeq, false)
  if (!isHostAgentEntriesHealthy(merged, { maxSeq: serverLastSeq, contextStartSeq: serverStartSeq })) {
    return { needsFullHeal: true, entries: [] }
  }
  if (serverLastSeq > serverStartSeq) {
    const tailSeq = merged[merged.length - 1]?.seq
    if (tailSeq === undefined || tailSeq < serverLastSeq) {
      return { needsFullHeal: true, entries: [] }
    }
  }
  return { needsFullHeal: false, entries: merged }
}

/** 同时清空指定作用域的内存 SWR 与 IndexedDB 持久化快照。 */
export function purgeHostAgentScopeCache(connection: UiConnection | null, scopeKey: string): void {
  deleteCachedHostAgent(connection, scopeKey)
  void getPersistentCache().deleteHostAgentSnapshot(scopeKey)
}

/** 经归属与序列健康度门禁校验后，同步写入内存 SWR 与防抖 IndexedDB（不落盘瞬态 queue）。 */
export function persistHostAgentScopeSnapshot(
  connection: UiConnection | null,
  scopeKey: string,
  resolvedBotId: string | undefined,
  snap: Omit<CachedHostAgentSnapshot, 'updatedAt' | 'ownerBotId'>,
): boolean {
  if (snap.summary === null && snap.entries.length === 0) return false
  const ownerPayload =
    resolvedBotId !== undefined && resolvedBotId !== '' ? { ownerBotId: resolvedBotId } : {}
  if (
    !isHostAgentSnapshotOwnedByBot(
      {
        ...ownerPayload,
        summary: snap.summary,
        entries: snap.entries,
        contextStartSeq: snap.summary?.contextStartSeq ?? 0,
      },
      resolvedBotId,
    )
  ) {
    return false
  }
  writeCachedHostAgent(connection, scopeKey, { ...ownerPayload, ...snap })
  getPersistentCache().scheduleWriteHostAgentSnapshot(scopeKey, {
    ...ownerPayload,
    summary: snap.summary,
    board: snap.board,
    models: snap.models,
    entries: snap.entries,
    hasMore: snap.hasMore,
    queueSupported: snap.queueSupported,
  })
  return true
}

export function pickHostAgentSessionView<
  TSnap extends {
    summary: HostAgentSummary | null
    board: HostAgentStateBoard | null
    models: readonly unknown[]
    entries: readonly HostAgentTranscriptEntry[]
    hasMore: boolean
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
  needsReload?: boolean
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
  if (owned === undefined || owned.summary === null) {
    return {
      ...(queueItem !== undefined ? { queueItem } : {}),
      ...(entry !== undefined ? { needsReload: true } : {}),
    }
  }

  const ownedCtxStart = owned.summary.contextStartSeq ?? 0
  const ownedLastSeq =
    owned.entries.length > 0
      ? owned.entries[owned.entries.length - 1]!.seq
      : Math.max(owned.summary.lastSeq, ownedCtxStart)
  const appendableEntry =
    entry !== undefined && entry.seq > ownedCtxStart && entry.seq === ownedLastSeq + 1
      ? entry
      : undefined
  const needsReload = entry !== undefined && entry.seq > ownedLastSeq + 1

  const nextEntries =
    appendableEntry !== undefined ? mergeEntriesBySeq(owned.entries, [appendableEntry]) : owned.entries
  const nextQueue =
    queueItem !== undefined ? upsertHostAgentQueueItem(owned.queue, queueItem) : owned.queue
  const nextQueueSupported = queueItem !== undefined ? true : owned.queueSupported
  const nextSummary =
    appendableEntry !== undefined
      ? { ...owned.summary, lastSeq: Math.max(owned.summary.lastSeq, appendableEntry.seq) }
      : owned.summary

  const ownerPayload =
    resolvedBotId !== undefined && resolvedBotId !== '' ? { ownerBotId: resolvedBotId } : {}
  const healthy = isHostAgentSnapshotOwnedByBot(
    { ...ownerPayload, summary: nextSummary, entries: nextEntries, contextStartSeq: ownedCtxStart },
    resolvedBotId,
  )

  if (healthy) {
    writeCachedHostAgent(connection, scopeKey, {
      ...ownerPayload,
      summary: nextSummary,
      board: owned.board,
      models: owned.models,
      entries: nextEntries,
      hasMore: owned.hasMore,
      ...(owned.triggers !== undefined ? { triggers: owned.triggers } : {}),
      ...(owned.triggerRecentRuns !== undefined ? { triggerRecentRuns: owned.triggerRecentRuns } : {}),
      ...(owned.triggerTaskMeta !== undefined ? { triggerTaskMeta: owned.triggerTaskMeta } : {}),
      memoryDraft: owned.memoryDraft,
      projectMemories: owned.projectMemories,
      queue: nextQueue,
      queueSupported: nextQueueSupported,
    })
    if (appendableEntry !== undefined || nextQueueSupported !== owned.queueSupported) {
      void getPersistentCache().writeHostAgentSnapshot(scopeKey, {
        ...ownerPayload,
        summary: nextSummary,
        board: owned.board,
        models: owned.models,
        entries: nextEntries,
        hasMore: owned.hasMore,
        queueSupported: nextQueueSupported,
      })
    }
  }

  return {
    ...(appendableEntry !== undefined ? { entry: appendableEntry } : {}),
    ...(queueItem !== undefined ? { queueItem } : {}),
    ...(needsReload ? { needsReload: true } : {}),
  }
}
