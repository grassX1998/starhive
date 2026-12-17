import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

import type { ScenarioFlowRunRecord } from '@starhive/protocol'

import { sanitizeMemoryText } from '../memory/sanitize.js'
import { atomicWriteFileSync } from '../shared/atomicFs.js'

export const MAX_DIGEST_BYTES = 1536
export const DIGEST_COLLECTOR_VERSION = 2
const MAX_DIGEST_LINES = 500
const MAX_READ_BYTES = 2 * 1024 * 1024

export type TelemetrySourceKind = 'chat' | 'host_transcript' | 'flow_run'

export interface SessionTelemetryMetrics {
  turnCount: number
  userTurnCount: number
  errorCount: number
  hostRestartCount: number
  maxConsecutiveFailures: number
  correctionCount: number
  interruptedCount: number
  cacheEligibleTurns: number
  totalInputTokens: number
  totalCacheReadTokens: number
  redactedCount: number
  flowFailedCount: number
  flowTimedOutCount: number
  maxRepeatedErrorCount: number
}

export interface SessionTelemetryDigest {
  collectorVersion?: number
  sourceKind: TelemetrySourceKind
  refId: string
  evidenceRef: string
  ownerBotId?: string
  deviceId?: string
  projectPath?: string
  engine?: string
  title?: string
  updatedAt: string
  closed: boolean
  terminalOutcome?: 'merged' | 'completed' | 'abandoned' | 'open'
  selfHealed?: boolean
  metrics: SessionTelemetryMetrics
  snippets: string[]
}

/** 计划内回收/关闭原因，严禁误报为异常 host_restart。 */
export const BENIGN_HOST_EXIT_REASONS = new Set([
  'version_recycle',
  'proxy_recycle',
  'graceful_close',
  'workspace_promote',
  'hot_update',
  'broker_updating',
])

/** Host 自省/治理工具集合：其输入输出可能引用历史记忆中的 `[REDACTED]`，跳过计数防自指递归。 */
export const HOST_INTROSPECTION_TOOLS = new Set([
  'read_history',
  'search_history',
  'get_memory',
  'update_memory',
  'explore_memory',
  'list_memory_topics',
  'read_memory_topic',
  'list_flows',
  'get_flow',
])

const ALLOWED_CHAT_FILES = new Set(['meta.json', 'events.jsonl', 'snapshot.json', 'remote-status.json'])
const ALLOWED_HOST_FILES = new Set(['meta.json', 'transcript.jsonl'])
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/
const CORRECTION_RE =
  /(?:不对|不是这样|错了|搞错了|重新来|别这样|不要这样|撤回|回滚|误判|误派|wrong|revert|undo|stop doing|not what i asked|don't do that)/i
const POSIX_HOME_RE = /(?:\/Users\/[^/\s"'`<>|]+|\/home\/[^/\s"'`<>|]+)(?=\/|\b)/g
const WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\\\s"'`<>|]+(?=\\|\b)/g

export function emptyTelemetryMetrics(): SessionTelemetryMetrics {
  return {
    turnCount: 0,
    userTurnCount: 0,
    errorCount: 0,
    hostRestartCount: 0,
    maxConsecutiveFailures: 0,
    correctionCount: 0,
    interruptedCount: 0,
    cacheEligibleTurns: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    redactedCount: 0,
    flowFailedCount: 0,
    flowTimedOutCount: 0,
    maxRepeatedErrorCount: 0,
  }
}

export function digestsPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'telemetry', 'digests.jsonl')
}

/** 物理白名单校验：仅允许只读采集 chats / host-agents 遥测文件，严禁触碰密钥/凭据目录或软链逃逸。 */
export function isAllowedTelemetryPath(brokerRoot: string, targetPath: string): boolean {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) return false
  const resolvedState = resolve(resolve(brokerRoot), 'state')
  const resolvedTarget = resolve(targetPath)

  const checkRel = (stateBase: string, candidate: string): boolean => {
    const rel = relative(stateBase, candidate)
    if (rel.length === 0 || rel.startsWith('..') || rel.includes(`..${sep}`)) return false
    const parts = rel.split(sep).filter(Boolean)
    if (parts.some(p => p === '.' || p === '..' || !SAFE_SEGMENT_RE.test(p))) return false
    if (parts.length === 3 && parts[0] === 'chats' && ALLOWED_CHAT_FILES.has(parts[2]!)) return true
    if (parts.length === 3 && parts[0] === 'host-agents' && ALLOWED_HOST_FILES.has(parts[2]!)) return true
    return false
  }
  if (!checkRel(resolvedState, resolvedTarget)) return false
  try {
    const realState = existsSync(resolvedState) ? realpathSync(resolvedState) : resolvedState
    if (existsSync(resolvedTarget)) return checkRel(realState, realpathSync(resolvedTarget))
    const parent = dirname(resolvedTarget)
    if (existsSync(parent)) return checkRel(realState, resolve(realpathSync(parent), basename(resolvedTarget)))
  } catch {
    return false
  }
  return true
}

