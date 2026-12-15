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

export function scopeKeyOf(deviceId: string, scope: HostAgentScope): string {
  return scope.kind === 'device'
    ? `${deviceId}::device`
    : `${deviceId}::project::${normalizeHostPath(scope.projectPath)}`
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

export function isHostAgentUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('PROTOCOL_UNSUPPORTED') || msg.includes('hostAgent.v1')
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
    pendingProposalsCount: board.pendingProposalsCount,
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
