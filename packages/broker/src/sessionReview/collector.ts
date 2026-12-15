import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseHostCacheDiagnostics } from '../hostAgent/storeHelpers.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { type BrokerDiagRingBuffer } from './diagBuffer.js'
import {
  APPROVAL_BLOCKED_RE,
  collectFlowRunDigests,
  countUnexpectedHostRestarts,
  readAllowedFileLimited,
  readHotUpdateTimestampsMs,
  resolveChatTerminalState,
  sortChatIdsByMtimeDesc,
} from './reviewHelpers.js'
import {
  capDigestBytes,
  countRedactedMarkers,
  sanitizeReviewPath,
  sanitizeReviewText,
  type SanitizeReviewOptions,
} from './sanitizer.js'
import {
  aggregateSignalCounts,
  evaluateAdoptedProposalEffects,
  filterHighSignalDigests,
  formatSessionReviewContext,
  type EvaluatedDigest,
  type ProposalEffectReport,
  type ReviewSignalKind,
  type SessionTelemetryDigest,
  type SignalHistoryPoint,
} from './signalGate.js'
import {
  emptyMetrics,
  summarizeChatEventsJsonl,
  summarizeChatSnapshotJson,
  summarizeCompressionSpans,
  summarizeHostTranscriptEntries,
} from './transcriptMetrics.js'

export {
  evaluateAdoptedProposalEffects,
  formatSessionReviewContext,
  type ProposalEffectReport,
  type SignalHistoryPoint,
}

export const DEFAULT_IDLE_THRESHOLD_MS = 15 * 60 * 1000
const MAX_SIGNAL_HISTORY = 60
const MAX_WATERMARK_CHATS = 2000

export interface SessionReviewWatermark {
  version: 1
  lastScanAt: string
  chats: Record<string, { updatedAt: string; closed: boolean; reviewedAt: string }>
  hostTranscriptSeq: Record<string, number>
  lastCronRunAt?: string
  botFlowRunAt?: Record<string, string>
  brokerDiagSeq?: number
  signalHistory: SignalHistoryPoint[]
}

export interface CollectSessionTelemetryOptions {
  brokerRoot: string
  now?: Date
  idleThresholdMs?: number
  homeDir?: string
  extraSecrets?: readonly string[]
  projectPathFilter?: string
  /** 可选：仅定向扫描单个 chatId（用于 Task 归档后的轻量后台复盘）。 */
  chatIdFilter?: string
  maxDigests?: number
  /** 可选 Broker 脱敏诊断环形缓冲，供增量采集错误分类计数器。 */
  diagBuffer?: BrokerDiagRingBuffer
  /** 为 true 时只读采集不回写 watermark.json。 */
  dryRun?: boolean
}

export interface CollectSessionTelemetryResult {
  scannedDigests: SessionTelemetryDigest[]
  highSignal: EvaluatedDigest[]
  signalCounts: Partial<Record<ReviewSignalKind, number>>
  watermark: SessionReviewWatermark
}

function resolveMetaEngine(meta: Record<string, unknown>): string | undefined {
  if (typeof meta.engine === 'string' && meta.engine.length > 0) return meta.engine
  if (typeof meta.engineExt === 'string' && meta.engineExt.length > 0) return meta.engineExt
  if (meta.engineExt && typeof meta.engineExt === 'object' && !Array.isArray(meta.engineExt)) {
    const firstKey = Object.keys(meta.engineExt as Record<string, unknown>)[0]
    if (typeof firstKey === 'string' && firstKey.length > 0) return firstKey
  }
  return undefined
}

export function watermarkPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'session-review', 'watermark.json')
}

