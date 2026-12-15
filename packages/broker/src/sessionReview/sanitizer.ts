import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, relative, resolve, sep } from 'node:path'

export const MAX_DIGEST_BYTES = 1536

const ALLOWED_CHAT_FILES = new Set(['meta.json', 'events.jsonl', 'snapshot.json'])
const ALLOWED_HOST_AGENT_FILES = new Set([
  'meta.json',
  'transcript.jsonl',
  'compressions.json',
  'cache-diagnostics.json',
  'memory.md',
])
const ALLOWED_CRON_FILES = new Set(['jobs.json', 'runs.jsonl'])
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/

/**
 * 物理白名单校验：仅允许读取 brokerRoot/state 下三类遥测文件，
 * 严格阻断路径穿越、软链逃逸以及 keys/certs/tokens/secrets/agent-config 等敏感目录。
 */
export function isAllowedReviewPath(brokerRoot: string, targetPath: string): boolean {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) return false
  const resolvedRoot = resolve(brokerRoot)
  const resolvedState = resolve(resolvedRoot, 'state')
  const resolvedTarget = resolve(targetPath)

  const checkRel = (stateBase: string, candidate: string): boolean => {
    const rel = relative(stateBase, candidate)
    if (rel.length === 0 || rel.startsWith('..') || rel.includes(`..${sep}`)) return false
    const parts = rel.split(sep).filter(Boolean)
    if (parts.some(p => p === '.' || p === '..' || !SAFE_SEGMENT_RE.test(p))) return false

    // state/chats/<chatId>/{meta.json,events.jsonl,snapshot.json}
    if (parts.length === 3 && parts[0] === 'chats' && ALLOWED_CHAT_FILES.has(parts[2]!)) {
      return true
    }
    // state/host-agents/<hostDir>/{meta.json,transcript.jsonl,compressions.json,cache-diagnostics.json,memory.md}
    if (parts.length === 3 && parts[0] === 'host-agents' && ALLOWED_HOST_AGENT_FILES.has(parts[2]!)) {
      return true
    }
    // state/bots/<botDir>/agent/<hostDir>/{meta.json,transcript.jsonl,compressions.json,cache-diagnostics.json,memory.md}
    if (
      parts.length === 5 &&
      parts[0] === 'bots' &&
      parts[2] === 'agent' &&
      ALLOWED_HOST_AGENT_FILES.has(parts[4]!)
    ) {
      return true
    }
    // state/cron/{jobs.json,runs.jsonl}
    if (parts.length === 2 && parts[0] === 'cron' && ALLOWED_CRON_FILES.has(parts[1]!)) {
      return true
    }
    return false
  }

  if (!checkRel(resolvedState, resolvedTarget)) return false

  // 若文件或父目录存在，额外做 realpath 校验防止 symlink 指向密钥目录
  try {
    const realState = existsSync(resolvedState) ? realpathSync(resolvedState) : resolvedState
    if (existsSync(resolvedTarget)) {
      const realTarget = realpathSync(resolvedTarget)
      return checkRel(realState, realTarget)
    }
    const parent = dirname(resolvedTarget)
    if (existsSync(parent)) {
      const realParent = realpathSync(parent)
      return checkRel(realState, resolve(realParent, basename(resolvedTarget)))
    }
  } catch {
    return false
  }
  return true
}

export interface SanitizeReviewOptions {
  homeDir?: string
  brokerRoot?: string
  extraSecrets?: readonly string[]
}

const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const URL_CREDENTIAL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const KNOWN_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[bpars]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{20,}|sh_tok_[A-Za-z0-9_-]{12,})\b/g
const KV_SECRET_RE =
  /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|device[_-]?secret|client[_-]?secret|private[_-]?key|password|passwd|secret|token|cookie|authorization)\b\s*[:=]\s*["']?)([^\s"',;}{]{6,})(["']?)/gi
