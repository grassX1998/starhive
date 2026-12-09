import { createHash } from 'node:crypto'

import {
  DEFAULT_FLOW_ATTENTION_GATE,
  flowSeverityRank,
  type BotAttentionPolicy,
  type FlowAttentionGate,
  type FlowAttentionOutcome,
  type FlowSeverity,
} from '@starhive/protocol'

export interface AttentionGateInput {
  flowId: string
  botId: string
  gate?: FlowAttentionGate
  botPolicy?: BotAttentionPolicy
  failed: boolean
  anomalyDetected: boolean
  hasProposals: boolean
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
 * 3. `on_anomaly_or_proposal` 仅异常/提案/失败时考虑通知（正常巡检零打扰）；
 * 4. 严重度需达到 `minSeverity`（除非存在待拍板提案或执行失败）；
 * 5. 非 `critical` 命中静默期（`quietHours`）推迟打扰；
 * 6. 相同指纹（`botId + flowId + fingerprint`）在 `dedupeCooldownMinutes` 冷却期内防刷屏。
 */
export class AttentionGateEvaluator {
  private readonly cooldownMap = new Map<string, number>()

  evaluate(input: AttentionGateInput): AttentionGateDecision {
    const nowMs = input.nowMs ?? Date.now()
    const gate = input.gate ?? DEFAULT_FLOW_ATTENTION_GATE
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
      gate.notifyWhen === 'on_anomaly_or_proposal' &&
      !input.failed &&
      !input.anomalyDetected &&
      !input.hasProposals
    ) {
      return {
        outcome: 'silent',
        shouldNotify: false,
        reason: '巡检正常且无待拍板提案，静默归档（零打扰）',
        fingerprint,
      }
    }

    const effectiveMinSeverity = gate.minSeverity ?? input.botPolicy?.notifyMinSeverity ?? 'medium'
    if (
      !input.failed &&
      !input.hasProposals &&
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
        : input.hasProposals
          ? '产出待拍板提案，推送至对话流'
          : `命中异常（severity=${severity}），推送摘要卡`,
      fingerprint,
    }
  }

  /** 清理过期冷却记录或重置状态（测试用）。 */
  clearCooldowns(): void {
    this.cooldownMap.clear()
  }
}
