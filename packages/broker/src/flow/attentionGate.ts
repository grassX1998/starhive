import { createHash } from 'node:crypto'

import {
  DEFAULT_FLOW_ATTENTION_GATE,
  flowSeverityRank,
  type BotAttentionPolicy,
  type FlowAttentionGate,
  type FlowAttentionOutcome,
  type FlowSeverity,
  type ScenarioFlow,
} from '@starhive/protocol'

import type { FindingExtractionStatus } from './findingProtocol.js'

export interface AttentionGateInput {
  flowId: string
  botId: string
  gate?: FlowAttentionGate
  botPolicy?: BotAttentionPolicy
  failed: boolean
  anomalyDetected: boolean
  hasFindings?: boolean
  /** 兼容别名（等价于 hasFindings）。 */
  hasProposals?: boolean
  severity?: FlowSeverity
  fingerprint?: string
  nowMs?: number
}

export interface AttentionGateDecision {
  outcome: FlowAttentionOutcome
  shouldNotify: boolean
  reason: string
  fingerprint: string
}

function parseHhMm(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value.trim())
  if (m === null) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null
  return hh * 60 + mm
}

function currentMinutesInTimezone(nowMs: number, timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(nowMs))
    const hh = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
    const mm = Number(parts.find(p => p.type === 'minute')?.value ?? '0')
    return (Number.isFinite(hh) ? hh % 24 : 0) * 60 + (Number.isFinite(mm) ? mm : 0)
  } catch {
    const d = new Date(nowMs)
    return d.getUTCHours() * 60 + d.getUTCMinutes()
  }
}

export function isWithinQuietHours(
  quietHours: BotAttentionPolicy['quietHours'],
  nowMs: number,
): boolean {
  if (quietHours === undefined) return false
  const start = parseHhMm(quietHours.start)
  const end = parseHhMm(quietHours.end)
  if (start === null || end === null || start === end) return false
  const cur = currentMinutesInTimezone(nowMs, quietHours.timezone)
  if (start < end) {
    return cur >= start && cur < end
  }
  // 跨午夜静默期（如 23:00-08:00）
  return cur >= start || cur < end
}

export function computeFlowFingerprint(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16)
}

/**
 * AttentionGate：控制 Scenario Flow 执行结果是否打扰用户。
 *
 * 规则：
 * 1. `never_silent_log` 永远静默；
 * 2. `on_failure_only` 仅失败时考虑通知；
 * 3. `on_anomaly_or_finding` 仅异常/待审发现/失败时考虑通知（正常巡检零打扰）；
 * 4. 严重度需达到 `minSeverity`（除非存在高危待审发现或执行失败）；
 * 5. 非 `critical` 命中静默期（`quietHours`）推迟打扰；
 * 6. 相同指纹（`botId + flowId + fingerprint`）在 `dedupeCooldownMinutes` 冷却期内防刷屏。
 */
export class AttentionGateEvaluator {
  private readonly cooldownMap = new Map<string, number>()

  evaluate(input: AttentionGateInput): AttentionGateDecision {
    const nowMs = input.nowMs ?? Date.now()
    const gate = input.gate ?? DEFAULT_FLOW_ATTENTION_GATE
    const hasFindings = input.hasFindings === true || input.hasProposals === true
    const severity: FlowSeverity = input.severity ?? (input.failed ? 'high' : 'low')
    const fingerprint =
      input.fingerprint !== undefined && input.fingerprint.trim().length > 0
        ? input.fingerprint.trim()
        : computeFlowFingerprint([input.botId, input.flowId, severity, String(input.failed)])

    if (gate.notifyWhen === 'never_silent_log') {
      return {
        outcome: 'silent',
        shouldNotify: false,
        reason: 'Flow 配置为静默日志模式（never_silent_log）',
        fingerprint,
      }
    }

    if (gate.notifyWhen === 'on_failure_only' && !input.failed) {
      return {
        outcome: 'silent',
        shouldNotify: false,
        reason: '执行正常，仅失败时通知',
        fingerprint,
      }
    }

    if (
      gate.notifyWhen === 'on_anomaly_or_finding' &&
      !input.failed &&
      !input.anomalyDetected &&
      !hasFindings
    ) {
      return {
        outcome: 'silent',
        shouldNotify: false,
        reason: '巡检正常且无待审发现，静默归档（零打扰）',
        fingerprint,
      }
    }

    const effectiveMinSeverity = gate.minSeverity ?? input.botPolicy?.notifyMinSeverity ?? 'medium'
    if (
      !input.failed &&
      !hasFindings &&
      flowSeverityRank(severity) < flowSeverityRank(effectiveMinSeverity)
    ) {
      return {
        outcome: 'silent',
        shouldNotify: false,
        reason: `严重度 ${severity} 低于打扰阈值 ${effectiveMinSeverity}`,
        fingerprint,
      }
    }

    if (
      severity !== 'critical' &&
      isWithinQuietHours(input.botPolicy?.quietHours, nowMs)
    ) {
      return {
        outcome: 'deferred_quiet_hours',
        shouldNotify: false,
        reason: '当前处于静默期，非 critical 事件暂不打扰',
        fingerprint,
      }
    }

    const cooldownMin = gate.dedupeCooldownMinutes ?? 0
    const cooldownKey = `${input.botId}::${input.flowId}::${fingerprint}`
    if (cooldownMin > 0) {
      const lastNotifiedAt = this.cooldownMap.get(cooldownKey)
      if (lastNotifiedAt !== undefined && nowMs - lastNotifiedAt < cooldownMin * 60_000) {
        return {
          outcome: 'suppressed_cooldown',
          shouldNotify: false,
          reason: `相同指纹 ${fingerprint} 在 ${cooldownMin} 分钟冷却期内已通知，防刷屏抑制`,
          fingerprint,
        }
      }
    }

    this.cooldownMap.set(cooldownKey, nowMs)
    return {
      outcome: 'notify',
      shouldNotify: true,
      reason: input.failed
        ? 'Flow 执行失败，通知用户关注'
        : hasFindings
          ? '产出待审发现（Plan Task），推送至对话流'
          : `命中异常（severity=${severity}），推送摘要卡`,
      fingerprint,
    }
  }