const POSIX_HOME_RE = /(?:\/Users\/[^/\s"'`<>|]+|\/home\/[^/\s"'`<>|]+)(?=\/|\b)/g
const WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\\\s"'`<>|]+(?=\\|\b)/g

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 脱敏遥测文本：拦截私钥、Token、凭据键值对与绝对 Home 路径，
 * 保留相对路径与 worktree 特征，并使用 `[MASKED]` 避免与上游 `[REDACTED]` 污染混淆。
 */
export function sanitizeReviewText(input: string, options: SanitizeReviewOptions = {}): string {
  if (input.length === 0) return ''
  let out = input
  out = out.replace(PEM_BLOCK_RE, '[MASKED_PEM]')
  out = out.replace(URL_CREDENTIAL_RE, '$1[MASKED]@')
  out = out.replace(AUTH_HEADER_RE, '$1 [MASKED]')
  out = out.replace(JWT_RE, '[MASKED_JWT]')
  out = out.replace(KNOWN_TOKEN_RE, '[MASKED_TOKEN]')
  out = out.replace(KV_SECRET_RE, '$1[MASKED]$3')

  if (options.extraSecrets !== undefined && options.extraSecrets.length > 0) {
    const sorted = [...options.extraSecrets]
      .filter(s => s.length >= 8)
      .sort((a, b) => b.length - a.length)
    for (const secret of sorted) {
      out = out.split(secret).join('[MASKED]')
    }
  }

  if (options.brokerRoot !== undefined && options.brokerRoot.trim().length > 0) {
    const normRoot = resolve(options.brokerRoot)
    const rootVariants = new Set([normRoot, normRoot.replace(/\\/g, '/')])
    for (const variant of rootVariants) {
      if (variant.length > 1) {
        out = out.split(variant).join('<brokerRoot>')
      }
    }
  }

  const home = (options.homeDir ?? homedir()).trim()
  if (home.length > 1) {
    const normHome = home.replace(/[\\/]+$/, '')
    const homeVariants = new Set([normHome, normHome.replace(/\\/g, '/')])
    for (const variant of homeVariants) {
      if (variant.length > 1) {
        out = out.replace(new RegExp(escapeRegExp(variant), 'g'), '~')
      }
    }
  }

  out = out.replace(POSIX_HOME_RE, '~')
  out = out.replace(WIN_HOME_RE, '~')
  return out
}

/** 将项目或会话路径脱敏为不含绝对 Home 前缀的相对展示路径。 */
export function sanitizeReviewPath(
  rawPath: string | undefined,
  options: SanitizeReviewOptions = {},
): string | undefined {
  if (rawPath === undefined || rawPath.trim().length === 0) return undefined
  return sanitizeReviewText(rawPath.trim(), options).slice(0, 200)
}

const REDACTED_MARKER = '[REDACTED]'
const SELF_REF_AFTER_RE = /^\s*(?:输出污染|脱敏污染|脱敏误伤|污染|误报)/
const SELF_REF_SIGNAL_RE = /\b(?:redacted_pollution|countRedactedMarkers)\b/i

const ALWAYS_LITERAL_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['`', '`'],
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['‘', '’'],
  ['《', '》'],
]

function isPrecededByAssignmentOp(text: string, quoteIdx: number): boolean {
  let i = quoteIdx - 1
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) i -= 1
  return i >= 0 && (text[i] === ':' || text[i] === '=')
}

/**
 * 判断 `[REDACTED]` 是否被引号/反引号/书名号包裹作为字面量讨论引用。
 * 注意：对英文单双引号排除 `key="[REDACTED]"` / `{"field": "[REDACTED]"}` 等赋值语境，避免漏检真实脱敏污染。
 */
export function isQuotedRedactedLiteralAt(text: string, start: number, end: number): boolean {
  if (start <= 0 || end >= text.length) return false
  const prev = text[start - 1]!
  const next = text[end]!

  for (const [open, close] of ALWAYS_LITERAL_QUOTE_PAIRS) {
    if (prev === open && next === close) return true
  }

  if ((prev === '"' && next === '"') || (prev === "'" && next === "'")) {
    return !isPrecededByAssignmentOp(text, start - 1)
  }

  if (
    prev === '"' &&
    start >= 2 &&
    text[start - 2] === '\\' &&
    next === '\\' &&
    end + 1 < text.length &&
    text[end + 1] === '"'
  ) {
    return !isPrecededByAssignmentOp(text, start - 2)
  }

  return false
}

function isSelfReferentialRedactedContextAt(text: string, start: number, end: number): boolean {
  const lineStart = start > 0 ? text.lastIndexOf('\n', start - 1) + 1 : 0
  const rawLineEnd = text.indexOf('\n', end)
  const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd

  const afterImmediate = text.slice(end, Math.min(lineEnd, end + 24))
  if (SELF_REF_AFTER_RE.test(afterImmediate)) return true

  const nearby = text.slice(Math.max(lineStart, start - 120), Math.min(lineEnd, end + 120))
  return SELF_REF_SIGNAL_RE.test(nearby)
}

/** 统计原文本中已存在的 `[REDACTED]` 出现次数（用于识别上游脱敏误伤污染，排除字面量引用与自指复盘文案）。 */
export function countRedactedMarkers(text: string): number {
  if (!text.includes(REDACTED_MARKER)) return 0
  let count = 0
  let idx = 0
  while (true) {
    const found = text.indexOf(REDACTED_MARKER, idx)
    if (found === -1) break
    const end = found + REDACTED_MARKER.length
    if (
      !isQuotedRedactedLiteralAt(text, found, end) &&
      !isSelfReferentialRedactedContextAt(text, found, end)
    ) {
      count += 1
    }
    idx = end
  }
  return count
}

/**
 * 裁剪任意 JSON 摘要对象至严格 `<= maxBytes`（默认 1.5KB = 1536 字节）。
 * 优先缩减 `snippets` 数组长度与单条长度，其次缩短 `title`。
 */
export function capDigestBytes<
  T extends { title?: string; snippets: string[] },
>(digest: T, maxBytes = MAX_DIGEST_BYTES): T {
  const clone: T = { ...digest, snippets: [...digest.snippets] }
  const sizeOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8')
  if (sizeOf(clone) <= maxBytes) return clone

  clone.snippets = clone.snippets.map(s => s.slice(0, 120))
  while (clone.snippets.length > 0 && sizeOf(clone) > maxBytes) {
    clone.snippets.pop()
  }
  if (clone.title !== undefined && sizeOf(clone) > maxBytes) {
    clone.title = clone.title.slice(0, 64)
  }
  return clone
}
