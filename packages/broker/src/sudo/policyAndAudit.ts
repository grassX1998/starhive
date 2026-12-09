import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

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

/**
 * 在目标节点评估本地策略：
 * 1. 必须已显式开启 `enabled: true`；
 * 2. 远端调用必须满足 `allowRemote: true`；
 * 3. 禁止借 sudo 访问 `<brokerRoot>/state` 敏感状态目录；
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
  const stateDir = join(resolve(brokerRoot), 'state')
  if (
    commandText.includes(stateDir) ||
    (req.cwd !== undefined && resolve(req.cwd).startsWith(stateDir))
  ) {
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
