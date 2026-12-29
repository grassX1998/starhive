import type { AdapterEvent } from '../../contracts.js'
import {
  currentModelFromOptions,
  normalizeAcpModelId as normalizeAgyModelId,
  parseAcpSessionModels as parseAgySessionModels,
  parseAvailableCommands,
} from '../shared/acp/acpCatalog.js'
import {
  buildAcpQuestions as buildAgyQuestions,
  buildAcpToolState as buildAgyToolState,
  contentText,
  diffOf,
  formatAcpQuestionAnswer as formatAgyQuestionAnswer,
  parseAcpPermissionRequest as parseAgyPermissionRequest,
  parseAcpPlanEntries as parseAgyPlanEntries,
  toolOutput,
  toolPresentation,
  toolStatus,
  usageFromResult,
  withCwd,
  type ParsedAcpPermission as ParsedAgyPermission,
} from '../shared/acp/acpProtocol.js'
import { classifyAdapterError } from '../shared/errors.js'
import { isAgyColdStartModelWarning, isAgyTransientTurnWarning } from './retry.js'

export {
  buildAgyQuestions,
  buildAgyToolState,
  contentText,
  currentModelFromOptions,
  diffOf,
  formatAgyQuestionAnswer,
  normalizeAgyModelId,
  parseAgyPermissionRequest,
  parseAgyPlanEntries,
  parseAgySessionModels,
  parseAvailableCommands,
  toolOutput,
  toolPresentation,
  toolStatus,
  usageFromResult,
  withCwd,
  type ParsedAgyPermission,
}

/** A2：`⚠` 文本归类（配额优先于登录，配额提示里也会提到订阅）。 */
export function classifyWarning(text: string): 'quota' | 'auth' | 'other' {
  if (/(quota|rate.?limit|limit (reached|exceeded)|resets in|exhausted)/i.test(text)) return 'quota'
  if (
    /(log ?in|sign ?in|logged out|not logged|authenticat|credential|unauthori[sz]ed|oauth|re-?auth|token (expired|invalid))/i.test(
      text,
    )
  ) {
    return 'auth'
  }
  return 'other'
}

/** 已有正文/usage 时，尾部 `⚠` 行命中已知上游/引擎错误特征才视为引擎中断（避免误伤助手正常提示）。 */
const AGY_KNOWN_TRAILING_WARNING_PATTERN =
  /\b(?:NOT_FOUND|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL|RESOURCE_EXHAUSTED|PERMISSION_DENIED|UNAUTHENTICATED)\b|\b(?:code|HTTP|status)\s*(?:401|403|404|408|425|429|5\d\d)\b|service unavailable|bad gateway|gateway timeout|internal error|overloaded|temporar(?:il)?y unavailable|timed? ?out|connection (?:reset|closed|refused|error)/i

/**
 * 提取本轮末尾的 `agy` 引擎 `⚠` 告警与前置正文：
 * - 无 usage 且整段以 `⚠` 开头：沿用 A2 全量兜底；
 * - 已有 usage 或前置正文：检查最后一行非空文本是否以 `⚠` 开头且命中已知上游/引擎错误模式。
 */
export function extractTrailingAgyWarning(
  text: string,
  hasUsage: boolean,
): { warning: string; prefix: string } | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return null
  if (!hasUsage && trimmed.startsWith('⚠')) {
    return { warning: trimmed, prefix: '' }
  }
  const lines = text.split(/\r?\n/)
  let lastIndex = lines.length - 1
  while (lastIndex >= 0 && lines[lastIndex]!.trim().length === 0) lastIndex -= 1
  if (lastIndex < 0) return null
  const lastLine = lines[lastIndex]!.trim()
  if (!lastLine.startsWith('⚠')) return null
  const isKnown =
    isAgyTransientTurnWarning(lastLine) ||
    classifyWarning(lastLine) !== 'other' ||
    AGY_KNOWN_TRAILING_WARNING_PATTERN.test(lastLine)
  if (!isKnown) return null
  const prefix = lines.slice(0, lastIndex).join('\n').trimEnd()
  return { warning: lastLine, prefix }
}

/** 根据 ACP turn 返回结果与错误判定轮次结束状态与需补发的错误/提示事件。 */
export function resolveAgyTurnOutcome(input: {
  text: string
  stopReason: string | undefined
  hasUsage: boolean
  error: Error | undefined
  interruptingForSend: boolean
  redact: (text: string) => string
}): { state: 'completed' | 'interrupted' | 'failed'; events: AdapterEvent[] } {
  const events: AdapterEvent[] = []
  if (input.error !== undefined) {
    if (input.interruptingForSend) return { state: 'interrupted', events }
    events.push({
      type: 'error',
      kind: classifyAdapterError(input.error.message),
      message: input.redact(input.error.message),
    })
    return { state: 'failed', events }
  }
  if (input.stopReason === 'cancelled') return { state: 'interrupted', events }
  if (input.stopReason === 'refusal') {
    events.push({ type: 'error', kind: 'engine', message: 'agy 拒绝了本轮请求' })
    return { state: 'failed', events }
  }
  const trailing = extractTrailingAgyWarning(input.text, input.hasUsage)
  if (trailing !== null) {
    // A2 + 中途上游错误：agy 不报 JSON-RPC 错误，而是输出 ⚠ 告警文本并正常 end_turn。
    const warning = input.redact(trailing.warning).slice(0, 2000)
    const kind = classifyWarning(warning)
    if (kind === 'quota') {
      events.push({ type: 'error', kind: 'engine', message: warning })
      events.push({ type: 'notice', level: 'warn', code: 'agy_quota', message: warning })
    } else if (kind === 'auth') {
      events.push({ type: 'error', kind: 'auth', message: warning })
    } else if (isAgyColdStartModelWarning(warning)) {
      events.push({
        type: 'error',
        kind: 'engine',
        message: `Antigravity 模型目录冷启动未就绪（多次重试后仍失败）：${warning}`,
      })
    } else {
      const errorKind =
        isAgyTransientTurnWarning(warning) || classifyAdapterError(warning) === 'network'
          ? 'network'
          : 'engine'
      events.push({ type: 'error', kind: errorKind, message: warning })
    }
    return { state: 'failed', events }
  }
  return { state: 'completed', events }
}
