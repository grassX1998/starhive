import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

import {
  sudoAuditEntrySchema,
  sudoPolicySchema,
  type SudoAuditEntry,
  type SudoExecRequest,
  type SudoPolicy,
  type SudoPolicySummary,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { redactUrlCredentials } from '../shared/redact.js'

export const DEFAULT_SUDO_TIMEOUT_MS = 60_000
export const DEFAULT_SUDO_MAX_TIMEOUT_MS = 300_000
const AUDIT_MAX_BYTES = 5 * 1024 * 1024

export const DEFAULT_SUDO_POLICY: SudoPolicy = {
  enabled: false,
  allowRemote: true,
  defaultTimeoutMs: DEFAULT_SUDO_TIMEOUT_MS,
  maxTimeoutMs: DEFAULT_SUDO_MAX_TIMEOUT_MS,
}

export function sudoPolicyFilePath(root: string): string {
  return join(resolve(root), 'state', 'sudo-policy.json')
}

export function sudoAuditFilePath(root: string): string {
  return join(resolve(root), 'state', 'sudo-audit.jsonl')
}

export function loadSudoPolicy(root: string): SudoPolicy {
  const filePath = sudoPolicyFilePath(root)
  if (!existsSync(filePath)) return { ...DEFAULT_SUDO_POLICY }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    const parsed = sudoPolicySchema.safeParse(raw)
    if (parsed.success) {
      return {
        ...DEFAULT_SUDO_POLICY,
        ...parsed.data,
      }
    }
  } catch {
    // 策略文件损坏时安全回退为默认禁用态。
  }
  return { ...DEFAULT_SUDO_POLICY }
}

export function saveSudoPolicy(root: string, policy: SudoPolicy): SudoPolicy {
  const validated = sudoPolicySchema.parse(policy)
  const filePath = sudoPolicyFilePath(root)
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  atomicWriteJsonSync(filePath, validated, 0o600)
  return validated
}

export function summarizeSudoPolicy(policy: SudoPolicy): SudoPolicySummary {
  const defaultTimeoutMs = policy.defaultTimeoutMs ?? DEFAULT_SUDO_TIMEOUT_MS
  const maxTimeoutMs = Math.max(defaultTimeoutMs, policy.maxTimeoutMs ?? DEFAULT_SUDO_MAX_TIMEOUT_MS)
  return {
    allowedCommandsCount: policy.allowedCommands?.length ?? 0,
    deniedPatternsCount: policy.deniedPatterns?.length ?? 0,
    defaultTimeoutMs,
    maxTimeoutMs,
  }
}

