import { isSecretEnvName } from '../chat/adapters/shared/redactor.js'

const REDACTED_MARKER = '[REDACTED]'
const LEGIT_REDACTION_SUFFIX_RE = /^(?:$|[\s"',;}\])&#])/
const LEGIT_KV_PREFIX_RE =
  /(?:^|[\s,;{([?&"'`])(?:-{1,2})?([A-Za-z_][A-Za-z0-9_.-]{0,80})["']?\s*[:=]\s*["']?$/
const LEGIT_AUTH_PREFIX_RE = /(?:^|[\s"'`(])(?:Bearer|Basic|Token)\s+$/i
const LEGIT_URL_CRED_PREFIX_RE = /[a-z][a-z0-9+.-]*:\/\/(?:[^/\s:@]+:)?$/i
const LEGIT_TMUX_ENV_PREFIX_RE = /(?:^|\s)-e\s+[A-Za-z_][A-Za-z0-9_]*=$/
const CREDENTIAL_URL_KEY_RE =
  /^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|(?:[A-Z0-9_]+_)?(?:DATABASE|DB|REDIS|MONGO|POSTGRES|MYSQL|AMQP|PROXY|CONNECTION)_(?:URL|URI|DSN))$/i
const SELF_REF_AFTER_RE = /^\s*(?:输出污染|脱敏污染|脱敏误伤|污染|误报)/
const SELF_REF_SIGNAL_RE = /\b(?:redacted_pollution|countRedactedMarkers|countPollutionRedactedMarkers)\b/i
const LITERAL_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['`', '`'],
  ["'", "'"],
  ['"', '"'],
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['‘', '’'],
  ['《', '》'],
]

function isLegitimateSecretKey(rawKey: string): boolean {
  const normalized = rawKey.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-.]+/g, '_')
  return isSecretEnvName(normalized) || CREDENTIAL_URL_KEY_RE.test(normalized)
}

/**
 * 判断位于 `start` 的 `[REDACTED]` 是否属于显式密钥/凭据的合法脱敏占位，
 * 避免将 `STARHIVE_SUDO_BRIDGE_TOKEN=[REDACTED]`、`Bearer [REDACTED]`、URL 内嵌凭据等正常安全脱敏误报为污染。
 */
function isLegitimateRedactionAt(text: string, start: number): boolean {
  const prefix = text.slice(Math.max(0, start - 160), start)
  const suffix = text.slice(start + REDACTED_MARKER.length, start + REDACTED_MARKER.length + 16)

  if (LEGIT_URL_CRED_PREFIX_RE.test(prefix) && suffix.startsWith('@')) {
    return true
  }
  if (!LEGIT_REDACTION_SUFFIX_RE.test(suffix)) {
    return false
  }
  if (LEGIT_AUTH_PREFIX_RE.test(prefix) || LEGIT_TMUX_ENV_PREFIX_RE.test(prefix)) {
    return true
  }
  const kvMatch = LEGIT_KV_PREFIX_RE.exec(prefix)
  return kvMatch?.[1] !== undefined && isLegitimateSecretKey(kvMatch[1])
}

/**
 * 判断位于 `start` 的 `[REDACTED]` 是否被成对反引号、中英文引号或书名号包裹的字面量引用
 * （如 `` `[REDACTED]` ``、`'[REDACTED]'`、`"[REDACTED]"`、`「[REDACTED]」`、`“[REDACTED]”`）。
 */
function isQuotedRedactedLiteralAt(text: string, start: number): boolean {
  const end = start + REDACTED_MARKER.length
  const prev = start > 0 ? text[start - 1] : ''
  const next = end < text.length ? text[end] : ''
  return LITERAL_QUOTE_PAIRS.some(([open, close]) => prev === open && next === close)
}

/**
 * 判断位于 `start` 的 `[REDACTED]` 是否出现在遥测/复盘自指文案中
 * （如 `检测到 [REDACTED] 输出污染 2 处`、`[REDACTED] 误报` 或同行邻近引用 `redacted_pollution`）。
 */
function isSelfReferentialRedactedContextAt(text: string, start: number): boolean {
  const end = start + REDACTED_MARKER.length
  const lineStart = start > 0 ? text.lastIndexOf('\n', start - 1) + 1 : 0
  const rawLineEnd = text.indexOf('\n', end)
  const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd

  const afterImmediate = text.slice(end, Math.min(lineEnd, end + 24))
  if (SELF_REF_AFTER_RE.test(afterImmediate)) return true

  const nearby = text.slice(Math.max(lineStart, start - 120), Math.min(lineEnd, end + 120))
  return SELF_REF_SIGNAL_RE.test(nearby)
}

/** 纯原始统计 `[REDACTED]` 出现次数（供 `path` / `cwd` 元数据硬检查使用）。 */
export function countRedactedMarkers(text: string): number {
  if (!text.includes(REDACTED_MARKER)) return 0
  let count = 0
  let idx = 0
  while (true) {
    const found = text.indexOf(REDACTED_MARKER, idx)
    if (found === -1) break
    count += 1
    idx = found + REDACTED_MARKER.length
  }
  return count
}

/** 统计真实脱敏污染标记：排除显式密钥/URL 凭据合法脱敏占位、中英文引号字面量引用与自指复盘文案。 */
export function countPollutionRedactedMarkers(text: string): number {
  if (!text.includes(REDACTED_MARKER)) return 0
  let count = 0
  let idx = 0
  while (true) {
    const found = text.indexOf(REDACTED_MARKER, idx)
    if (found === -1) break
    if (
      !isQuotedRedactedLiteralAt(text, found) &&
      !isLegitimateRedactionAt(text, found) &&
      !isSelfReferentialRedactedContextAt(text, found)
    ) {
      count += 1
    }
    idx = found + REDACTED_MARKER.length
  }
  return count
}