  /** 清理过期冷却记录或重置状态（测试用）。 */
  clearCooldowns(): void {
    this.cooldownMap.clear()
  }
}

export interface FlowFindingParseFailure {
  stepId: string
  deviceId: string
  projectPath: string
  chatId: string
  status: Exclude<FindingExtractionStatus, 'parsed' | 'empty_text'>
  reason: string
  excerpt: string
}

function maxFlowSeverity(severities: readonly FlowSeverity[]): FlowSeverity {
  let best: FlowSeverity = 'low'
  for (const s of severities) {
    if (flowSeverityRank(s) > flowSeverityRank(best)) best = s
  }
  return best
}

/**
 * 将 `readonly_scout` 产出的 Finding 与解析失败信号并入综合结果：
 * - 产出 Finding 时将 `severity` 提升至最高严重度，并在摘要中列出清单；
 * - 产出非空报告但未解析出合法 `json-findings` 块时强制记为 `anomalyDetected: true`（`severity >= medium`），避免被静默吞掉。
 */
export function mergeFindingSignalsIntoSynth<
  TSynth extends {
    summary: string
    anomalyDetected: boolean
    severity: FlowSeverity
    fingerprint?: string
  },
>(
  flow: ScenarioFlow,
  synth: TSynth,
  findings: ReadonlyArray<{ title: string; severity: FlowSeverity; fingerprint: string }>,
  parseFailures: readonly FlowFindingParseFailure[],
): TSynth {
  if (findings.length === 0 && parseFailures.length === 0) return synth
  const hasParseFailures = parseFailures.length > 0
  const severity = maxFlowSeverity([
    synth.severity,
    ...findings.map(f => f.severity),
    ...(hasParseFailures ? (['medium'] as const) : []),
  ])
  const anomalyDetected = synth.anomalyDetected || hasParseFailures
  const extraLines: string[] = []
  if (findings.length > 0) {
    const titles = findings
      .slice(0, 5)
      .map(f => `[${f.severity}] ${f.title}`)
      .join('；')
    const more = findings.length > 5 ? ` 等共 ${findings.length} 条` : ''
    extraLines.push(`产出 ${findings.length} 条待审发现（Plan Task）：${titles}${more}`)
  }
  if (hasParseFailures) {
    const details = parseFailures
      .slice(0, 3)
      .map(f => `chat:${f.chatId}（${f.reason}）`)
      .join('；')
    extraLines.push(`⚠️ 只读巡检产出报告但未能解析结构化 json-findings：${details}，请人工核查报告`)
  }
  const summary = `${synth.summary}\n${extraLines.join('\n')}`.slice(0, 2000)
  const fpParts = [
    flow.id,
    severity,
    ...findings.map(f => f.fingerprint).sort().slice(0, 10),
    ...parseFailures.map(f => `parse_fail:${f.stepId}:${f.chatId}:${f.status}`),
  ]
  return {
    ...synth,
    summary,
    anomalyDetected,
    severity,
    fingerprint: computeFlowFingerprint(fpParts),
  }
}
