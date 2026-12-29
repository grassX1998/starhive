import {
  summarizeBotBoardCounts,
  type HostAgentScope,
  type HostAgentStateBoard,
  type HostAgentSummary,
  type HostAgentTranscriptEntry,
  type TaskTriggerRecord,
} from '@starhive/protocol'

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