export function sanitizeTelemetryText(input: string, homeDir?: string): string {
  if (input.length === 0) return ''
  let out = sanitizeMemoryText(input)
  const home = (homeDir ?? homedir()).trim().replace(/[\\/]+$/, '')
  if (home.length > 1) {
    out = out.split(home).join('~').split(home.replace(/\\/g, '/')).join('~')
  }
  return out.replace(POSIX_HOME_RE, '~').replace(WIN_HOME_RE, '~')
}

const LITERAL_REDACTED_REF_RE = /(?:`\[REDACTED\]`|'\[REDACTED\]'|"\[REDACTED\]")/g
const READ_ONLY_INSPECTION_KINDS = new Set(['read', 'search', 'list'])
const READ_ONLY_PROBE_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'glob',
  'read',
])
const READ_ONLY_SHELL_INSPECTION_RE =
  /^(?:(?:cd\s+[^;&|]+&&\s*)?)(?:git\s+(?:grep|diff|show|log)\b|rg\b|grep\b|egrep\b|fgrep\b)/i
const BENIGN_TERMINATION_RE =
  /\b(?:command was terminated by signal or cancel(?:l)?ed|terminated by signal|killed by signal|signal:\s*sig(?:term|kill|int)|process (?:was )?cancel(?:l)?ed)\b/i
const PROBE_NOT_FOUND_RE =
  /(?:file does not exist|no such file or directory|\benoent\b|path does not exist|directory does not exist|cannot find (?:the )?(?:file|path|directory)|does not exist)/i

export function countRedactedMarkers(text: string): number {
  if (!text.includes('[REDACTED]')) return 0
  let count = 0
  let idx = 0
  while (true) {
    const found = text.indexOf('[REDACTED]', idx)
    if (found === -1) break
    count += 1
    idx = found + '[REDACTED]'.length
  }
  return count
}

/** 统计真实脱敏污染标记：先剥离源码/文档中反引号或引号包裹的字面量讨论引用。 */
export function countPollutionRedactedMarkers(text: string): number {
  if (!text.includes('[REDACTED]')) return 0
  return countRedactedMarkers(text.replace(LITERAL_REDACTED_REF_RE, ''))
}

function extractRedactedSnippet(text: string, homeDir?: string, rawMatch = false): string | undefined {
  for (const line of text.split('\n')) {
    const hit = rawMatch ? countRedactedMarkers(line) : countPollutionRedactedMarkers(line)
    if (hit > 0) return `redacted:${sanitizeTelemetryText(line.trim(), homeDir).slice(0, 120)}`
  }
  return undefined
}

function isReadOnlyCodeInspectionTool(ev: Record<string, unknown>): boolean {
  const kind = typeof ev.kind === 'string' ? ev.kind.trim().toLowerCase() : ''
  if (READ_ONLY_INSPECTION_KINDS.has(kind)) return true
  if (kind === 'shell') {
    const detail = ev.detail && typeof ev.detail === 'object' ? (ev.detail as Record<string, unknown>) : undefined
    const cmd = typeof detail?.command === 'string' ? detail.command.trim() : ''
    if (cmd.length > 0 && READ_ONLY_SHELL_INSPECTION_RE.test(cmd)) return true
  }
  return false
}

