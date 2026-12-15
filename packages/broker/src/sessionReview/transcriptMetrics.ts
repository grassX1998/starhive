import {
  countRedactedMarkers,
  sanitizeReviewText,
  type SanitizeReviewOptions,
} from './sanitizer.js'
import {
  DCP_MICRO_SPAN_MAX_SEQ,
  type SessionTelemetryMetrics,
} from './signalGate.js'

export const CORRECTION_RE =
  /(?:不对|不是这样|错了|搞错了|重新来|别这样|不要这样|撤回|回滚|误判|误派|wrong|revert|undo|stop doing|not what i asked|don't do that)/i

/**
 * 写入任务/会话 user 通道的系统自动注入提示前缀（来源：`triggerHelpers.ts`、`subtaskTriggers.ts`、
 * `autopilotPrompts.ts`、`managerParts/subtasks.ts`、`managerParts/taskIntentOps.ts`、`specLoopPolicy.ts`）。
 */
export const SYSTEM_INJECTED_USER_MESSAGE_PREFIXES: readonly string[] = [
  '[Starhive 自唤醒通知',
  '[Starhive 自动托管',
  '[Starhive Subtask 生命周期通知',
  '[Starhive Subtask 约束]',
  '[Starhive 任务意图热切换',
  '[Spec-Loop PLAN ·',
  '[Spec-Loop BUILD ·',
]

/**
 * 判断写入 user 消息通道的文本是否为系统自动注入的通知/托管/自唤醒提示。
 * 仅匹配行首前缀（忽略前导空白），不影响真实用户在正文中提及这些标识的正常判定。
 */
export function isSystemInjectedUserMessage(text: string): boolean {
  const trimmed = text.trimStart()
  if (trimmed.length === 0) return false
  return SYSTEM_INJECTED_USER_MESSAGE_PREFIXES.some(prefix => trimmed.startsWith(prefix))
}

export const USELESS_EVENT_REPLY_RE =
  /(?:无需操作|暂无需要处理|已收到|无需进一步|no action needed|nothing to do|all good|acknowledged)/i

const DECISION_NAG_SOURCE_RE = /(?:decision|confirm|approval|question)/i
const DECISION_NAG_TEXT_RE =
  /(?:待决策|待确认|等待确认|等待审批|仍等待|尚未确认|再次提醒|请尽快确认|decision_needed|awaiting_confirmation|pending.*decision|still waiting.*confirm)/i

const ORPHAN_TASK_EVIDENCE_RE =
  /(?:未找到.*任务|任务不存在|已归档|不在.*状态板|无此任务|不属于.*领地|孤儿任务|task not found|not_found|does not exist|already archived|unknown task|orphan)/i

/** HostAgent 自身提案管理与历史自省类控制面工具：直接读写内部元数据，不经子进程 redactor 管道。 */
const HOST_INTROSPECTION_TOOLS = new Set([
  'get_proposal',
  'list_proposals',
  'approve_proposal',
  'reject_proposal',
  'read_history',
  'search_history',
])

export function emptyMetrics(): SessionTelemetryMetrics {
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
    eventTurnCount: 0,
    uselessEventTurnCount: 0,
    redactedCount: 0,
    cronFailedCount: 0,
    cronTimedOutCount: 0,
    maxRepeatedErrorCount: 0,
    compressionSpanCount: 0,
    microCompressionSpanCount: 0,
    dcpLlmFallbackCount: 0,
    staleDecisionNagCount: 0,
    orphanTaskErrorWakeupCount: 0,
    cronApprovalBlockedCount: 0,
    maxContextRatio: 0,
    brokerDiagErrorCount: 0,
    recoveredAtEnd: false,
  }
}

