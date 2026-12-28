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
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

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
import {
  collectCanonicalSensitiveRootsSync,
  resolveWithNearestExistingRealpathSync,
} from '../shared/sensitivePaths.js'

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

const TRUSTED_SYSTEM_BIN_DIRS = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
] as const

/** 系统二进制符号链接允许解析到的受信任系统目录（如 Ubuntu uutils `/usr/lib/cargo/bin/coreutils/*`、`/usr/libexec/*`）。 */
const TRUSTED_SYSTEM_REALPATH_DIRS = [
  ...TRUSTED_SYSTEM_BIN_DIRS,
  '/usr/lib',
  '/usr/libexec',
  '/lib',
] as const

function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\')
}

function matchTrustedDir(filePath: string, dirs: readonly string[]): string | null {
  const norm = resolve(filePath)
  for (const dir of dirs) {
    if (norm.startsWith(`${dir}/`)) return dir
  }
  return null
}

function isNonUserWritablePath(targetPath: string, requireRegularFile: boolean): boolean {
  try {
    const st = statSync(targetPath)
    if (requireRegularFile && !st.isFile()) return false
    if (!requireRegularFile && !st.isDirectory()) return false
    // 必须归属 root（uid=0），且禁止 group/other 写权限，防止非特权用户篡改可执行文件或其父目录。
    if (st.uid !== 0) return false
    if ((st.mode & 0o022) !== 0) return false
    return true
  } catch {
    return false
  }
}

function areAncestorsNonUserWritable(filePath: string, rootDir: string): boolean {
  let cur = dirname(resolve(filePath))
  while (true) {
    if (!isNonUserWritablePath(cur, false)) return false
    if (cur === rootDir) return true
    const parent = dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}

function isTrustedAbsoluteExecutable(bin: string, allowedItem: string): boolean {
  if (!isAbsolute(bin) || !isAbsolute(allowedItem)) return false
  if (matchTrustedDir(bin, TRUSTED_SYSTEM_BIN_DIRS) === null) return false
  let realBin: string
  let realItem: string
  try {
    realBin = realpathSync(bin)
    realItem = realpathSync(allowedItem)
  } catch {
    return false
  }
  if (realBin !== realItem) return false
  const realRoot = matchTrustedDir(realBin, TRUSTED_SYSTEM_REALPATH_DIRS)
  if (realRoot === null) return false
  if (!isNonUserWritablePath(realBin, true)) return false
  if (!areAncestorsNonUserWritable(realBin, realRoot)) return false
  if (!isNonUserWritablePath(dirname(resolve(bin)), false)) return false
  return true
}

/**
 * 远程 sudo.exec 未配置 `allowedCommands` 白名单时默认禁止的 Shell、脚本解释器与命令包装器/子进程执行器。
 * 防止远程调用方借助解释器或包装器绕过静态敏感目录护栏（如变量拼接读取 `<root>/state`）。
 */
const REMOTE_DISALLOWED_EXECUTORS = new Set([
  // Shells & multi-call binaries
  'sh',
  'bash',
  'rbash',
  'dash',
  'ash',
  'zsh',
  'ksh',
  'mksh',
  'pdksh',
  'csh',
  'tcsh',
  'fish',
  'busybox',
  'toybox',
  // Script / language interpreters
  'python',
  'python2',
  'python3',
  'pypy',
  'pypy3',
  'node',
  'nodejs',
  'deno',
  'bun',
  'tsx',
  'ts-node',
  'perl',
  'ruby',
  'irb',
  'php',
  'lua',
  'luajit',
  'pwsh',
  'powershell',
  'tclsh',
  'wish',
  'expect',
  'osascript',
  'rscript',
  'julia',
  'guile',
  'gosh',
  // Command wrappers & subprocess / subcommand executors
  'env',
  'timeout',
  'nice',
  'nohup',
  'stdbuf',
  'setsid',
  'ionice',
  'chrt',
  'taskset',
  'sudo',
  'su',
  'doas',
  'runuser',
  'chroot',
  'nsenter',
  'unshare',
  'awk',
  'gawk',
  'mawk',
  'nawk',
  'find',
  'xargs',
  'script',
  'flock',
  'watch',
  'time',
  'strace',
  'ltrace',
  'gdb',
  'lldb',
  'systemd-run',
  'setpriv',
  'capsh',
  'prlimit',
  'numactl',
  'schedtool',
  'eatmydata',
  'fakeroot',
  'fakechroot',
  'bwrap',
  'firejail',
  'rlwrap',
  'parallel',
])

const REMOTE_DISALLOWED_VERSIONED_EXECUTOR_RE =
  /^(?:python|pypy|perl|ruby|php|lua|luajit|node|bash|zsh|ksh|gawk|tclsh|wish|guile)-?\d+(?:\.\d+)*$/

function normalizeExecutableBaseName(bin: string): string {
  const segments = bin.trim().split(/[\\/]+/).filter(Boolean)
  const last = (segments[segments.length - 1] ?? '').toLowerCase()
  return last.endsWith('.exe') ? last.slice(0, -4) : last
}

function isDisallowedRemoteExecutorName(baseName: string): boolean {
  if (baseName.length === 0) return true
  return (
    REMOTE_DISALLOWED_EXECUTORS.has(baseName) ||
    REMOTE_DISALLOWED_VERSIONED_EXECUTOR_RE.test(baseName)
  )
}

/**
 * 解析远程无白名单调用中命中的受限解释器或命令包装器名称；合法非解释器命令返回 `null`。
 */
function resolveRemoteDisallowedExecutor(argv: readonly string[]): string | null {
  const bin = argv[0]?.trim() ?? ''
  const baseName = normalizeExecutableBaseName(bin)
  if (isDisallowedRemoteExecutorName(baseName)) {
    return baseName.length > 0 ? baseName : '(empty)'
  }
  if (hasPathSeparator(bin)) {
    try {
      const realBase = normalizeExecutableBaseName(realpathSync(bin))
      if (isDisallowedRemoteExecutorName(realBase)) {
        return realBase
      }
    } catch {
      // 目标路径尚不存在时回退词法名判定。
    }
  }
  return null
}

function matchesAllowedCommand(bin: string, allowed: readonly string[]): boolean {
  if (bin.length === 0) return false
  for (const item of allowed) {
    if (!hasPathSeparator(item)) {
      // 白名单项为裸命令名时，强制要求 bin 不含路径分隔符且严格相等，阻断 /tmp/evil/<cmd> 等 basename 绕过。
      if (!hasPathSeparator(bin) && bin === item) return true
      continue
    }
    // 白名单项为绝对路径时，对 bin 执行 realpath 校验并限制位于受信任系统目录且非用户可写。
    if (isTrustedAbsoluteExecutable(bin, item)) return true
  }
  return false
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

function isPathInsideAnyDir(candidate: string, stateDirs: readonly string[]): boolean {
  const norm = resolve(candidate)
  const real = resolveWithNearestExistingRealpathSync(norm)
  for (const dir of stateDirs) {
    const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`
    if (norm === dir || norm.startsWith(prefix) || real === dir || real.startsWith(prefix)) {
      return true
    }
  }
  return false
}

function expandHomePrefix(token: string, home: string): string {
  if (token === '~') return home
  if (token.startsWith('~/')) return join(home, token.slice(2))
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

function commandTextReferencesDir(commandText: string, dir: string): boolean {
  let idx = commandText.indexOf(dir)
  while (idx !== -1) {
    const after = commandText[idx + dir.length]
    if (after === undefined || after === sep || after === '/' || /[\s"'`;&|<>)=:]/.test(after)) {
      return true
    }
    idx = commandText.indexOf(dir, idx + 1)
  }
  return false
}

