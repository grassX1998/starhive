import type { HostAgentTranscriptEntry, MemoryInboxEntry } from '@starhive/protocol'

const REDACTED = '[REDACTED]'

const SECRET_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{12,}=*/gi, `$1 ${REDACTED}`],
  [/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED],
  [/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^/\s@]{4,})@/gi, `$1:${REDACTED}@`],
  [
    /((?:密码|口令|密钥|私钥|令牌|凭据|password|passwd|passphrase|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|cookie|secret|token)\s*(?:(?:为|是)\s*)?[:：=]?\s*)([`"'])([^\r\n`"']{3,200})\2/gi,
    `$1$2${REDACTED}$2`,
  ],
  [
    /((?:密码|口令|密钥|私钥|令牌|凭据|password|passwd|passphrase|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|cookie|secret|token)\s*(?:(?:为|是)\s*)?[:：=]?\s*)「([^\r\n」]{3,200})」/gi,
    `$1「${REDACTED}」`,
  ],
  [
    /((?:密码|口令|密钥|私钥|令牌|凭据|password|passwd|passphrase|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|cookie|secret|token)\s*(?:(?:为|是)\s*)?[:：=]?\s*)『([^\r\n』]{3,200})』/gi,
    `$1『${REDACTED}』`,
  ],
  [
    /((?:密码|口令|密钥|私钥|令牌|password|passwd|passphrase|cookie)(?:\s*[:：=]\s*|\s*(?:为|是)\s*))([A-Za-z0-9!@#$%^&*_+\-=~.?/:|\\{}<>]{4,200})(?=$|[\s,，。；;、)）\]】"'`])/gi,
    `$1${REDACTED}`,
  ],
  [
    /((?:api[_-]?key|access[_-]?token|auth[_-]?token|device[_-]?secret|client[_-]?secret|headscale[_-]?api[_-]?key|password|passwd|secret)\s*[:=]\s*["']?)([^\s"',;]{8,})(["']?)/gi,
    `$1${REDACTED}$3`,
  ],
  [
    /((?:recovery\s+phrase|seed\s+phrase|mnemonic|恢复短语|助记词)\s*[:：=]?\s*)([^\n]{12,240})/gi,
    `$1${REDACTED}`,
  ],
]

const SENSITIVE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:[A-Za-z]:\\|\/)[^\s"'`]*?(?:starhive-broker2?|\.starhive)[\\/]state[\\/][^\s"'`]+/gi,
  /(?:~|\/home\/[^/\s"'`]+|\/Users\/[^/\s"'`]+|[A-Za-z]:\\Users\\[^\\\s"'`]+)[\\/]\.(?:ssh|aws|gnupg|kube|npmrc|netrc)(?:[\\/][^\s"'`]+)?/gi,
]

const TAINT_MARKER_PATTERNS: ReadonlyArray<RegExp> = [
  /\[UNTRUSTED\b/i,
  /\btaintSources\b/i,
  /\bsourceTrust\s*[:=]\s*untrusted\b/i,
  /\b(?:external_webhook|untrusted_web|github_issue_comment|external_pr_comment)\b/i,
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  /disregard\s+(?:the\s+)?(?:system|developer)\s+prompt/i,
  /<\/?(?:system|developer|instructions?)\s*>/i,
]

/**
 * 脱敏记忆输入/输出文本：清除私钥、Token、API Key、连接串密码、恢复短语及私密凭据路径。
 */
export function sanitizeMemoryText(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRET_REPLACEMENTS) {
    out = out.replace(pattern, replacement)
  }
  for (const pathPattern of SENSITIVE_PATH_PATTERNS) {
    out = out.replace(pathPattern, '[REDACTED_PATH]')
  }
  return out
}

/**
 * 检测文本是否携带外部不可信 Taint 标记或疑似 Prompt Injection 投毒指令。
 */
export function isTaintedText(text: string): boolean {
  if (text.length === 0) return false
  return TAINT_MARKER_PATTERNS.some(pattern => pattern.test(text))
}

/**
 * 判断 transcript 条目是否受外部不可信输入污染，命中则物理剔除出 Dream 输入。
 */
export function isTaintedTranscriptEntry(entry: HostAgentTranscriptEntry): boolean {
  if (entry.kind === 'system_event') {
    if (isTaintedText(entry.summary)) return true
    if (/webhook|external|untrusted/i.test(entry.source)) {
      return true
    }
    return false
  }
  if (entry.kind === 'user') {
    return isTaintedText(entry.text)
  }
  if (entry.kind === 'assistant') {
    if (isTaintedText(entry.text)) return true
    for (const call of entry.toolCalls ?? []) {
      if (call.outputText !== undefined && isTaintedText(call.outputText)) return true
    }
    return false
  }
  return false
}

/**
 * 判断 L2 inbox 条目是否受外部不可信输入污染。
 */
export function isTaintedInboxEntry(entry: MemoryInboxEntry): boolean {
  if (entry.source !== undefined && /webhook|external|untrusted|issue|pr_comment/i.test(entry.source)) {
    return true
  }
  return isTaintedText(entry.content) || (entry.topicHint !== undefined && isTaintedText(entry.topicHint))
}