/** 归一化错误签名：去除数字/十六进制/空白抖动，用于识别单会话同签名重试风暴。 */
export function normalizeErrorSignature(
  kind: string | undefined,
  message: string,
  sanitizeOpts: SanitizeReviewOptions = {},
): string {
  const cleaned = sanitizeReviewText(message, sanitizeOpts)
    .toLowerCase()
    .replace(/\b0x[0-9a-f]+\b/g, '#hex')
    .replace(/\b[0-9a-f]{8,}\b/g, '#id')
    .replace(/\b\d+\b/g, '#n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96)
  return `${kind ?? 'error'}:${cleaned || 'empty'}`
}

/**
 * 解析 compressions.json，统计增量窗口（`endSeq > sinceSeq`）内的新增 span 数、
 * <=4 seq 微碎片数与 LLM 降级确定性摘要次数，避免全量历史压缩记录在后续增量扫描中重复告警。
 */
export function summarizeCompressionSpans(
  rawJson: string,
  sinceSeq = 0,
): {
  total: number
  micro: number
  deterministicFallback: number
} {
  try {
    const parsed = JSON.parse(rawJson) as unknown
    if (!Array.isArray(parsed)) return { total: 0, micro: 0, deterministicFallback: 0 }
    const cutoff = Number.isFinite(sinceSeq) && sinceSeq > 0 ? sinceSeq : 0
    let total = 0
    let micro = 0
    let deterministicFallback = 0
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const startSeq = typeof rec.startSeq === 'number' ? rec.startSeq : NaN
      const endSeq = typeof rec.endSeq === 'number' ? rec.endSeq : NaN
      if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq) || endSeq < startSeq) continue
      if (cutoff > 0 && endSeq <= cutoff) continue
      total += 1
      if (endSeq - startSeq + 1 <= DCP_MICRO_SPAN_MAX_SEQ) {
        micro += 1
      }
      if (rec.source === 'deterministic') {
        deterministicFallback += 1
      }
    }
    return { total, micro, deterministicFallback }
  } catch {
    return { total: 0, micro: 0, deterministicFallback: 0 }
  }
}

/**
 * 从 HostAgent / Bot transcript 条目提取结构化遥测指标与脱敏片段。
 * 供 `sessionReview/collector.ts` 与 `flow/sessionReviewer.ts` 共同复用。
 */
