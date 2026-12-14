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

export const USELESS_EVENT_REPLY_RE =
  /(?:无需操作|暂无需要处理|已收到|无需进一步|no action needed|nothing to do|all good|acknowledged)/i

const DECISION_REMINDER_RE =
  /(?:待决策|待你拍板|等待决策|等待确认|等待审批|请拍板|问题卡|pending decision|needs? your decision)/i

const STALE_DECISION_EVIDENCE_RE =
  /(?:已解决|已处理|已关闭|已过期|已自动恢复|已无待决策|无待决策|不再等待|无需拍板|already resolved|already handled|no pending decision|decision.*stale|expired)/i

const STALE_DECISION_USER_RE =
  /(?:早就?处理|已经?处理|早就?解决|已经?解决|早就?点过|过时了|不需要了|别再提醒|already handled|already resolved|stale)/i

const ORPHAN_TASK_EVIDENCE_RE =
  /(?:未找到.*任务|任务不存在|已归档|不在.*状态板|无此任务|不属于.*领地|孤儿任务|task not found|not_found|does not exist|already archived|unknown task|orphan)/i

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
    deterministicCompressionSpanCount: 0,
    staleDecisionReminderCount: 0,
    orphanTaskErrorWakeupCount: 0,
    cronApprovalBlockedCount: 0,
    maxContextRatio: 0,
    brokerDiagErrorCount: 0,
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