function countToolMetadataRedactions(ev: Record<string, unknown>): { count: number; sample?: string; rawMatch?: boolean } {
  const readOnlyInspection = isReadOnlyCodeInspectionTool(ev)
  const detail = ev.detail && typeof ev.detail === 'object' ? (ev.detail as Record<string, unknown>) : undefined
  let detailCount = 0
  let sample: string | undefined
  let rawMatch = false
  if (detail !== undefined) {
    for (const key of ['path', 'cwd', 'url'] as const) {
      const val = detail[key]
      if (typeof val !== 'string' || val.length === 0) continue
      const c = countRedactedMarkers(val)
      if (c > 0) {
        detailCount += c
        if (sample === undefined) {
          sample = val
          rawMatch = true
        }
      }
    }
    if (!readOnlyInspection) {
      const cmd = detail.command
      if (typeof cmd === 'string' && cmd.length > 0) {
        const c = countPollutionRedactedMarkers(cmd)
        if (c > 0) {
          detailCount += c
          if (sample === undefined) sample = cmd
        }
      }
    }
  }
  if (detailCount > 0) return { count: detailCount, ...(sample !== undefined ? { sample } : {}), rawMatch }
  if (readOnlyInspection) return { count: 0 }
  const summary = typeof ev.summary === 'string' ? ev.summary : ''
  const summaryCount = countPollutionRedactedMarkers(summary)
  return summaryCount > 0 ? { count: summaryCount, sample: summary, rawMatch: false } : { count: 0 }
}

/** 识别主动终止/取消（如 manage_task(kill) 清理 IsDaemon 守护进程上报 exitCode=-1），不计入连续失败。 */
function isBenignToolTermination(ev: Record<string, unknown>, text: string): boolean {
  const status = typeof ev.status === 'string' ? ev.status.trim().toLowerCase() : ''
  if (status === 'canceled' || status === 'cancelled') return true
  const detail = ev.detail && typeof ev.detail === 'object' ? (ev.detail as Record<string, unknown>) : undefined
  if (detail?.exitCode === -1) return true
  return text.length > 0 && BENIGN_TERMINATION_RE.test(text)
}

/** 识别只读路径探测未命中（如 read_file 试探候选路径返回 file does not exist），避免误报连续工具失败。 */
function isReadOnlyProbeNotFound(ev: Record<string, unknown>, text: string): boolean {
  if (text.length === 0 || !PROBE_NOT_FOUND_RE.test(text)) return false
  const kind = typeof ev.kind === 'string' ? ev.kind.trim().toLowerCase() : ''
  if (READ_ONLY_INSPECTION_KINDS.has(kind)) return true
  const name = typeof ev.name === 'string' ? ev.name.trim().toLowerCase() : ''
  return READ_ONLY_PROBE_TOOL_NAMES.has(name)
}

export function capDigestBytes<T extends { title?: string; snippets: string[] }>(
  digest: T,
  maxBytes = MAX_DIGEST_BYTES,
): T {
  const clone: T = { ...digest, snippets: [...digest.snippets] }
  const sizeOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8')
  if (sizeOf(clone) <= maxBytes) return clone
  clone.snippets = clone.snippets.map(s => s.slice(0, 120))
  while (clone.snippets.length > 0 && sizeOf(clone) > maxBytes) clone.snippets.pop()
  if (clone.title !== undefined && sizeOf(clone) > maxBytes) clone.title = clone.title.slice(0, 64)
  return clone
}

/** 统计非计划内退出的 host 实例重启次数（硬过滤 version_recycle / proxy_recycle / graceful_close 等）。 */
export function countAbnormalHostRestarts(hostInstances: readonly unknown[]): number {
  if (hostInstances.length <= 1) return 0
  let abnormal = 0
  for (let i = 0; i < hostInstances.length - 1; i += 1) {
    const rec = hostInstances[i]
    if (rec !== null && typeof rec === 'object') {
      const obj = rec as Record<string, unknown>
      const reason =
        typeof obj.exitReason === 'string'
          ? obj.exitReason.trim().toLowerCase()
          : typeof obj.endReason === 'string'
            ? obj.endReason.trim().toLowerCase()
            : ''
      if (reason.length > 0 && BENIGN_HOST_EXIT_REASONS.has(reason)) continue
    }
    abnormal += 1
  }
  return abnormal
}

function readAllowedFileLimited(brokerRoot: string, filePath: string): string | null {
  if (!isAllowedTelemetryPath(brokerRoot, filePath) || !existsSync(filePath)) return null
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size === 0) return null
    const raw = readFileSync(filePath, 'utf8')
    return raw.length > MAX_READ_BYTES ? raw.slice(-MAX_READ_BYTES) : raw
  } catch {
    return null
  }
}

