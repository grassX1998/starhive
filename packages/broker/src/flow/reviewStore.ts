import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  sessionReviewSuggestionSchema,
  type SessionReviewSuggestion,
  type SessionReviewSuggestionStatus,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'

const MAX_STORED_SUGGESTIONS = 50

export interface PersistedSessionReviewState {
  version: 1
  lastReviewedSeq: number
  suggestions: SessionReviewSuggestion[]
}

function emptyState(): PersistedSessionReviewState {
  return { version: 1, lastReviewedSeq: 0, suggestions: [] }
}

/**
 * Bot 级 Session Review 建议持久化存储（`<botStateDir>/review-suggestions.json`）：
 * - 持久化 `lastReviewedSeq` 与每条 `SessionReviewSuggestion` 的 `pending` / `applied` / `dismissed` 状态；
 * - 按 `fingerprint` 幂等去重，已采纳或已忽略的建议在后续空闲/手动复盘中不会重新弹出。
 */
export class SessionReviewStore {
  constructor(private readonly getBotStateDir: (botId: string) => string) {}

  private filePath(botId: string): string {
    return join(this.getBotStateDir(botId), 'review-suggestions.json')
  }

  readState(botId: string): PersistedSessionReviewState {
    const file = this.filePath(botId)
    if (!existsSync(file)) return emptyState()
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as {
        lastReviewedSeq?: unknown
        suggestions?: unknown
      }
      const lastReviewedSeq =
        typeof raw.lastReviewedSeq === 'number' &&
        Number.isInteger(raw.lastReviewedSeq) &&
        raw.lastReviewedSeq >= 0
          ? raw.lastReviewedSeq
          : 0
      const suggestions: SessionReviewSuggestion[] = []
      if (Array.isArray(raw.suggestions)) {
        for (const item of raw.suggestions) {
          const parsed = sessionReviewSuggestionSchema.safeParse(item)
          if (parsed.success) {
            suggestions.push({
              ...parsed.data,
              status: parsed.data.status ?? 'pending',
            })
          }
        }
      }
      return { version: 1, lastReviewedSeq, suggestions }
    } catch {
      return emptyState()
    }
  }

  private writeState(botId: string, state: PersistedSessionReviewState): void {
    const dir = this.getBotStateDir(botId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const trimmed =
      state.suggestions.length > MAX_STORED_SUGGESTIONS
        ? state.suggestions.slice(-MAX_STORED_SUGGESTIONS)
        : state.suggestions
    atomicWriteJsonSync(this.filePath(botId), {
      version: 1,
      lastReviewedSeq: state.lastReviewedSeq,
      suggestions: trimmed,
    })
  }

  listSuggestions(
    botId: string,
    status?: SessionReviewSuggestionStatus,
  ): SessionReviewSuggestion[] {
    const all = this.readState(botId).suggestions
    const filtered = status !== undefined ? all.filter(s => (s.status ?? 'pending') === status) : all
    return [...filtered].reverse()
  }

  recordRun(
    botId: string,
    reviewedUpToSeq: number,
    incoming: readonly SessionReviewSuggestion[],
    nowIso: string,
    source: 'idle' | 'manual',
  ): {
    reviewedUpToSeq: number
    suggestions: SessionReviewSuggestion[]
    newCount: number
  } {
    const state = this.readState(botId)
    const nextSeq = Math.max(state.lastReviewedSeq, reviewedUpToSeq)
    const byFp = new Map(state.suggestions.map(s => [s.fingerprint, s]))
    let newCount = 0

    for (const item of incoming) {
      if (byFp.has(item.fingerprint)) continue
      const persisted: SessionReviewSuggestion = {
        ...item,
        status: 'pending',
        createdAt: nowIso,
        updatedAt: nowIso,
        source,
      }
      state.suggestions.push(persisted)
      byFp.set(item.fingerprint, persisted)
      newCount += 1
    }

    if (nextSeq !== state.lastReviewedSeq || newCount > 0) {
      state.lastReviewedSeq = nextSeq
      this.writeState(botId, state)
    }

    return {
      reviewedUpToSeq: nextSeq,
      suggestions: [...state.suggestions].reverse(),
      newCount,
    }
  }

  findByFingerprint(botId: string, fingerprint: string): SessionReviewSuggestion | undefined {
    return this.readState(botId).suggestions.find(s => s.fingerprint === fingerprint)
  }

  updateStatus(
    botId: string,
    fingerprint: string,
    status: 'applied' | 'dismissed',
    nowIso: string,
  ): { updated: SessionReviewSuggestion | null; suggestions: SessionReviewSuggestion[] } {
    const state = this.readState(botId)
    let updated: SessionReviewSuggestion | null = null
    state.suggestions = state.suggestions.map(item => {
      if (item.fingerprint !== fingerprint) return item
      const next: SessionReviewSuggestion = {
        ...item,
        status,
        updatedAt: nowIso,
        resolvedAt: nowIso,
      }
      updated = next
      return next
    })
    if (updated !== null) {
      this.writeState(botId, state)
    }
    return {
      updated,
      suggestions: [...state.suggestions].reverse(),
    }
  }
}

export interface ResolveReviewSuggestionDeps {
  reviewStore: SessionReviewStore
  botId: string
  fingerprint: string
  decision: 'apply' | 'dismiss'
  nowIso: string
  readMemory: () => string
  saveMemory: (nextMemory: string) => Promise<void>
  upsertFlow?: (flow: Extract<SessionReviewSuggestion, { kind: 'flow_proposal' }>['draftFlow']) => Promise<unknown>
}

/** 采纳或忽略一条已持久化的 SessionReviewSuggestion（幂等，采纳自动写入 memory.md 或创建 Flow）。 */
export async function resolveBotReviewSuggestion(
  deps: ResolveReviewSuggestionDeps,
): Promise<{
  suggestion: SessionReviewSuggestion
  suggestions: SessionReviewSuggestion[]
  memory?: string
  flow?: unknown
}> {
  const existing = deps.reviewStore.findByFingerprint(deps.botId, deps.fingerprint)
  if (existing === undefined) {
    throw new Error(`未找到复盘建议：${deps.fingerprint}`)
  }
  if (deps.decision === 'dismiss') {
    const { updated, suggestions } = deps.reviewStore.updateStatus(
      deps.botId,
      deps.fingerprint,
      'dismissed',
      deps.nowIso,
    )
    return { suggestion: updated ?? existing, suggestions }
  }

  let nextMemory: string | undefined
  let createdFlow: unknown
  if (existing.kind === 'memory_update') {
    const current = deps.readMemory()
    const addition = existing.memoryAddition.trim()
    if (addition.length > 0 && !current.includes(addition)) {
      nextMemory = current.trim().length > 0 ? `${current.trimEnd()}\n${addition}\n` : `${addition}\n`
      await deps.saveMemory(nextMemory)
    } else {
      nextMemory = current
    }
  } else if (deps.upsertFlow !== undefined) {
    createdFlow = await deps.upsertFlow(existing.draftFlow)
  }

  const { updated, suggestions } = deps.reviewStore.updateStatus(
    deps.botId,
    deps.fingerprint,
    'applied',
    deps.nowIso,
  )
  return {
    suggestion: updated ?? existing,
    suggestions,
    ...(nextMemory !== undefined ? { memory: nextMemory } : {}),
    ...(createdFlow !== undefined ? { flow: createdFlow } : {}),
  }
}