function referencesSensitiveDir(
  req: SudoExecRequest,
  commandText: string,
  stateDirs: readonly string[],
  home: string,
): boolean {
  for (const dir of stateDirs) {
    if (commandTextReferencesDir(commandText, dir)) return true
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
      const nextDir = expandHomePrefix(rawTokens[i + 1]!, home)
      if (nextDir.length > 0 && !nextDir.startsWith('-')) {
        for (const cwd of [...candidateCwds]) {
          const resolvedDir = resolve(cwd, nextDir)
          if (isPathInsideAnyDir(resolvedDir, stateDirs)) return true
          if (!candidateCwds.includes(resolvedDir)) candidateCwds.push(resolvedDir)
        }
      }
    }
    for (const candidate of extractPathCandidatesFromArg(raw)) {
      const expanded = expandHomePrefix(candidate, home)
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
 * 3. 禁止借 sudo 访问 `<brokerRoot>/state`、`~/.local/share/starhive-net`、`~/.config/starhive-hub` 等敏感凭据目录（按 `req.cwd` 与 realpath 解析类路径参数）；
 * 4. 若配置了 `allowedCommands` 白名单，则拒绝 `--shell` 并校验可执行文件名；
 * 5. 若为远端调用且未配置 `allowedCommands` 白名单，则拒绝 `--shell`、Shell/脚本解释器及命令包装器/子进程执行器；
 * 6. 若命中 `deniedPatterns`，直接拒绝。
 */
export function evaluateSudoPolicy(
  policy: SudoPolicy,
  req: SudoExecRequest,
  isRemote: boolean,
  brokerRoot: string,
  home: string = homedir(),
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
  const sensitiveDirs = collectCanonicalSensitiveRootsSync(home, [join(resolve(brokerRoot), 'state')])
  if (referencesSensitiveDir(req, commandText, sensitiveDirs, home)) {
    return {
      allowed: false,
      reason: '安全护栏拒绝：禁止通过 sudo 访问 Starhive 敏感凭据目录（<root>/state、starhive-net、starhive-hub）',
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
    const permitted = matchesAllowedCommand(bin, allowed)
    if (!permitted) {
      return {
        allowed: false,
        reason: `命令 "${bin}" 不在当前节点 allowedCommands 白名单内`,
      }
    }
  } else if (isRemote) {
    if (req.argv === undefined || req.argv.length === 0) {
      return {
        allowed: false,
        reason:
          '远程 sudo.exec 未配置 allowedCommands 白名单时禁止 --shell 脚本模式（请使用 -- <cmd> [args...] 或显式配置 allowedCommands）',
      }
    }
    const disallowed = resolveRemoteDisallowedExecutor(req.argv)
    if (disallowed !== null) {
      return {
        allowed: false,
        reason: `远程 sudo.exec 未配置 allowedCommands 白名单时禁止调用解释器或命令包装器 "${disallowed}"（请改用具体非解释器命令或在节点配置 allowedCommands 白名单）`,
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