export function readSessionReviewWatermark(brokerRoot: string): SessionReviewWatermark {
  const file = watermarkPath(brokerRoot)
  if (!existsSync(file)) {
    return { version: 1, lastScanAt: '', chats: {}, hostTranscriptSeq: {}, signalHistory: [] }
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<SessionReviewWatermark>
    return {
      version: 1,
      lastScanAt: typeof raw.lastScanAt === 'string' ? raw.lastScanAt : '',
      chats: raw.chats && typeof raw.chats === 'object' ? { ...raw.chats } : {},
      hostTranscriptSeq:
        raw.hostTranscriptSeq && typeof raw.hostTranscriptSeq === 'object'
          ? { ...raw.hostTranscriptSeq }
          : {},
      ...(typeof raw.lastCronRunAt === 'string' ? { lastCronRunAt: raw.lastCronRunAt } : {}),
      ...(raw.botFlowRunAt && typeof raw.botFlowRunAt === 'object'
        ? { botFlowRunAt: { ...raw.botFlowRunAt } }
        : {}),
      ...(typeof raw.brokerDiagSeq === 'number' && Number.isFinite(raw.brokerDiagSeq)
        ? { brokerDiagSeq: raw.brokerDiagSeq }
        : {}),
      signalHistory: Array.isArray(raw.signalHistory) ? raw.signalHistory.slice(-MAX_SIGNAL_HISTORY) : [],
    }
  } catch {
    return { version: 1, lastScanAt: '', chats: {}, hostTranscriptSeq: {}, signalHistory: [] }
  }
}

export function writeSessionReviewWatermark(
  brokerRoot: string,
  watermark: SessionReviewWatermark,
): void {
  const file = watermarkPath(brokerRoot)
  mkdirSync(join(brokerRoot, 'state', 'session-review'), { recursive: true, mode: 0o700 })
  const chatEntries = Object.entries(watermark.chats)
  const trimmedChats =
    chatEntries.length > MAX_WATERMARK_CHATS
      ? Object.fromEntries(chatEntries.slice(-MAX_WATERMARK_CHATS))
      : watermark.chats
  atomicWriteJsonSync(file, {
    ...watermark,
    chats: trimmedChats,
    signalHistory: watermark.signalHistory.slice(-MAX_SIGNAL_HISTORY),
  })
}

function collectChatDigest(
  brokerRoot: string,
  chatId: string,
  nowMs: number,
  idleThresholdMs: number,
  watermark: SessionReviewWatermark,
  sanitizeOpts: SanitizeReviewOptions,
  hotUpdateTsMs: readonly number[],
  projectPathFilter?: string,
): SessionTelemetryDigest | null {
  const metaPath = join(brokerRoot, 'state', 'chats', chatId, 'meta.json')
  const metaRaw = readAllowedFileLimited(brokerRoot, metaPath)
  if (metaRaw === null) return null

  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(metaRaw) as Record<string, unknown>
  } catch {
    return null
  }
  const updatedAt = typeof meta.updatedAt === 'string' ? meta.updatedAt : ''
  const { archived, taskMerged } = resolveChatTerminalState(brokerRoot, chatId, meta)
  const closed = (typeof meta.closedAt === 'string' && meta.closedAt.length > 0) || archived
  const updatedMs = Date.parse(updatedAt)
  if (!closed && (!Number.isFinite(updatedMs) || nowMs - updatedMs < idleThresholdMs)) {
    return null
  }
  const prev = watermark.chats[chatId]
  if (prev !== undefined && prev.updatedAt === updatedAt && prev.closed === closed) {
    return null
  }

  const rawProject = typeof meta.projectPath === 'string' ? meta.projectPath : undefined
  if (projectPathFilter !== undefined && rawProject !== projectPathFilter) return null

  const eventsPath = join(brokerRoot, 'state', 'chats', chatId, 'events.jsonl')
  const eventsRaw = readAllowedFileLimited(brokerRoot, eventsPath)
  const isCronChat =
    meta.cronScout === true ||
    typeof meta.cronJobId === 'string' ||
    meta.origin === 'cron' ||
    (typeof meta.title === 'string' && /^\[?cron\b/i.test(meta.title.trim()))
  let parsed: ReturnType<typeof summarizeChatEventsJsonl>
  if (eventsRaw !== null) {
    parsed = summarizeChatEventsJsonl(eventsRaw, { isCronChat, sanitizeOpts })
  } else {
    const snapshotPath = join(brokerRoot, 'state', 'chats', chatId, 'snapshot.json')
    const snapshotRaw = readAllowedFileLimited(brokerRoot, snapshotPath)
    parsed =
      snapshotRaw !== null
        ? summarizeChatSnapshotJson(snapshotRaw, { isCronChat, sanitizeOpts })
        : { metrics: emptyMetrics(), snippets: [] as string[] }
  }
  const { metrics, snippets } = parsed
  const hostInstances = Array.isArray(meta.hostInstances) ? meta.hostInstances : []
  const unexpectedRestarts = countUnexpectedHostRestarts(hostInstances, hotUpdateTsMs)
  if (unexpectedRestarts > 0) metrics.hostRestartCount = unexpectedRestarts

  watermark.chats[chatId] = {
    updatedAt,
    closed,
    reviewedAt: new Date(nowMs).toISOString(),
  }

  const title =
    typeof meta.title === 'string' && meta.title.trim().length > 0
      ? sanitizeReviewText(meta.title.trim(), sanitizeOpts).slice(0, 120)
      : undefined
  const projectPath = sanitizeReviewPath(rawProject, sanitizeOpts)
  const engine = resolveMetaEngine(meta)

  return capDigestBytes<SessionTelemetryDigest>({
    sourceKind: 'chat',
    refId: chatId,
    evidenceRef: `chat:${chatId}`,
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(title !== undefined ? { title } : {}),
    updatedAt: updatedAt || new Date(nowMs).toISOString(),
    closed,
    ...(archived ? { archived: true } : {}),
    ...(taskMerged ? { taskMerged: true } : {}),
    metrics,
    snippets,
  })
}