export function detectChatTerminalOutcome(
  brokerRoot: string,
  chatId: string,
  meta: Record<string, unknown>,
): { terminalOutcome: 'merged' | 'completed' | 'abandoned' | 'open'; selfHealed: boolean } {
  const archiveReason = typeof meta.archiveReason === 'string' ? meta.archiveReason : undefined
  if (archiveReason === 'merged') return { terminalOutcome: 'merged', selfHealed: true }
  if (archiveReason === 'completed') return { terminalOutcome: 'completed', selfHealed: true }
  const ws = meta.workspace && typeof meta.workspace === 'object' ? (meta.workspace as Record<string, unknown>) : undefined
  if (typeof ws?.mergedLocallyAt === 'string' && ws.mergedLocallyAt.trim().length > 0) {
    return { terminalOutcome: 'merged', selfHealed: true }
  }
  const rsRaw = readAllowedFileLimited(brokerRoot, join(brokerRoot, 'state', 'chats', chatId, 'remote-status.json'))
  if (rsRaw !== null) {
    try {
      const parsed = JSON.parse(rsRaw) as { pr?: { state?: unknown } }
      if (parsed?.pr?.state === 'merged') return { terminalOutcome: 'merged', selfHealed: true }
    } catch {
      // ignore invalid remote-status.json
    }
  }
  return archiveReason === 'abandoned'
    ? { terminalOutcome: 'abandoned', selfHealed: false }
    : { terminalOutcome: 'open', selfHealed: false }
}

