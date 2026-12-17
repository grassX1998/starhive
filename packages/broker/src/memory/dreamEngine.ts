import {
  MEMORY_DREAM_TOPIC_BODY_MAX_BYTES,
  type HostAgentTranscriptEntry,
  type MemoryDreamLogEntry,
  type MemoryDreamPatch,
  type MemoryDreamTrack,
  type MemoryDreamWatermark,
  type MemoryInboxEntry,
  type MemoryScopeKind,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { enforceTopicBodyBudget, needsScopeBudgetMaintenance, runScopeDecayGovernance } from './decay.js'
import { computeDreamBackoffMs, evaluateDreamGate, type DreamGateThresholds } from './dreamGate.js'
import {
  DREAM_SYSTEM_PROMPT,
  buildDreamIngestClues,
  buildDreamUserPrompt,
  parseDreamPatchResponse,
  type DreamArchiveDigestInput,
  type DreamCompressionSpanInput,
  type DreamPromptScopeSnapshot,
} from './dreamPrompt.js'
import { appendDreamLog, readDreamWatermark, writeDreamWatermark } from './dreamState.js'
import {
  assertMemoryAccess,
  formatMemoryUri,
  listAccessibleManagedProjects,
  resolveScopeRefForActor,
  type MemoryActor,
  type MemoryScopeRef,
} from './paths.js'
import { isTaintedInboxEntry, sanitizeMemoryText } from './sanitize.js'
import type { HierarchicalMemoryStore } from './store.js'

export interface DreamLlmCallResult {
  text: string
  inputTokens?: number
  outputTokens?: number
}

export type DreamLlmCaller = (input: {
  systemPrompt: string
  userPrompt: string
  signal: AbortSignal
}) => Promise<DreamLlmCallResult>

export interface DreamRunInput {
  actor: MemoryActor
  idleMs: number
  entries: readonly HostAgentTranscriptEntry[]
  compressions: readonly DreamCompressionSpanInput[]
  archiveDigests: readonly DreamArchiveDigestInput[]
  callLlm: DreamLlmCaller
  signal: AbortSignal
  onBotMemoryMutated?: (botId: string) => void | Promise<void>
  thresholds?: DreamGateThresholds
}

export interface DreamRunResult {
  ran: boolean
  track: MemoryDreamTrack | null
  aborted?: boolean
  noop?: boolean
  changedTopics: string[]
  evictedTopics: string[]
  purgedTrash: number
  purgedInbox: number
  filteredTaintedCount: number
  reason: string
  nextEligibleAt?: string
  error?: string
}

function primaryScopeForActor(actor: MemoryActor): MemoryScopeRef {
  if (actor.kind === 'scenario' && actor.botId !== undefined) {
    return { kind: 'bot', botId: actor.botId }
  }
  if (actor.kind === 'starhive' && actor.botId !== undefined) {
    return { kind: 'bot', botId: actor.botId }
  }
  return { kind: 'global' }
}

function writableScopesForActor(actor: MemoryActor): MemoryScopeKind[] {
  if (actor.kind === 'device_host') return ['global', 'project']
  if (actor.kind === 'scenario') return ['bot', 'project']
  if (actor.kind === 'host') return ['global', 'project']
  return ['global', 'bot', 'project']
}

function candidateScopesForActor(actor: MemoryActor): MemoryScopeRef[] {
  const scopes: MemoryScopeRef[] = []
  if (actor.kind !== 'scenario') {
    scopes.push({ kind: 'global' })
  }
  if (actor.kind !== 'device_host' && actor.kind !== 'host' && actor.botId !== undefined) {
    scopes.push({ kind: 'bot', botId: actor.botId })
  }
  for (const projectPath of listAccessibleManagedProjects(actor)) {
    scopes.push({ kind: 'project', projectPath })
  }
  return scopes
}

function scopeKey(scope: MemoryScopeRef): string {
  if (scope.kind === 'global') return 'global'
  if (scope.kind === 'bot') return `bot:${scope.botId}`
  return `project:${scope.projectPath}`
}

/**
 * 4 阶段后台无感 Dreaming 巩固引擎：
 * - Phase 1: Ingest & Taint Filter（0-Token 增量采集 + 物理过滤 tainted + 脱敏）
 * - Phase 2: Reflect & Consolidate（单次结构化 JSON Patch LLM 调用，支持 AbortSignal）
 * - Phase 3: Budget & Decay Governance（确定性 TTL 清理、衰减打分、双硬上限淘汰至 .trash/、重建 INDEX.md）
 * - Phase 4: Atomic Commit & Silent Audit（原子推进 watermark、写 dream-log.jsonl、异步同步 Bot NS2）
 */
export class MemoryDreamEngine {
  private readonly now: () => Date
  private readonly logger: Logger

  constructor(
    private readonly memoryStore: HierarchicalMemoryStore,
    opts: { now?: () => Date; logger?: Logger } = {},
  ) {
    this.now = opts.now ?? (() => new Date())
    this.logger = opts.logger ?? silentLogger
  }

  /** 快速 0-Token 检查是否存在未处理的 `explicit: true` inbox 条目（用于 6min 快速轨定时调度）。 */
  hasPendingExplicitInbox(actor: MemoryActor): boolean {
    const primary = primaryScopeForActor(actor)
    const wm = readDreamWatermark(this.memoryStore.brokerRoot, primary)
    const lastInboxMs = wm.lastInboxAt ? Date.parse(wm.lastInboxAt) : Number.NEGATIVE_INFINITY
    for (const scope of candidateScopesForActor(actor)) {
      for (const entry of this.memoryStore.readInboxEntries(scope)) {
        if (!entry.explicit || isTaintedInboxEntry(entry)) continue
        const ts = Date.parse(entry.at)
        if (!Number.isFinite(lastInboxMs) || !Number.isFinite(ts) || ts > lastInboxMs) {
          return true
        }
      }
    }
    return false
  }

  async runIfEligible(input: DreamRunInput): Promise<DreamRunResult> {
    const startedAtMs = this.now().getTime()
    const nowIso = new Date(startedAtMs).toISOString()
    const primaryScope = primaryScopeForActor(input.actor)
    const scopes = candidateScopesForActor(input.actor)
    const watermark = readDreamWatermark(this.memoryStore.brokerRoot, primaryScope)

    const lastInboxMs = watermark.lastInboxAt
      ? Date.parse(watermark.lastInboxAt)
      : Number.NEGATIVE_INFINITY
    const unprocessedInbox: Array<{ scope: MemoryScopeRef; entry: MemoryInboxEntry }> = []
    let hasExplicitInbox = false
    for (const scope of scopes) {
      for (const entry of this.memoryStore.readInboxEntries(scope)) {
        const ts = Date.parse(entry.at)
        if (Number.isFinite(lastInboxMs) && Number.isFinite(ts) && ts <= lastInboxMs) continue
        unprocessedInbox.push({ scope, entry })
        if (entry.explicit && !isTaintedInboxEntry(entry)) {
          hasExplicitInbox = true
        }
      }
    }

    const newInteractionCount = input.entries.filter(
      e => e.seq > watermark.lastTranscriptSeq && (e.kind === 'user' || e.kind === 'assistant'),
    ).length
    const lastDigestMs = watermark.lastDigestAt
      ? Date.parse(watermark.lastDigestAt)
      : Number.NEGATIVE_INFINITY
    const newTaskDigestCount = input.archiveDigests.filter(d => {
      if (d.kind !== 'task') return false
      const ts = Date.parse(d.at)
      return !Number.isFinite(lastDigestMs) || !Number.isFinite(ts) || ts > lastDigestMs
    }).length
    const needsMaintenance = scopes.some(s =>
      needsScopeBudgetMaintenance(this.memoryStore, s, startedAtMs),
    )

    const gate = evaluateDreamGate({
      nowMs: startedAtMs,
      idleMs: input.idleMs,
      watermark,
      hasUnprocessedExplicitInbox: hasExplicitInbox,
      hasUnprocessedInbox: unprocessedInbox.some(item => !isTaintedInboxEntry(item.entry)),
      newInteractionCount,
      newTaskDigestCount,
      needsBudgetMaintenance: needsMaintenance,
      ...(input.thresholds !== undefined ? { thresholds: input.thresholds } : {}),
    })

    if (!gate.shouldRun || gate.track === null) {
      return {
        ran: false,
        track: null,
        changedTopics: [],
        evictedTopics: [],
        purgedTrash: 0,
        purgedInbox: 0,
        filteredTaintedCount: 0,
        reason: gate.reason,
        ...(gate.nextEligibleAt !== undefined ? { nextEligibleAt: gate.nextEligibleAt } : {}),
      }
    }

    if (input.signal.aborted) {
      return {
        ran: false,
        track: gate.track,
        aborted: true,
        changedTopics: [],
        evictedTopics: [],
        purgedTrash: 0,
        purgedInbox: 0,
        filteredTaintedCount: 0,
        reason: 'aborted_before_start',
      }
    }

    // 纯维护轨（0-Token）：只做衰减淘汰与过期文件清理
    if (gate.track === 'maintenance') {
      return this.runZeroTokenMaintenance({
        primaryScope,
        scopes,
        watermark,
        startedAtMs,
        nowIso,
        reason: gate.reason,
        ...(input.onBotMemoryMutated !== undefined
          ? { onBotMemoryMutated: input.onBotMemoryMutated }
          : {}),
      })
    }

    // Phase 1: Ingest & Taint Filter
    const ingest = buildDreamIngestClues({
      entries: input.entries,
      compressions: input.compressions,
      inboxEntries: unprocessedInbox,
      archiveDigests: input.archiveDigests,
      afterTranscriptSeq: watermark.lastTranscriptSeq,
      ...(watermark.lastDigestAt !== undefined ? { afterDigestAt: watermark.lastDigestAt } : {}),
    })

    const maxTranscriptSeq = input.entries.reduce(
      (max, e) => (e.seq > max ? e.seq : max),
      watermark.lastTranscriptSeq,
    )
    const latestInboxAt = unprocessedInbox.reduce<string | undefined>(
      (latest, item) => (latest === undefined || item.entry.at > latest ? item.entry.at : latest),
      watermark.lastInboxAt,
    )
    const latestDigestAt = input.archiveDigests.reduce<string | undefined>(
      (latest, item) => (latest === undefined || item.at > latest ? item.at : latest),
      watermark.lastDigestAt,
    )

    // 若增量全被 Taint 过滤且无预算维护需求：直接跳过 LLM 调用并静默推进游标（绝不污染记忆）
    if (ingest.text.trim().length === 0) {
      const maint = this.runZeroTokenMaintenance({
        primaryScope,
        scopes,
        watermark: {
          ...watermark,
          lastTranscriptSeq: maxTranscriptSeq,
          ...(latestInboxAt !== undefined ? { lastInboxAt: latestInboxAt } : {}),
          ...(latestDigestAt !== undefined ? { lastDigestAt: latestDigestAt } : {}),
          lastDreamAt: nowIso,
          consecutiveFailures: 0,
        },
        startedAtMs,
        nowIso,
        reason: ingest.filteredTaintedCount > 0 ? 'all_inputs_tainted_skipped' : 'empty_ingest',
        trackOverride: gate.track,
        filteredTaintedCount: ingest.filteredTaintedCount,
        ...(input.onBotMemoryMutated !== undefined
          ? { onBotMemoryMutated: input.onBotMemoryMutated }
          : {}),
      })
      return maint
    }

    // Phase 2: Reflect & Consolidate (单次 LLM Patch)
    const snapshots: DreamPromptScopeSnapshot[] = scopes.map(scope => ({
      scope,
      indexMd: this.memoryStore.readIndex(scope),
      topics: this.memoryStore.listTopics(scope),
      readTopic: slug => this.memoryStore.readTopic(scope, slug),
    }))
    const userPrompt = buildDreamUserPrompt({
      todayIsoDate: nowIso.slice(0, 10),
      writableScopes: writableScopesForActor(input.actor),
      writableProjects: listAccessibleManagedProjects(input.actor),
      snapshots,
      ingestText: ingest.text,
    })

    let llmRes: DreamLlmCallResult
    try {
      llmRes = await input.callLlm({
        systemPrompt: DREAM_SYSTEM_PROMPT,
        userPrompt,
        signal: input.signal,
      })
    } catch (error) {
      if (input.signal.aborted) {
        return {
          ran: false,
          track: gate.track,
          aborted: true,
          changedTopics: [],
          evictedTopics: [],
          purgedTrash: 0,
          purgedInbox: 0,
          filteredTaintedCount: ingest.filteredTaintedCount,
          reason: 'aborted_during_llm',
        }
      }
      return this.recordFailure({
        primaryScope,
        watermark,
        track: gate.track,
        startedAtMs,
        nowIso,
        filteredTaintedCount: ingest.filteredTaintedCount,
        error: `llm_error: ${String(error)}`,
      })
    }

    if (input.signal.aborted) {
      return {
        ran: false,
        track: gate.track,
        aborted: true,
        changedTopics: [],
        evictedTopics: [],
        purgedTrash: 0,
        purgedInbox: 0,
        filteredTaintedCount: ingest.filteredTaintedCount,
        reason: 'aborted_after_llm',
      }
    }

    const parsed = parseDreamPatchResponse(llmRes.text)
    if (!parsed.ok) {
      return this.recordFailure({
        primaryScope,
        watermark,
        track: gate.track,
        startedAtMs,
        nowIso,
        filteredTaintedCount: ingest.filteredTaintedCount,
        error: `invalid_patch: ${parsed.error}`,
      })
    }

    // Phase 3 & Phase 4: Apply Patch → Decay & Budget Governance → Atomic Commit & Silent Audit
    return this.commitPatch({
      actor: input.actor,
      primaryScope,
      scopes,
      patch: parsed.patch,
      track: gate.track,
      startedAtMs,
      nowIso,
      nextWatermark: {
        lastTranscriptSeq: maxTranscriptSeq,
        ...(latestInboxAt !== undefined ? { lastInboxAt: latestInboxAt } : {}),
        ...(latestDigestAt !== undefined ? { lastDigestAt: latestDigestAt } : {}),
        lastDreamAt: nowIso,
        lastMaintenanceAt: nowIso,
        consecutiveFailures: 0,
      },
      filteredTaintedCount: ingest.filteredTaintedCount,
      ...(llmRes.inputTokens !== undefined ? { inputTokens: llmRes.inputTokens } : {}),
      ...(llmRes.outputTokens !== undefined ? { outputTokens: llmRes.outputTokens } : {}),
      ...(input.onBotMemoryMutated !== undefined
        ? { onBotMemoryMutated: input.onBotMemoryMutated }
        : {}),
    })
  }

  private commitPatch(input: {
    actor: MemoryActor
    primaryScope: MemoryScopeRef
    scopes: readonly MemoryScopeRef[]
    patch: MemoryDreamPatch
    track: MemoryDreamTrack
    startedAtMs: number
    nowIso: string
    nextWatermark: MemoryDreamWatermark
    filteredTaintedCount: number
    inputTokens?: number
    outputTokens?: number
    onBotMemoryMutated?: (botId: string) => void | Promise<void>
  }): DreamRunResult {
    const changedTopics: string[] = []
    const touchedScopes = new Map<string, MemoryScopeRef>()
    let botMutatedId: string | null = null

    if (input.patch.noop !== true) {
      for (const op of input.patch.ops) {
        let targetScope: MemoryScopeRef
        try {
          targetScope = resolveScopeRefForActor(input.actor, op.scope, op.projectPath)
          assertMemoryAccess(input.actor, targetScope, 'write')
        } catch (err) {
          this.logger.warn(`dreaming skipped unauthorized op (${op.scope}/${op.slug}): ${String(err)}`)
          continue
        }

        const uri = formatMemoryUri(targetScope, op.slug)
        if (op.op === 'upsert_topic') {
          // Phase 4 写盘前二次脱敏防线：绝不允许密钥/私密路径落盘
          const safeBody = enforceTopicBodyBudget(
            sanitizeMemoryText(op.body),
            MEMORY_DREAM_TOPIC_BODY_MAX_BYTES,
          )
          const safeTitle = sanitizeMemoryText(op.title)
          const safeSummary = sanitizeMemoryText(op.summary)
          this.memoryStore.upsertTopic(
            targetScope,
            {
              slug: op.slug,
              title: safeTitle,
              summary: safeSummary,
              origin: op.origin,
              confidence: op.confidence,
              updatedAt: input.nowIso.slice(0, 10),
              ttlDays: op.ttlDays ?? null,
              body: safeBody,
            },
            { rebuildIndex: false },
          )
          changedTopics.push(uri)
          touchedScopes.set(scopeKey(targetScope), targetScope)
          if (targetScope.kind === 'bot') botMutatedId = targetScope.botId
        } else {
          if (this.memoryStore.deleteTopicToTrash(targetScope, op.slug, { rebuildIndex: false })) {
            changedTopics.push(`deleted:${uri}`)
            touchedScopes.set(scopeKey(targetScope), targetScope)
            if (targetScope.kind === 'bot') botMutatedId = targetScope.botId
          }
        }
      }
    }

    const coreRulesOverride =
      input.patch.noop !== true && input.patch.coreRules !== undefined
        ? input.patch.coreRules.map(rule => sanitizeMemoryText(rule))
        : undefined
    if (coreRulesOverride !== undefined) {
      touchedScopes.set(scopeKey(input.primaryScope), input.primaryScope)
      if (input.primaryScope.kind === 'bot') botMutatedId = input.primaryScope.botId
    }

    // 对所有候选作用域执行确定性 Phase 3 预算与衰减治理
    const scopesToGovern = new Map<string, MemoryScopeRef>(touchedScopes)
    for (const s of input.scopes) {
      scopesToGovern.set(scopeKey(s), s)
    }

    const evictedTopics: string[] = []
    let purgedTrash = 0
    let purgedInbox = 0
    let totalBytes = 0

    for (const scope of scopesToGovern.values()) {
      const isPrimary = scopeKey(scope) === scopeKey(input.primaryScope)
      const gov = runScopeDecayGovernance({
        store: this.memoryStore,
        scope,
        nowMs: input.startedAtMs,
        ...(isPrimary && coreRulesOverride !== undefined ? { coreRulesOverride } : {}),
      })
      for (const slug of gov.evictedSlugs) {
        evictedTopics.push(formatMemoryUri(scope, slug))
        if (scope.kind === 'bot') botMutatedId = scope.botId
      }
      purgedTrash += gov.purgedTrashCount
      purgedInbox += gov.purgedInboxCount
      totalBytes += gov.remainingTotalBytes
    }

    // Phase 4: 原子推进 watermark 并写静默审计日志
    writeDreamWatermark(this.memoryStore.brokerRoot, input.primaryScope, input.nextWatermark)
    const noop = input.patch.noop === true || (changedTopics.length === 0 && coreRulesOverride === undefined)
    const logEntry: MemoryDreamLogEntry = {
      at: input.nowIso,
      track: input.track,
      noop,
      changedTopics: changedTopics.slice(0, 32),
      evictedTopics: evictedTopics.slice(0, 32),
      purgedTrash,
      purgedInbox,
      totalBytes,
      durationMs: Math.max(0, this.now().getTime() - input.startedAtMs),
      ...(input.inputTokens !== undefined ? { inputTokens: input.inputTokens } : {}),
      ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
      summary: sanitizeMemoryText(input.patch.dreamSummary).slice(0, 240),
    }
    appendDreamLog(this.memoryStore.brokerRoot, input.primaryScope, logEntry)

    if (botMutatedId !== null && input.onBotMemoryMutated !== undefined) {
      void Promise.resolve(input.onBotMemoryMutated(botMutatedId)).catch(() => undefined)
    }

    return {
      ran: true,
      track: input.track,
      noop,
      changedTopics,
      evictedTopics,
      purgedTrash,
      purgedInbox,
      filteredTaintedCount: input.filteredTaintedCount,
      reason: noop ? 'consolidated_noop' : 'consolidated',
    }
  }

  private runZeroTokenMaintenance(input: {
    primaryScope: MemoryScopeRef
    scopes: readonly MemoryScopeRef[]
    watermark: MemoryDreamWatermark
    startedAtMs: number
    nowIso: string
    reason: string
    trackOverride?: MemoryDreamTrack
    filteredTaintedCount?: number
    onBotMemoryMutated?: (botId: string) => void | Promise<void>
  }): DreamRunResult {
    const evictedTopics: string[] = []
    let purgedTrash = 0
    let purgedInbox = 0
    let totalBytes = 0
    let botMutatedId: string | null = null

    for (const scope of input.scopes) {
      const gov = runScopeDecayGovernance({
        store: this.memoryStore,
        scope,
        nowMs: input.startedAtMs,
      })
      for (const slug of gov.evictedSlugs) {
        evictedTopics.push(formatMemoryUri(scope, slug))
        if (scope.kind === 'bot') botMutatedId = scope.botId
      }
      purgedTrash += gov.purgedTrashCount
      purgedInbox += gov.purgedInboxCount
      totalBytes += gov.remainingTotalBytes
    }

    writeDreamWatermark(this.memoryStore.brokerRoot, input.primaryScope, {
      ...input.watermark,
      lastMaintenanceAt: input.nowIso,
    })
    const track = input.trackOverride ?? 'maintenance'
    appendDreamLog(this.memoryStore.brokerRoot, input.primaryScope, {
      at: input.nowIso,
      track,
      noop: evictedTopics.length === 0 && purgedTrash === 0 && purgedInbox === 0,
      changedTopics: [],
      evictedTopics: evictedTopics.slice(0, 32),
      purgedTrash,
      purgedInbox,
      totalBytes,
      durationMs: Math.max(0, this.now().getTime() - input.startedAtMs),
      summary: input.reason.slice(0, 240),
    })

    if (botMutatedId !== null && input.onBotMemoryMutated !== undefined) {
      void Promise.resolve(input.onBotMemoryMutated(botMutatedId)).catch(() => undefined)
    }

    return {
      ran: true,
      track,
      noop: evictedTopics.length === 0 && purgedTrash === 0 && purgedInbox === 0,
      changedTopics: [],
      evictedTopics,
      purgedTrash,
      purgedInbox,
      filteredTaintedCount: input.filteredTaintedCount ?? 0,
      reason: input.reason,
    }
  }

  private recordFailure(input: {
    primaryScope: MemoryScopeRef
    watermark: MemoryDreamWatermark
    track: MemoryDreamTrack
    startedAtMs: number
    nowIso: string
    filteredTaintedCount: number
    error: string
  }): DreamRunResult {
    const failures = input.watermark.consecutiveFailures + 1
    const backoffMs = computeDreamBackoffMs(failures)
    const nextRetryAfter = new Date(input.startedAtMs + backoffMs).toISOString()
    // 失败绝不推进 lastTranscriptSeq / lastInboxAt / lastDigestAt，保证下次重试不丢数据
    writeDreamWatermark(this.memoryStore.brokerRoot, input.primaryScope, {
      ...input.watermark,
      consecutiveFailures: failures,
      nextRetryAfter,
    })
    const safeErr = sanitizeMemoryText(input.error).slice(0, 240)
    appendDreamLog(this.memoryStore.brokerRoot, input.primaryScope, {
      at: input.nowIso,
      track: input.track,
      noop: true,
      changedTopics: [],
      evictedTopics: [],
      purgedTrash: 0,
      purgedInbox: 0,
      totalBytes: 0,
      durationMs: Math.max(0, this.now().getTime() - input.startedAtMs),
      summary: 'dream_failed_backoff',
      error: safeErr,
    })
    this.logger.warn(`memory dreaming failed (${failures}x, retry after ${nextRetryAfter}): ${safeErr}`)
    return {
      ran: false,
      track: input.track,
      noop: true,
      changedTopics: [],
      evictedTopics: [],
      purgedTrash: 0,
      purgedInbox: 0,
      filteredTaintedCount: input.filteredTaintedCount,
      reason: 'failed_backoff',
      error: safeErr,
    }
  }
}