interface AgentReviewTarget {
  watermarkKey: string
  refPrefix: string
  titlePrefix: string
  dirPath: string
}

function listAgentReviewTargets(brokerRoot: string): AgentReviewTarget[] {
  const targets: AgentReviewTarget[] = []
  const hostRoot = join(brokerRoot, 'state', 'host-agents')
  if (existsSync(hostRoot)) {
    try {
      for (const dirName of readdirSync(hostRoot)) {
        targets.push({
          watermarkKey: dirName,
          refPrefix: dirName,
          titlePrefix: `HostAgent ${dirName}`,
          dirPath: join(hostRoot, dirName),
        })
      }
    } catch {
      // ignore unreadable host-agents dir
    }
  }
  const botsRoot = join(brokerRoot, 'state', 'bots')
  if (existsSync(botsRoot)) {
    try {
      for (const botDir of readdirSync(botsRoot)) {
        const agentRoot = join(botsRoot, botDir, 'agent')
        if (!existsSync(agentRoot)) continue
        let hostDirs: string[]
        try {
          hostDirs = readdirSync(agentRoot)
        } catch {
          continue
        }
        for (const hostDir of hostDirs) {
          const composite = `bot/${botDir}/${hostDir}`
          targets.push({
            watermarkKey: composite,
            refPrefix: composite,
            titlePrefix: `BotAgent ${botDir}/${hostDir}`,
            dirPath: join(agentRoot, hostDir),
          })
        }
      }
    } catch {
      // ignore unreadable bots dir
    }
  }
  return targets
}