export function summarizeHostTranscriptEntries(
  entries: ReadonlyArray<Record<string, unknown>>,
  sanitizeOpts: SanitizeReviewOptions = {},
): { metrics: SessionTelemetryMetrics; snippets: string[] } {
  const metrics = emptyMetrics()
  const snippets: string[] = []
  const errorSigCounts = new Map<string, number>()
  const decisionNagCounts = new Map<string, number>()
  let consecutiveFail = 0
  let lastTaskErrorEvent: { chatId?: string; summary: string } | null = null
  let lastOutcome: 'none' | 'clean' | 'failed' = 'none'

  const trackDecisionNag = (key: string): void => {
    const next = (decisionNagCounts.get(key) ?? 0) + 1
    decisionNagCounts.set(key, next)
    if (next > (metrics.staleDecisionNagCount ?? 0)) {
      metrics.staleDecisionNagCount = next
    }
  }

  for (const entry of entries) {
    const kind = typeof entry.kind === 'string' ? entry.kind : ''
    if (kind === 'user') {
      lastTaskErrorEvent = null
      const text = typeof entry.text === 'string' ? entry.text : ''
      if (!isSystemInjectedUserMessage(text)) {
        metrics.userTurnCount += 1
        if (CORRECTION_RE.test(text)) {
          metrics.correctionCount += 1
          if (snippets.length < 3) {
            snippets.push(`corr:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
          }
        }
      }
    } else if (kind === 'assistant') {
      metrics.turnCount += 1
      const text = typeof entry.text === 'string' ? entry.text : ''
      const toolCalls = Array.isArray(entry.toolCalls)
        ? (entry.toolCalls as Array<Record<string, unknown>>)
        : []
      const toolOutputs: string[] = []
      for (const tc of toolCalls) {
        const toolName = typeof tc.name === 'string' ? tc.name : ''
        const outText = typeof tc.outputText === 'string' ? tc.outputText : ''
        if (outText.length > 0) toolOutputs.push(outText)
        if (!HOST_INTROSPECTION_TOOLS.has(toolName)) {
          const redactions = countRedactedMarkers(outText)
          if (redactions > 0) {
            metrics.redactedCount += redactions
            if (snippets.length < 4) {
              snippets.push(
                `redacted:${sanitizeReviewText(outText, sanitizeOpts).slice(0, 120)}`,
              )
            }
          }
        }
        if (tc.isError === true) {
          consecutiveFail += 1
          if (consecutiveFail > metrics.maxConsecutiveFailures) {
            metrics.maxConsecutiveFailures = consecutiveFail
          }
        } else {
          consecutiveFail = 0
        }
      }
      lastOutcome = consecutiveFail === 0 ? 'clean' : 'failed'
      const usage = entry.usage as Record<string, unknown> | undefined
      if (usage && typeof usage === 'object') {
        const inp = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0
        const cacheRead = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
        if (inp > 0) {
          metrics.cacheEligibleTurns += 1
          metrics.totalInputTokens += inp
          metrics.totalCacheReadTokens += cacheRead
        }
      }
      if (entry.origin === 'event') {
        metrics.eventTurnCount += 1
        if (
          toolCalls.length === 0 &&
          (text.trim().length <= 120 || USELESS_EVENT_REPLY_RE.test(text))
        ) {
          metrics.uselessEventTurnCount += 1
        }
        if (DECISION_NAG_TEXT_RE.test(text)) {
          const related = Array.isArray(entry.relatedTasks)
            ? (entry.relatedTasks as Array<Record<string, unknown>>)
            : []
          const firstChatId =
            related.length > 0 && typeof related[0]?.chatId === 'string'
              ? related[0].chatId
              : 'event-reply'
          trackDecisionNag(`assistant:${firstChatId}`)
        }
        if (lastTaskErrorEvent !== null) {
          const combinedToolOut = toolOutputs.join('\n')
          const missingChatId = lastTaskErrorEvent.chatId === undefined
          const orphanEvidence =
            ORPHAN_TASK_EVIDENCE_RE.test(text) || ORPHAN_TASK_EVIDENCE_RE.test(combinedToolOut)
          const dismissiveNoOp = toolCalls.length === 0 && USELESS_EVENT_REPLY_RE.test(text)
          if (missingChatId || orphanEvidence || dismissiveNoOp) {
            metrics.orphanTaskErrorWakeupCount = (metrics.orphanTaskErrorWakeupCount ?? 0) + 1
            if (snippets.length < 4) {
              snippets.push(
                `orphan_error:${sanitizeReviewText(text || lastTaskErrorEvent.summary, sanitizeOpts).slice(0, 120)}`,
              )
            }
          }
        }
      }
      lastTaskErrorEvent = null
    } else if (kind === 'system_event') {
      const source = typeof entry.source === 'string' ? entry.source : ''
      const summary = typeof entry.summary === 'string' ? entry.summary : ''
      const chatId =
        typeof entry.chatId === 'string' && entry.chatId.trim().length > 0
          ? entry.chatId.trim()
          : undefined
      lastTaskErrorEvent =
        source === 'task.error' ? { summary, ...(chatId !== undefined ? { chatId } : {}) } : null
      if (DECISION_NAG_SOURCE_RE.test(source) || DECISION_NAG_TEXT_RE.test(summary)) {
        const nagKey = chatId ?? normalizeErrorSignature(source || 'decision', summary, sanitizeOpts)
        trackDecisionNag(`sys:${nagKey}`)
      }
    } else if (kind === 'error') {
      metrics.errorCount += 1
      lastOutcome = 'failed'
      const msg = typeof entry.message === 'string' ? entry.message : ''
      metrics.redactedCount += countRedactedMarkers(msg)
      const sig = normalizeErrorSignature('host_error', msg, sanitizeOpts)
      const nextCount = (errorSigCounts.get(sig) ?? 0) + 1
      errorSigCounts.set(sig, nextCount)
      if (nextCount > (metrics.maxRepeatedErrorCount ?? 0)) {
        metrics.maxRepeatedErrorCount = nextCount
      }
      if (snippets.length < 4 && msg.length > 0) {
        snippets.push(`err:${sanitizeReviewText(msg, sanitizeOpts).slice(0, 140)}`)
      }
    }
  }

  metrics.recoveredAtEnd = lastOutcome === 'clean'
  return { metrics, snippets }
}

/**
 * 解析 chat `events.jsonl` 原始文本，兼容真实嵌套 `message`、`turn_state`、`usage`、`tool_call`
 * 与历史 `user_message` / `turn_end` 事件，提取结构化遥测指标与脱敏片段。
 */
export function summarizeChatEventsJsonl(
  eventsRaw: string,
  options: {
    isCronChat: boolean
    sanitizeOpts?: SanitizeReviewOptions
  },
): { metrics: SessionTelemetryMetrics; snippets: string[] } {
  const sanitizeOpts = options.sanitizeOpts ?? {}
  const metrics = emptyMetrics()
  const snippets: string[] = []
  let consecutiveFail = 0
  let errorInCurrentTurn = false
  let lastOutcome: 'none' | 'clean' | 'failed' = 'none'
  const errorSigCounts = new Map<string, number>()
  const pendingApprovals = new Set<string>()
  let expiredApprovals = 0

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
      const nested =
        ev.message && typeof ev.message === 'object'
          ? (ev.message as Record<string, unknown>)
          : undefined
      const role =
        type === 'user_message'
          ? 'user'
          : typeof nested?.role === 'string'
            ? nested.role
            : ev.role
      const text =
        typeof nested?.text === 'string'
          ? nested.text
          : typeof ev.text === 'string'
            ? ev.text
            : ''
      if (role === 'user') {
        errorInCurrentTurn = false
        if (!isSystemInjectedUserMessage(text)) {
          metrics.userTurnCount += 1
          if (CORRECTION_RE.test(text)) {
            metrics.correctionCount += 1
            if (snippets.length < 3) {
              snippets.push(`corr:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
            }
          }
        }
      } else if (role === 'assistant') {
        if (!errorInCurrentTurn && consecutiveFail === 0) {
          lastOutcome = 'clean'
        }
      }
    } else if (type === 'turn_state') {
      if (ev.state === 'running') {
        errorInCurrentTurn = false
      } else if (ev.state === 'idle') {
        metrics.turnCount += 1
        lastOutcome = errorInCurrentTurn || consecutiveFail > 0 ? 'failed' : 'clean'
      } else if (ev.state === 'interrupted') {
        metrics.turnCount += 1
        metrics.interruptedCount += 1
        lastOutcome = 'failed'
      }
    } else if (type === 'usage') {
      const turnUsage =
        ev.turn && typeof ev.turn === 'object'
          ? (ev.turn as Record<string, unknown>)
          : undefined
      if (turnUsage !== undefined) {
        const inp = typeof turnUsage.inputTokens === 'number' ? turnUsage.inputTokens : 0
        const cacheRead =
          typeof turnUsage.cacheReadTokens === 'number' ? turnUsage.cacheReadTokens : 0
        if (inp > 0) {
          metrics.cacheEligibleTurns += 1
          metrics.totalInputTokens += inp
          metrics.totalCacheReadTokens += cacheRead
        }
      }
      const ctx =
        ev.context && typeof ev.context === 'object'
          ? (ev.context as Record<string, unknown>)
          : undefined
      if (ctx !== undefined) {
        const used = typeof ctx.usedTokens === 'number' ? ctx.usedTokens : 0
        const limit = typeof ctx.limitTokens === 'number' ? ctx.limitTokens : 0
        if (used > 0 && limit > 0) {
          const ratio = used / limit
          if (ratio > (metrics.maxContextRatio ?? 0)) {
            metrics.maxContextRatio = ratio
          }
        }
      }
    } else if (type === 'turn_end') {
      metrics.turnCount += 1
      const interrupted = ev.interrupted === true || ev.reason === 'interrupted'
      if (interrupted) {
        metrics.interruptedCount += 1
        lastOutcome = 'failed'
      } else {
        lastOutcome = errorInCurrentTurn || consecutiveFail > 0 ? 'failed' : 'clean'
      }
      const usage = ev.usage as Record<string, unknown> | undefined
      if (usage && typeof usage === 'object') {
        const inp = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0
        const cacheRead = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
        if (inp > 0) {
          metrics.cacheEligibleTurns += 1
          metrics.totalInputTokens += inp
          metrics.totalCacheReadTokens += cacheRead
        }
      }
    } else if (type === 'error') {
      metrics.errorCount += 1
      errorInCurrentTurn = true
      lastOutcome = 'failed'
      const msg = typeof ev.message === 'string' ? ev.message : ''
      const kind = typeof ev.kind === 'string' ? ev.kind : 'error'
      metrics.redactedCount += countRedactedMarkers(msg)
      const sig = normalizeErrorSignature(kind, msg, sanitizeOpts)
      const nextCount = (errorSigCounts.get(sig) ?? 0) + 1
      errorSigCounts.set(sig, nextCount)
      if (nextCount > (metrics.maxRepeatedErrorCount ?? 0)) {
        metrics.maxRepeatedErrorCount = nextCount
      }
      if (snippets.length < 4 && msg.length > 0) {
        snippets.push(`err:${sanitizeReviewText(msg, sanitizeOpts).slice(0, 140)}`)
      }
    } else if (type === 'tool_output' || type === 'tool_call') {
      const text =
        typeof ev.text === 'string'
          ? ev.text
          : typeof ev.output === 'string'
            ? ev.output
            : ''
      const redactions = countRedactedMarkers(text)
      if (redactions > 0) {
        metrics.redactedCount += redactions
        if (snippets.length < 4) {
          snippets.push(`redacted:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
        }
      }
      if (ev.isError === true || ev.status === 'failed' || ev.status === 'error') {
        consecutiveFail += 1
        lastOutcome = 'failed'
        if (consecutiveFail > metrics.maxConsecutiveFailures) {
          metrics.maxConsecutiveFailures = consecutiveFail
        }
      } else if (
        ev.status === 'succeeded' ||
        ev.status === 'completed' ||
        ev.status === 'ok' ||
        ev.isError === false
      ) {
        consecutiveFail = 0
      }
    } else if (type === 'approval_req') {
      const reqId = typeof ev.requestId === 'string' ? ev.requestId : `anon-${pendingApprovals.size}`
      pendingApprovals.add(reqId)
    } else if (type === 'approval_res') {
      const reqId = typeof ev.requestId === 'string' ? ev.requestId : ''
      if (reqId.length > 0) pendingApprovals.delete(reqId)
      if (ev.status === 'expired') expiredApprovals += 1
    }
  }

  metrics.recoveredAtEnd = lastOutcome === 'clean'

  if (options.isCronChat && (pendingApprovals.size > 0 || expiredApprovals > 0)) {
    metrics.cronApprovalBlockedCount =
      (metrics.cronApprovalBlockedCount ?? 0) + pendingApprovals.size + expiredApprovals
  }

  metrics.recoveredAtEnd = lastOutcome === 'clean'
  return { metrics, snippets }
}

/**
 * 已 compact 截断 events.jsonl 后的 snapshot.json 兜底解析：
 * 从 messages、turnState、usage、pending 中提取核心遥测指标与脱敏片段。
 */
export function summarizeChatSnapshotJson(
  snapshotRaw: string,
  options: {
    isCronChat: boolean
    sanitizeOpts?: SanitizeReviewOptions
  },
): { metrics: SessionTelemetryMetrics; snippets: string[] } {
  const sanitizeOpts = options.sanitizeOpts ?? {}
  const metrics = emptyMetrics()
  const snippets: string[] = []

  let snap: Record<string, unknown>
  try {
    const parsed = JSON.parse(snapshotRaw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { metrics, snippets }
    }
    snap = parsed as Record<string, unknown>
  } catch {
    return { metrics, snippets }
  }

  let lastMessageRole = ''
  if (Array.isArray(snap.messages)) {
    for (const item of snap.messages) {
      if (item === null || typeof item !== 'object') continue
      const msg = item as Record<string, unknown>
      const role = typeof msg.role === 'string' ? msg.role : ''
      const text = typeof msg.text === 'string' ? msg.text : ''
      if (role.length > 0) lastMessageRole = role
      if (role === 'user') {
        if (!isSystemInjectedUserMessage(text)) {
          metrics.userTurnCount += 1
          if (CORRECTION_RE.test(text)) {
            metrics.correctionCount += 1
            if (snippets.length < 3) {
              snippets.push(`corr:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
            }
          }
        }
      } else if (role === 'assistant') {
        metrics.turnCount += 1
      }
    }
  }

  if (Array.isArray(snap.runningTools)) {
    for (const item of snap.runningTools) {
      if (item === null || typeof item !== 'object') continue
      const tool = item as Record<string, unknown>
      const text = typeof tool.output === 'string' ? tool.output : ''
      const redactions = countRedactedMarkers(text)
      if (redactions > 0) {
        metrics.redactedCount += redactions
        if (snippets.length < 4) {
          snippets.push(`redacted:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
        }
      }
    }
  }

  if (snap.turnState === 'interrupted') {
    metrics.interruptedCount += 1
    if (metrics.turnCount === 0) metrics.turnCount = 1
    metrics.recoveredAtEnd = false
  } else {
    metrics.recoveredAtEnd = lastMessageRole === 'assistant' && snap.turnState !== 'running'
  }

  const usage =
    snap.usage !== null && typeof snap.usage === 'object' && !Array.isArray(snap.usage)
      ? (snap.usage as Record<string, unknown>)
      : undefined
  if (usage !== undefined) {
    const turnUsage =
      usage.turn !== null && typeof usage.turn === 'object' && !Array.isArray(usage.turn)
        ? (usage.turn as Record<string, unknown>)
        : undefined
    if (turnUsage !== undefined) {
      const inp = typeof turnUsage.inputTokens === 'number' ? turnUsage.inputTokens : 0
      const cacheRead = typeof turnUsage.cacheReadTokens === 'number' ? turnUsage.cacheReadTokens : 0
      if (inp > 0) {
        metrics.cacheEligibleTurns += 1
        metrics.totalInputTokens += inp
        metrics.totalCacheReadTokens += cacheRead
      }
    }
    const ctx =
      usage.context !== null && typeof usage.context === 'object' && !Array.isArray(usage.context)
        ? (usage.context as Record<string, unknown>)
        : undefined
    if (ctx !== undefined) {
      const used = typeof ctx.usedTokens === 'number' ? ctx.usedTokens : 0
      const limit = typeof ctx.limitTokens === 'number' ? ctx.limitTokens : 0
      if (used > 0 && limit > 0) {
        const ratio = used / limit
        if (ratio > (metrics.maxContextRatio ?? 0)) {
          metrics.maxContextRatio = ratio
        }
      }
    }
  }

  if (options.isCronChat && Array.isArray(snap.pending) && snap.pending.length > 0) {
    metrics.cronApprovalBlockedCount =
      (metrics.cronApprovalBlockedCount ?? 0) + snap.pending.length
  }

  return { metrics, snippets }
}