function normalizeErrSig(msg: string, homeDir?: string): string {
  return sanitizeTelemetryText(msg, homeDir)
    .toLowerCase()
    .replace(/\b0x[0-9a-f]+\b/g, '#hex')
    .replace(/\b\d+\b/g, '#n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96)
}

function summarizeChatEvents(eventsRaw: string, homeDir?: string): { metrics: SessionTelemetryMetrics; snippets: string[] } {
  const metrics = emptyTelemetryMetrics()
  const snippets: string[] = []
  const errSigCounts = new Map<string, number>()
  const countedFailedToolIds = new Set<string>()
  const countedMetaRedactedToolIds = new Set<string>()
  let consecutiveFail = 0

  for (const line of eventsRaw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let ev: Record<string, unknown>
    try {
      const parsed = JSON.parse(trimmed) as { event?: Record<string, unknown> }
      if (!parsed.event || typeof parsed.event !== 'object') continue
      ev = parsed.event
    } catch {
      continue
    }
    const type = typeof ev.type === 'string' ? ev.type : ''
    if (type === 'user_message' || type === 'message') {
      const nested = ev.message && typeof ev.message === 'object' ? (ev.message as Record<string, unknown>) : undefined
      const role = type === 'user_message' ? 'user' : typeof nested?.role === 'string' ? nested.role : ev.role
      const text = typeof nested?.text === 'string' ? nested.text : typeof ev.text === 'string' ? ev.text : ''
      if (role === 'user') {
        metrics.userTurnCount += 1
        if (CORRECTION_RE.test(text)) {
          metrics.correctionCount += 1
          if (snippets.length < 3) snippets.push(`corr:${sanitizeTelemetryText(text, homeDir).slice(0, 120)}`)
        }
      }
    } else if (type === 'turn_state') {
      if (ev.state === 'idle') metrics.turnCount += 1
      else if (ev.state === 'interrupted') {
        metrics.turnCount += 1
        metrics.interruptedCount += 1
      }
    } else if (type === 'usage' || type === 'turn_end') {
      if (type === 'turn_end') {
        metrics.turnCount += 1
        if (ev.interrupted === true || ev.reason === 'interrupted') metrics.interruptedCount += 1
      }
      const usageObj = (type === 'usage' ? ev.turn : ev.usage) as Record<string, unknown> | undefined
      if (usageObj && typeof usageObj === 'object') {
        const inp = typeof usageObj.inputTokens === 'number' ? usageObj.inputTokens : 0
        const cr = typeof usageObj.cacheReadTokens === 'number' ? usageObj.cacheReadTokens : 0
        if (inp > 0) {
          metrics.cacheEligibleTurns += 1
          metrics.totalInputTokens += inp
          metrics.totalCacheReadTokens += cr
        }
      }
    } else if (type === 'error') {
      metrics.errorCount += 1
      const msg = typeof ev.message === 'string' ? ev.message : ''
      const redHits = countPollutionRedactedMarkers(msg)
      if (redHits > 0) {
        metrics.redactedCount += redHits
        const snip = extractRedactedSnippet(msg, homeDir)
        if (snip !== undefined && snippets.length < 4) snippets.push(snip)
      }
      const sig = normalizeErrSig(msg, homeDir)
      const next = (errSigCounts.get(sig) ?? 0) + 1
      errSigCounts.set(sig, next)
      if (next > metrics.maxRepeatedErrorCount) metrics.maxRepeatedErrorCount = next
      if (snippets.length < 4 && msg.length > 0) snippets.push(`err:${sanitizeTelemetryText(msg, homeDir).slice(0, 140)}`)
    } else if (type === 'tool_output' || type === 'tool_call') {
      const text = typeof ev.text === 'string' ? ev.text : typeof ev.output === 'string' ? ev.output : ''
      const toolId = typeof ev.id === 'string' && ev.id.length > 0 ? ev.id : undefined
      if (type === 'tool_call') {
        if (toolId === undefined || !countedMetaRedactedToolIds.has(toolId)) {
          const metaRed = countToolMetadataRedactions(ev)
          if (metaRed.count > 0) {
            if (toolId !== undefined) countedMetaRedactedToolIds.add(toolId)
            metrics.redactedCount += metaRed.count
            const snip = metaRed.sample !== undefined ? extractRedactedSnippet(metaRed.sample, homeDir, metaRed.rawMatch === true) : undefined
            if (snip !== undefined && snippets.length < 4) snippets.push(snip)
          }
        }
        if (!isReadOnlyCodeInspectionTool(ev)) {
          const outHits = countPollutionRedactedMarkers(text)
          if (outHits > 0) {
            metrics.redactedCount += outHits
            const snip = extractRedactedSnippet(text, homeDir)
            if (snip !== undefined && snippets.length < 4) snippets.push(snip)
          }
        }
      } else {
        const outHits = countPollutionRedactedMarkers(text)
        if (outHits > 0) {
          metrics.redactedCount += outHits
          const snip = extractRedactedSnippet(text, homeDir)
          if (snip !== undefined && snippets.length < 4) snippets.push(snip)
        }
      }
      if (ev.isError === true || ev.status === 'failed' || ev.status === 'error') {
        if (!isBenignToolTermination(ev, text) && !isReadOnlyProbeNotFound(ev, text)) {
          if (toolId === undefined || !countedFailedToolIds.has(toolId)) {
            if (toolId !== undefined) countedFailedToolIds.add(toolId)
            consecutiveFail += 1
            if (consecutiveFail > metrics.maxConsecutiveFailures) metrics.maxConsecutiveFailures = consecutiveFail
          }
        }
      } else if (ev.status === 'succeeded' || ev.status === 'completed' || ev.status === 'ok' || ev.isError === false) {
        consecutiveFail = 0
      }
    }
  }
  return { metrics, snippets }
}

/** 从 Host Agent transcript 提取脱敏指标，严格过滤自省工具中的 `[REDACTED]` 以防自指递归。 */
export function summarizeHostTranscriptEntries(
  entries: ReadonlyArray<Record<string, unknown>>,
  homeDir?: string,
): { metrics: SessionTelemetryMetrics; snippets: string[] } {
  const metrics = emptyTelemetryMetrics()
  const snippets: string[] = []
  let consecutiveFail = 0
  for (const entry of entries) {
    const kind = typeof entry.kind === 'string' ? entry.kind : ''
    if (kind === 'user') {
      metrics.userTurnCount += 1
      const text = typeof entry.text === 'string' ? entry.text : ''
      if (CORRECTION_RE.test(text)) {
        metrics.correctionCount += 1
        if (snippets.length < 3) snippets.push(`corr:${sanitizeTelemetryText(text, homeDir).slice(0, 120)}`)
      }
    } else if (kind === 'assistant') {
      metrics.turnCount += 1
      const toolCalls = Array.isArray(entry.toolCalls) ? (entry.toolCalls as Array<Record<string, unknown>>) : []
      for (const tc of toolCalls) {
        const name = typeof tc.name === 'string' ? tc.name.trim() : ''
        const isIntro = HOST_INTROSPECTION_TOOLS.has(name)
        if (!isIntro) {
          const outText = typeof tc.outputText === 'string' ? tc.outputText : ''
          const inText = typeof tc.inputJson === 'string' ? tc.inputJson : ''
          const reds = countPollutionRedactedMarkers(outText) + countPollutionRedactedMarkers(inText)
          if (reds > 0) {
            metrics.redactedCount += reds
            if (snippets.length < 4) snippets.push(`redacted:${sanitizeTelemetryText(outText || inText, homeDir).slice(0, 120)}`)
          }
        }
        if (tc.isError === true) {
          consecutiveFail += 1
          if (consecutiveFail > metrics.maxConsecutiveFailures) metrics.maxConsecutiveFailures = consecutiveFail
        } else {
          consecutiveFail = 0
        }
      }
      const usage = entry.usage as Record<string, unknown> | undefined
      if (usage && typeof usage === 'object') {
        const inp = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0
        const cr = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
        if (inp > 0) {
          metrics.cacheEligibleTurns += 1
          metrics.totalInputTokens += inp
          metrics.totalCacheReadTokens += cr
        }
      }
    } else if (kind === 'error') {
      metrics.errorCount += 1
      const msg = typeof entry.message === 'string' ? entry.message : ''
      metrics.redactedCount += countPollutionRedactedMarkers(msg)
      if (snippets.length < 4 && msg.length > 0) snippets.push(`err:${sanitizeTelemetryText(msg, homeDir).slice(0, 140)}`)
    }
  }
  return { metrics, snippets }
}

export function appendSessionDigest(brokerRoot: string, digest: SessionTelemetryDigest): SessionTelemetryDigest {
  const capped = capDigestBytes<SessionTelemetryDigest>(digest)
  const dir = join(brokerRoot, 'state', 'telemetry')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = digestsPath(brokerRoot)
  appendFileSync(file, `${JSON.stringify(capped)}\n`, 'utf8')
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter(l => l.trim().length > 0)
    if (lines.length > MAX_DIGEST_LINES) {
      atomicWriteFileSync(file, `${lines.slice(-MAX_DIGEST_LINES).join('\n')}\n`)
    }
  } catch {
    // best-effort trim
  }
  return capped
}