function collectHostTranscriptDigests(
  brokerRoot: string,
  nowMs: number,
  idleThresholdMs: number,
  watermark: SessionReviewWatermark,
  sanitizeOpts: SanitizeReviewOptions,
): SessionTelemetryDigest[] {
  const targets = listAgentReviewTargets(brokerRoot)
  if (targets.length === 0) return []

  const out: SessionTelemetryDigest[] = []
  for (const target of targets) {
    const tPath = join(target.dirPath, 'transcript.jsonl')
    const raw = readAllowedFileLimited(brokerRoot, tPath)
    if (raw === null) continue
    const lastSeq = watermark.hostTranscriptSeq[target.watermarkKey] ?? 0
    const entries: Array<Record<string, unknown>> = []
    let maxSeq = lastSeq
    let latestAt = ''

    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const entry = JSON.parse(trimmed) as Record<string, unknown>
        const seq = typeof entry.seq === 'number' ? entry.seq : 0
        if (seq > maxSeq) maxSeq = seq
        if (seq <= lastSeq) continue
        if (typeof entry.at === 'string' && entry.at > latestAt) latestAt = entry.at
        entries.push(entry)
      } catch {
        continue
      }
    }
    const cPath = join(target.dirPath, 'compressions.json')
    const cRaw = readAllowedFileLimited(brokerRoot, cPath)
    const compStats =
      cRaw !== null
        ? summarizeCompressionSpans(cRaw, lastSeq)
        : { total: 0, micro: 0, deterministicFallback: 0 }

    const memRaw = readAllowedFileLimited(brokerRoot, join(target.dirPath, 'memory.md'))
    const memoryBytes = memRaw !== null ? Buffer.byteLength(memRaw.trim(), 'utf8') : 0

    let metaLastSeq = maxSeq
    const metaRaw = readAllowedFileLimited(brokerRoot, join(target.dirPath, 'meta.json'))
    if (metaRaw !== null) {
      try {
        const parsedMeta = JSON.parse(metaRaw) as { lastSeq?: unknown }
        if (typeof parsedMeta.lastSeq === 'number' && parsedMeta.lastSeq > metaLastSeq) {
          metaLastSeq = parsedMeta.lastSeq
        }
      } catch {
        // ignore invalid meta
      }
    }

    if (entries.length === 0 && (lastSeq > 0 || (compStats.total === 0 && metaLastSeq === 0))) {
      continue
    }

    const latestMs = Date.parse(latestAt)
    if (entries.length > 0 && Number.isFinite(latestMs) && nowMs - latestMs < idleThresholdMs) continue

    const { metrics, snippets } = summarizeHostTranscriptEntries(entries, sanitizeOpts)
    metrics.compressionSpanCount = compStats.total
    metrics.microCompressionSpanCount = compStats.micro
    metrics.dcpLlmFallbackCount = compStats.deterministicFallback
    metrics.memoryBytes = memoryBytes
    metrics.totalTranscriptSeq = metaLastSeq

    let cacheProtocol: string | undefined
    const diagRaw = readAllowedFileLimited(brokerRoot, join(target.dirPath, 'cache-diagnostics.json'))
    if (diagRaw !== null) {
      try {
        const diag = parseHostCacheDiagnostics(JSON.parse(diagRaw))
        if (diag?.routeProtocol !== undefined) cacheProtocol = diag.routeProtocol
        if (diag !== null && diag.zeroCacheAlertCount > 0) {
          snippets.push(
            `cache_diag:zero_cache_alerts=${diag.zeroCacheAlertCount},streak_turns=${diag.consecutiveZeroCacheTurns},streak_input=${diag.consecutiveZeroCacheInputTokens},protocol=${diag.routeProtocol ?? 'unknown'}`,
          )
        }
      } catch {
        // ignore invalid diagnostics
      }
    }

    watermark.hostTranscriptSeq[target.watermarkKey] = Math.max(
      maxSeq,
      compStats.total > 0 || metaLastSeq > 0 ? Math.max(1, metaLastSeq) : maxSeq,
    )
    const refSuffix = entries.length > 0 ? `seq-${lastSeq + 1}-${maxSeq}` : 'compressions'
    const titleSuffix = entries.length > 0 ? `(seq ${lastSeq + 1}..${maxSeq})` : '(compressions)'
    out.push(
      capDigestBytes<SessionTelemetryDigest>({
        sourceKind: 'host_transcript',
        refId: `${target.refPrefix}:${refSuffix}`,
        evidenceRef: `host:${target.refPrefix}:${refSuffix}`,
        ...(cacheProtocol !== undefined ? { cacheProtocol } : {}),
        title: `${target.titlePrefix} ${titleSuffix}`,
        updatedAt: latestAt || new Date(nowMs).toISOString(),
        closed: false,
        metrics,
        snippets,
      }),
    )
  }
  return out
}