/** 解析 compressions.json，统计总 span 数、<=4 seq 微碎片数与确定性降级兜底数。 */
export function summarizeCompressionSpans(rawJson: string): {
  total: number
  micro: number
  deterministic: number
  fallbackReasons: string[]
} {
  try {
    const parsed = JSON.parse(rawJson) as unknown
    if (!Array.isArray(parsed)) return { total: 0, micro: 0, deterministic: 0, fallbackReasons: [] }
    let total = 0
    let micro = 0
    let deterministic = 0
    const reasonSet = new Set<string>()
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const startSeq = typeof rec.startSeq === 'number' ? rec.startSeq : NaN
      const endSeq = typeof rec.endSeq === 'number' ? rec.endSeq : NaN
      if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq) || endSeq < startSeq) continue
      total += 1
      if (endSeq - startSeq + 1 <= DCP_MICRO_SPAN_MAX_SEQ) {
        micro += 1
      }
      if (rec.source === 'deterministic') {
        const reason = typeof rec.fallbackReason === 'string' ? rec.fallbackReason.trim() : ''
        if (reason !== 'micro_span_concat') {
          deterministic += 1
          if (reason.length > 0 && reasonSet.size < 3) {
            reasonSet.add(reason.slice(0, 64))
          }
        }
      }
    }
    return { total, micro, deterministic, fallbackReasons: [...reasonSet] }
  } catch {
    return { total: 0, micro: 0, deterministic: 0, fallbackReasons: [] }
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
  let consecutiveFail = 0
  let lastSystemEvent: { source: string; chatId?: string; summary: string } | null = null
  let lastAssistantWasDecisionReminder = false
  const remindedDecisionKeys = new Set<string>()

  for (const entry of entries) {
    const kind = typeof entry.kind === 'string' ? entry.kind : ''
    if (kind === 'system_event') {
      const source = typeof entry.source === 'string' ? entry.source : ''
      const summary = typeof entry.summary === 'string' ? entry.summary : ''
      const chatId =
        typeof entry.chatId === 'string' && entry.chatId.trim().length > 0
          ? entry.chatId.trim()
          : undefined
      lastSystemEvent = { source, summary, ...(chatId !== undefined ? { chatId } : {}) }
    } else if (kind === 'user') {
      metrics.userTurnCount += 1
      const text = typeof entry.text === 'string' ? entry.text : ''
      metrics.redactedCount += countRedactedMarkers(text)
      if (lastAssistantWasDecisionReminder && STALE_DECISION_USER_RE.test(text)) {
        metrics.staleDecisionReminderCount = (metrics.staleDecisionReminderCount ?? 0) + 1
        if (snippets.length < 4) {
          snippets.push(`stale_decision:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
        }
      }
      lastAssistantWasDecisionReminder = false
      remindedDecisionKeys.clear()
      lastSystemEvent = null
      if (CORRECTION_RE.test(text)) {
        metrics.correctionCount += 1
        if (snippets.length < 3) {
          snippets.push(`corr:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
        }
      }
    } else if (kind === 'assistant') {
      metrics.turnCount += 1
      const text = typeof entry.text === 'string' ? entry.text : ''
      metrics.redactedCount += countRedactedMarkers(text)
      const toolCalls = Array.isArray(entry.toolCalls)
        ? (entry.toolCalls as Array<Record<string, unknown>>)
        : []
      const toolOutputs: string[] = []
      for (const tc of toolCalls) {
        const outText = typeof tc.outputText === 'string' ? tc.outputText : ''
        const inText = typeof tc.inputJson === 'string' ? tc.inputJson : ''
        if (outText.length > 0) toolOutputs.push(outText)
        const redactions = countRedactedMarkers(outText) + countRedactedMarkers(inText)
        if (redactions > 0) {
          metrics.redactedCount += redactions
          if (snippets.length < 4) {
            snippets.push(
              `redacted:${sanitizeReviewText(outText || inText, sanitizeOpts).slice(0, 120)}`,
            )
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
        const combinedToolOut = toolOutputs.join('\n')
        const isDecisionEvent = lastSystemEvent?.source === 'task.decision_needed'
        if (isDecisionEvent) {
          const decisionKey = lastSystemEvent?.chatId ?? lastSystemEvent?.summary.slice(0, 64) ?? ''
          const repeated = decisionKey.length > 0 && remindedDecisionKeys.has(decisionKey)
          if (decisionKey.length > 0) remindedDecisionKeys.add(decisionKey)
          if (
            repeated ||
            STALE_DECISION_EVIDENCE_RE.test(text) ||
            STALE_DECISION_EVIDENCE_RE.test(combinedToolOut)
          ) {
            metrics.staleDecisionReminderCount = (metrics.staleDecisionReminderCount ?? 0) + 1
            if (snippets.length < 4) {
              snippets.push(`stale_decision:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
            }
          }
          lastAssistantWasDecisionReminder = true
        } else if (DECISION_REMINDER_RE.test(text) && STALE_DECISION_EVIDENCE_RE.test(text)) {
          metrics.staleDecisionReminderCount = (metrics.staleDecisionReminderCount ?? 0) + 1
          if (snippets.length < 4) {
            snippets.push(`stale_decision:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
          }
          lastAssistantWasDecisionReminder = true
        } else {
          lastAssistantWasDecisionReminder = false
        }

        if (lastSystemEvent?.source === 'task.error') {
          const missingChatId = lastSystemEvent.chatId === undefined
          const orphanEvidence =
            ORPHAN_TASK_EVIDENCE_RE.test(text) || ORPHAN_TASK_EVIDENCE_RE.test(combinedToolOut)
          const dismissiveNoOp = toolCalls.length === 0 && USELESS_EVENT_REPLY_RE.test(text)
          if (missingChatId || orphanEvidence || dismissiveNoOp) {
            metrics.orphanTaskErrorWakeupCount = (metrics.orphanTaskErrorWakeupCount ?? 0) + 1
            if (snippets.length < 4) {
              snippets.push(
                `orphan_error:${sanitizeReviewText(text || lastSystemEvent.summary, sanitizeOpts).slice(0, 120)}`,
              )
            }
          }
        }
      } else {
        lastAssistantWasDecisionReminder = false
      }
      lastSystemEvent = null
    } else if (kind === 'error') {
      metrics.errorCount += 1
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
        metrics.userTurnCount += 1
        if (CORRECTION_RE.test(text)) {
          metrics.correctionCount += 1
          if (snippets.length < 3) {
            snippets.push(`corr:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
          }
        }
      }
      metrics.redactedCount += countRedactedMarkers(text)
    } else if (type === 'turn_state') {
      if (ev.state === 'idle') {
        metrics.turnCount += 1
      } else if (ev.state === 'interrupted') {
        metrics.turnCount += 1
        metrics.interruptedCount += 1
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
      if (ev.interrupted === true || ev.reason === 'interrupted') metrics.interruptedCount += 1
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
            : typeof ev.input === 'string'
              ? ev.input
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

  if (options.isCronChat && (pendingApprovals.size > 0 || expiredApprovals > 0)) {
    metrics.cronApprovalBlockedCount =
      (metrics.cronApprovalBlockedCount ?? 0) + pendingApprovals.size + expiredApprovals
  }

  return { metrics, snippets }
}