export function readSessionDigests(brokerRoot: string, afterUpdatedAt?: string): SessionTelemetryDigest[] {
  const file = digestsPath(brokerRoot)
  if (!existsSync(file)) return []
  try {
    const out: SessionTelemetryDigest[] = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = JSON.parse(trimmed) as Partial<SessionTelemetryDigest>
        if (!parsed.sourceKind || !parsed.refId || !parsed.evidenceRef || !parsed.updatedAt || !parsed.metrics) continue
        if (afterUpdatedAt && afterUpdatedAt.length > 0 && parsed.updatedAt <= afterUpdatedAt) continue
        out.push(parsed as SessionTelemetryDigest)
      } catch {
        continue
      }
    }
    return out
  } catch {
    return []
  }
}

/** 阶段 1 轻采集（chat.closed / task.archived）：只读尾读生成 <=1.5KB Digest 写入 digests.jsonl，绝不直出提案。 */
export function captureChatSessionDigest(
  brokerRoot: string,
  chatId: string,
  options: { now?: Date; homeDir?: string; deviceId?: string } = {},
): SessionTelemetryDigest | null {
  const metaRaw = readAllowedFileLimited(brokerRoot, join(brokerRoot, 'state', 'chats', chatId, 'meta.json'))
  if (metaRaw === null) return null
  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(metaRaw) as Record<string, unknown>
  } catch {
    return null
  }
  // 硬防自指：跳过遥测/巡检产出的 Finding Plan Task 与 Cron Scout 会话，阻断失败后二次喂回遥测的递归循环
  if (meta.findingMeta !== undefined || meta.cronScout === true) return null
  const eventsRaw = readAllowedFileLimited(brokerRoot, join(brokerRoot, 'state', 'chats', chatId, 'events.jsonl'))
  const { metrics, snippets } =
    eventsRaw !== null
      ? summarizeChatEvents(eventsRaw, options.homeDir)
      : { metrics: emptyTelemetryMetrics(), snippets: [] as string[] }
  metrics.hostRestartCount = countAbnormalHostRestarts(Array.isArray(meta.hostInstances) ? meta.hostInstances : [])
  const { terminalOutcome, selfHealed } = detectChatTerminalOutcome(brokerRoot, chatId, meta)
  const rawProj = typeof meta.projectPath === 'string' && meta.projectPath.trim().length > 0 ? meta.projectPath.trim() : undefined
  const engine =
    typeof meta.engine === 'string' && meta.engine.length > 0
      ? meta.engine
      : typeof meta.engineExt === 'string' && meta.engineExt.length > 0
        ? meta.engineExt
        : undefined
  const orch = meta.orchestrator && typeof meta.orchestrator === 'object' ? (meta.orchestrator as Record<string, unknown>) : undefined
  const ownerBotId = typeof orch?.botId === 'string' && orch.botId.trim().length > 0 ? orch.botId.trim() : undefined
  const deviceId =
    typeof options.deviceId === 'string' && options.deviceId.trim().length > 0
      ? options.deviceId.trim()
      : typeof orch?.deviceId === 'string' && orch.deviceId.trim().length > 0
        ? orch.deviceId.trim()
        : undefined
  const title =
    typeof meta.title === 'string' && meta.title.trim().length > 0
      ? sanitizeTelemetryText(meta.title.trim(), options.homeDir).slice(0, 120)
      : undefined
  const updatedAt = typeof meta.updatedAt === 'string' && meta.updatedAt.length > 0 ? meta.updatedAt : (options.now ?? new Date()).toISOString()

  return appendSessionDigest(brokerRoot, {
    collectorVersion: DIGEST_COLLECTOR_VERSION,
    sourceKind: 'chat',
    refId: chatId,
    evidenceRef: `chat:${chatId}`,
    ...(ownerBotId !== undefined ? { ownerBotId } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(rawProj !== undefined ? { projectPath: rawProj } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(title !== undefined ? { title } : {}),
    updatedAt,
    closed: typeof meta.closedAt === 'string' && meta.closedAt.length > 0,
    terminalOutcome,
    selfHealed,
    metrics,
    snippets,
  })
}

/** 阶段 1 轻采集（flow.run_completed）：只读记录 <=1.5KB Digest 写入 digests.jsonl，绝不单次运行直出提案。 */
export function captureFlowRunDigest(
  brokerRoot: string,
  run: ScenarioFlowRunRecord,
  options: { projectPath?: string; homeDir?: string; deviceId?: string } = {},
): SessionTelemetryDigest {
  const metrics = emptyTelemetryMetrics()
  metrics.turnCount = Math.max(1, run.stepResults.length)
  if (run.status === 'failed') {
    metrics.flowFailedCount = 1
    metrics.maxConsecutiveFailures = 1
  } else if (run.status === 'timed_out') {
    metrics.flowTimedOutCount = 1
    metrics.maxConsecutiveFailures = 1
  }
  const snippets: string[] = []
  if (run.error && run.error.trim().length > 0) {
    snippets.push(`flowErr:${sanitizeTelemetryText(run.error, options.homeDir).slice(0, 140)}`)
  }
  const succeeded = run.status === 'silent' || run.status === 'notified' || run.status === 'skipped'
  const ownerBotId = run.botId.trim().length > 0 ? run.botId.trim() : undefined
  const deviceId = typeof options.deviceId === 'string' && options.deviceId.trim().length > 0 ? options.deviceId.trim() : undefined
  return appendSessionDigest(brokerRoot, {
    collectorVersion: DIGEST_COLLECTOR_VERSION,
    sourceKind: 'flow_run',
    refId: `${run.flowId}:${run.runId}`,
    evidenceRef: `flow:${run.flowId}:${run.runId}`,
    ...(ownerBotId !== undefined ? { ownerBotId } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(options.projectPath !== undefined ? { projectPath: options.projectPath } : {}),
    title: `Flow ${run.flowId} (${run.status})`,
    updatedAt: run.finishedAt ?? run.startedAt,
    closed: true,
    terminalOutcome: succeeded ? 'completed' : 'open',
    selfHealed: succeeded,
    metrics,
    snippets,
  })
}