function collectCronRunDigests(
  brokerRoot: string,
  nowMs: number,
  watermark: SessionReviewWatermark,
  sanitizeOpts: SanitizeReviewOptions,
  projectPathFilter?: string,
): SessionTelemetryDigest[] {
  const runsPath = join(brokerRoot, 'state', 'cron', 'runs.jsonl')
  const raw = readAllowedFileLimited(brokerRoot, runsPath)
  if (raw === null) return []

  const since = watermark.lastCronRunAt ?? ''
  let maxStartedAt = since
  const byJob = new Map<string, Array<Record<string, unknown>>>()

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const rec = JSON.parse(trimmed) as Record<string, unknown>
      const startedAt = typeof rec.startedAt === 'string' ? rec.startedAt : ''
      if (startedAt.length === 0 || (since.length > 0 && startedAt <= since)) continue
      if (startedAt > maxStartedAt) maxStartedAt = startedAt
      const scope = rec.scope as { kind?: string; projectPath?: string } | undefined
      if (
        projectPathFilter !== undefined &&
        (scope?.kind !== 'project' || scope.projectPath !== projectPathFilter)
      ) {
        continue
      }
      const jobId = typeof rec.jobId === 'string' ? rec.jobId : 'unknown'
      const list = byJob.get(jobId) ?? []
      list.push(rec)
      byJob.set(jobId, list)
    } catch {
      continue
    }
  }

  if (maxStartedAt.length > 0) watermark.lastCronRunAt = maxStartedAt
  const out: SessionTelemetryDigest[] = []
  for (const [jobId, runs] of byJob) {
    const metrics = emptyMetrics()
    const snippets: string[] = []
    let consecutiveFail = 0
    let latestAt = ''
    let rawProject: string | undefined

    for (const r of runs) {
      metrics.turnCount += 1
      const st = typeof r.status === 'string' ? r.status : ''
      const at = typeof r.startedAt === 'string' ? r.startedAt : ''
      if (at > latestAt) latestAt = at
      const scope = r.scope as { kind?: string; projectPath?: string } | undefined
      if (scope?.kind === 'project' && typeof scope.projectPath === 'string') {
        rawProject = scope.projectPath
      }
      if (st === 'failed' || st === 'timed_out') {
        if (st === 'failed') metrics.cronFailedCount += 1
        else metrics.cronTimedOutCount += 1
        consecutiveFail += 1
        if (consecutiveFail > metrics.maxConsecutiveFailures) {
          metrics.maxConsecutiveFailures = consecutiveFail
        }
        const err = typeof r.error === 'string' ? r.error : ''
        const summary = typeof r.summary === 'string' ? r.summary : ''
        if (r.approvalBlocked === true || APPROVAL_BLOCKED_RE.test(`${err} ${summary}`)) {
          metrics.cronApprovalBlockedCount = (metrics.cronApprovalBlockedCount ?? 0) + 1
        }
        metrics.redactedCount += countRedactedMarkers(err)
        if (snippets.length < 3 && err.length > 0) {
          snippets.push(`cronErr:${sanitizeReviewText(err, sanitizeOpts).slice(0, 140)}`)
        }
      } else {
        if (r.approvalBlocked === true) {
          metrics.cronApprovalBlockedCount = (metrics.cronApprovalBlockedCount ?? 0) + 1
        }
        consecutiveFail = 0
      }
    }

    const projectPath = sanitizeReviewPath(rawProject, sanitizeOpts)
    out.push(
      capDigestBytes<SessionTelemetryDigest>({
        sourceKind: 'cron_runs',
        refId: jobId,
        evidenceRef: `cron:${jobId}`,
        ...(projectPath !== undefined ? { projectPath } : {}),
        title: `CronJob ${jobId} (${runs.length} runs)`,
        updatedAt: latestAt || new Date(nowMs).toISOString(),
        closed: true,
        metrics,
        snippets,
      }),
    )
  }
  return out
}

function collectBrokerDiagDigest(
  diagBuffer: BrokerDiagRingBuffer | undefined,
  nowMs: number,
  watermark: SessionReviewWatermark,
): SessionTelemetryDigest | null {
  if (diagBuffer === undefined) return null
  const afterSeq = watermark.brokerDiagSeq ?? 0
  const drained = diagBuffer.drainSince(afterSeq)
  if (drained.total === 0) return null

  watermark.brokerDiagSeq = drained.maxSeq
  const metrics = emptyMetrics()
  metrics.errorCount = drained.total
  metrics.brokerDiagErrorCount = drained.total
  metrics.maxRepeatedErrorCount = drained.maxCodeCount
  metrics.cronApprovalBlockedCount = drained.counts.cron_approval_blocked ?? 0
  metrics.cronTimedOutCount = drained.counts.cron_timeout ?? 0

  const snippets = Object.entries(drained.byCode)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([key, count]) => `diag:${key}=${count}`)

  return capDigestBytes<SessionTelemetryDigest>({
    sourceKind: 'broker_diag',
    refId: `diag:seq-${afterSeq + 1}-${drained.maxSeq}`,
    evidenceRef: `diag:seq-${afterSeq + 1}-${drained.maxSeq}`,
    title: `BrokerDiag (seq ${afterSeq + 1}..${drained.maxSeq}, total=${drained.total})`,
    updatedAt: drained.latestAt || new Date(nowMs).toISOString(),
    closed: true,
    metrics,
    snippets,
  })
}