export function formatSudoCommand(req: SudoExecRequest): string {
  if (req.argv !== undefined) {
    return req.argv.map(arg => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')
  }
  return req.shell ?? ''
}

const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const KEY_ASSIGN_RE = /\b((?:token|secret|password|passwd|api[_-]?key)=)([^\s'"]+)/gi

export function redactSudoText(input: string): string {
  return redactUrlCredentials(input)
    .replace(BEARER_RE, '$1***')
    .replace(KEY_ASSIGN_RE, '$1***')
}

export interface PolicyEvaluation {
  allowed: boolean
  reason?: string
}

function matchesPattern(text: string, pattern: string): boolean {
  if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
    const lastSlash = pattern.lastIndexOf('/')
    const body = pattern.slice(1, lastSlash)
    const flags = pattern.slice(lastSlash + 1)
    try {
      return new RegExp(body, flags).test(text)
    } catch {
      return text.includes(pattern)
    }
  }
  return text.includes(pattern)
}

function collectCanonicalStateDirs(brokerRoot: string): string[] {
  const dirs = new Set<string>()
  const resolvedRoot = resolve(brokerRoot)
  const rawState = join(resolvedRoot, 'state')
  dirs.add(rawState)
  try {
    dirs.add(join(realpathSync(resolvedRoot), 'state'))
  } catch {
    // brokerRoot 尚未创建时忽略
  }
  try {
    dirs.add(realpathSync(rawState))
  } catch {
    // state 目录尚未创建时忽略
  }
  return [...dirs]
}

/** 尽量将路径通过已存在祖先目录 realpath 规范化，以识别符号链接与尚不存在的目标文件。 */
function resolveRealPathBestEffort(targetPath: string): string {
  const abs = resolve(targetPath)
  try {
    return realpathSync(abs)
  } catch {
    // 目标不存在时向上回溯最近的已存在祖先并拼接剩余段
  }
  const tail: string[] = []
  let cur = abs
  for (let i = 0; i < 32; i += 1) {
    const parent = dirname(cur)
    if (parent === cur) break
    tail.unshift(basename(cur))
    cur = parent
    try {
      return join(realpathSync(cur), ...tail)
    } catch {
      // 继续向上回溯
    }
  }
  return abs
}

function isPathInsideAnyDir(candidate: string, stateDirs: readonly string[]): boolean {
  const norm = resolve(candidate)
  const real = resolveRealPathBestEffort(norm)
  for (const dir of stateDirs) {
    const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`
    if (norm === dir || norm.startsWith(prefix) || real === dir || real.startsWith(prefix)) {
      return true
    }
  }
  return false
}

function expandHomePrefix(token: string): string {
  if (token === '~') return homedir()
  if (token.startsWith('~/')) return join(homedir(), token.slice(2))
  return token
}

function extractPathCandidatesFromArg(arg: string): string[] {
  const trimmed = arg.trim()
  if (trimmed.length === 0) return []
  const out: string[] = []
  const eqIdx = trimmed.indexOf('=')
  if (eqIdx > 0 && eqIdx < trimmed.length - 1) {
    out.push(trimmed.slice(eqIdx + 1))
  }
  if (!trimmed.startsWith('-') || trimmed.includes('/') || trimmed.includes('..')) {
    out.push(trimmed)
  }
  return out
}

function tokenizeShellCommand(shell: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < shell.length; i += 1) {
    const ch = shell[i]!
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < shell.length) {
        cur += shell[i + 1]!
        i += 1
      } else if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      continue
    }
    if (ch === '\\' && i + 1 < shell.length) {
      cur += shell[i + 1]!
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/[\s;&|<>()`]/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur.length > 0) tokens.push(cur)
  return tokens
}

function referencesStateDir(
  req: SudoExecRequest,
  commandText: string,
  stateDirs: readonly string[],
): boolean {
  for (const dir of stateDirs) {
    if (commandText.includes(dir)) return true
  }
  const baseCwd = req.cwd !== undefined ? resolve(req.cwd) : process.cwd()
  if (req.cwd !== undefined && isPathInsideAnyDir(baseCwd, stateDirs)) {
    return true
  }

  const candidateCwds = [baseCwd]
  const rawTokens =
    req.argv !== undefined ? req.argv : req.shell !== undefined ? tokenizeShellCommand(req.shell) : []

  for (let i = 0; i < rawTokens.length; i += 1) {
    const raw = rawTokens[i]!
    if (raw === 'cd' && i + 1 < rawTokens.length) {
      const nextDir = expandHomePrefix(rawTokens[i + 1]!)
      if (nextDir.length > 0 && !nextDir.startsWith('-')) {
        for (const cwd of [...candidateCwds]) {
          const resolvedDir = resolve(cwd, nextDir)
          if (isPathInsideAnyDir(resolvedDir, stateDirs)) return true
          if (!candidateCwds.includes(resolvedDir)) candidateCwds.push(resolvedDir)
        }
      }
    }
    for (const candidate of extractPathCandidatesFromArg(raw)) {
      const expanded = expandHomePrefix(candidate)
      if (expanded.length === 0) continue
      for (const cwd of candidateCwds) {
        const resolved = resolve(cwd, expanded)
        if (isPathInsideAnyDir(resolved, stateDirs)) return true
      }
    }
  }
  return false
}

/**
 * 在目标节点评估本地策略：
 * 1. 必须已显式开启 `enabled: true`；
 * 2. 远端调用必须满足 `allowRemote: true`；
 * 3. 禁止借 sudo 访问 `<brokerRoot>/state` 敏感状态目录（按 `req.cwd` 与 realpath 解析类路径参数）；
 * 4. 若配置了 `allowedCommands` 白名单，则拒绝 `--shell` 并校验可执行文件名；
 * 5. 若命中 `deniedPatterns`，直接拒绝。
 */
export function evaluateSudoPolicy(
  policy: SudoPolicy,
  req: SudoExecRequest,
  isRemote: boolean,
  brokerRoot: string,
): PolicyEvaluation {
  if (!policy.enabled) {
    return {
      allowed: false,
      reason:
        '当前节点未启用免密 sudo（enabled=false）。请在该节点终端运行：sudo node <root>/current/main.mjs sudo setup',
    }
  }
  if (isRemote && !policy.allowRemote) {
    return {
      allowed: false,
      reason: '目标节点已配置为仅允许本机执行 sudo（allowRemote=false），拒绝远程调用',
    }
  }

  const commandText = formatSudoCommand(req)
  const stateDirs = collectCanonicalStateDirs(brokerRoot)
  if (referencesStateDir(req, commandText, stateDirs)) {
    return {
      allowed: false,
      reason: '安全护栏拒绝：禁止通过 sudo 访问 Starhive <root>/state 敏感凭据目录',
    }
  }

  const allowed = policy.allowedCommands
  if (allowed !== undefined && allowed.length > 0) {
    if (req.argv === undefined || req.argv.length === 0) {
      return {
        allowed: false,
        reason: '当前节点启用了 allowedCommands 白名单，拒绝 --shell 脚本模式（请使用 -- <cmd> [args...]）',
      }
    }
    const bin = req.argv[0] ?? ''
    const base = basename(bin)
    const permitted = allowed.some(item => item === bin || item === base)
    if (!permitted) {
      return {
        allowed: false,
        reason: `命令 "${bin}" 不在当前节点 allowedCommands 白名单内`,
      }
    }
  }

  const denied = policy.deniedPatterns
  if (denied !== undefined && denied.length > 0) {
    for (const pattern of denied) {
      if (matchesPattern(commandText, pattern)) {
        return {
          allowed: false,
          reason: `命令命中当前节点拒绝模式 "${pattern}"`,
        }
      }
    }
  }

  return { allowed: true }
}

/** 强制追加脱敏后的审计记录至 `<root>/state/sudo-audit.jsonl`，超限自动轮转。 */
export function appendSudoAudit(root: string, entry: SudoAuditEntry): void {
  const filePath = sudoAuditFilePath(root)
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  try {
    if (existsSync(filePath) && statSync(filePath).size >= AUDIT_MAX_BYTES) {
      renameSync(filePath, `${filePath}.1`)
    }
  } catch {
    // 轮转失败不阻断审计写入。
  }
  const sanitized: SudoAuditEntry = {
    ...entry,
    command: redactSudoText(entry.command),
    ...(entry.reason !== undefined ? { reason: redactSudoText(entry.reason) } : {}),
    ...(entry.error !== undefined ? { error: redactSudoText(entry.error) } : {}),
  }
  appendFileSync(filePath, `${JSON.stringify(sanitized)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(filePath, 0o600)
  } catch {
    // ignore on platforms without chmod
  }
}

/** 读取最近 N 条审计记录（按时间倒序返回，最新在前）。 */
export function readSudoAudit(root: string, limit = 20): SudoAuditEntry[] {
  const filePath = sudoAuditFilePath(root)
  if (!existsSync(filePath)) return []
  const clamped = Math.max(1, Math.min(200, Math.floor(limit)))
  let text = ''
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return []
  }
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  const entries: SudoAuditEntry[] = []
  for (let i = lines.length - 1; i >= 0 && entries.length < clamped; i -= 1) {
    try {
      const parsed = sudoAuditEntrySchema.safeParse(JSON.parse(lines[i] ?? ''))
      if (parsed.success) entries.push(parsed.data)
    } catch {
      // 跳过损坏行。
    }
  }
  return entries
}