/**
 * 增量扫描已结束或空闲 >=15min 的 sessions / host-agent transcript / cron runs，
 * 物理白名单隔离密钥目录，产出 <=1.5KB 脱敏摘要并经 SignalGate 筛选高信号会话。
 */
export function collectSessionTelemetry(
  options: CollectSessionTelemetryOptions,
): CollectSessionTelemetryResult {
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  const idleThresholdMs = options.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS
  const maxDigests = Math.max(1, options.maxDigests ?? 50)
  const sanitizeOpts: SanitizeReviewOptions = {
    brokerRoot: options.brokerRoot,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.extraSecrets !== undefined ? { extraSecrets: options.extraSecrets } : {}),
  }

  const watermark = readSessionReviewWatermark(options.brokerRoot)
  const scannedDigests: SessionTelemetryDigest[] = []
  const hotUpdateTsMs = readHotUpdateTimestampsMs(options.brokerRoot)

  const chatsRoot = join(options.brokerRoot, 'state', 'chats')
  if (existsSync(chatsRoot)) {
    let chatIds: string[] = []
    if (options.chatIdFilter !== undefined) {
      chatIds = [options.chatIdFilter]
    } else {
      try {
        chatIds = sortChatIdsByMtimeDesc(chatsRoot, readdirSync(chatsRoot))
      } catch {
        chatIds = []
      }
    }
    for (const chatId of chatIds) {
      if (scannedDigests.length >= maxDigests) break
      const digest = collectChatDigest(
        options.brokerRoot,
        chatId,
        nowMs,
        idleThresholdMs,
        watermark,
        sanitizeOpts,
        hotUpdateTsMs,
        options.projectPathFilter,
      )
      if (digest !== null) scannedDigests.push(digest)
    }
  }

  if (options.chatIdFilter === undefined && scannedDigests.length < maxDigests) {
    const hostDigests = collectHostTranscriptDigests(
      options.brokerRoot,
      nowMs,
      idleThresholdMs,
      watermark,
      sanitizeOpts,
    )
    for (const d of hostDigests) {
      if (scannedDigests.length >= maxDigests) break
      scannedDigests.push(d)
    }
  }
  if (options.chatIdFilter === undefined && scannedDigests.length < maxDigests) {
    const cronDigests = collectCronRunDigests(options.brokerRoot, nowMs, watermark, sanitizeOpts, options.projectPathFilter)
    for (const d of cronDigests) {
      if (scannedDigests.length >= maxDigests) break
      scannedDigests.push(d)
    }
  }
  if (options.chatIdFilter === undefined && scannedDigests.length < maxDigests) {
    watermark.botFlowRunAt = watermark.botFlowRunAt ?? {}
    const flowDigests = collectFlowRunDigests(options.brokerRoot, nowMs, watermark.botFlowRunAt, sanitizeOpts)
    for (const d of flowDigests) {
      if (scannedDigests.length >= maxDigests) break
      scannedDigests.push(d)
    }
  }

  if (options.chatIdFilter === undefined && scannedDigests.length < maxDigests) {
    const diagDigest = collectBrokerDiagDigest(options.diagBuffer, nowMs, watermark)
    if (diagDigest !== null) scannedDigests.push(diagDigest)
  }

  const previousZeroCacheHitCount = watermark.signalHistory.at(-1)?.counts.zero_cache_hit ?? 0
  const highSignal = filterHighSignalDigests(scannedDigests, { previousZeroCacheHitCount })
  const signalCounts = aggregateSignalCounts(highSignal)

  watermark.lastScanAt = nowIso
  if (scannedDigests.length > 0) {
    watermark.signalHistory.push({
      at: nowIso,
      counts: signalCounts,
      scannedCount: scannedDigests.length,
    })
    if (watermark.signalHistory.length > MAX_SIGNAL_HISTORY) {
      watermark.signalHistory = watermark.signalHistory.slice(-MAX_SIGNAL_HISTORY)
    }
  }

  if (options.dryRun !== true) {
    writeSessionReviewWatermark(options.brokerRoot, watermark)
  }

  return { scannedDigests, highSignal, signalCounts, watermark }
}
