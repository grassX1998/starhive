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
  isInsideSensitiveRoot,
  resolveWithNearestExistingRealpathSync,
} from '../shared/sensitivePaths.js'

export const DEFAULT_SUDO_TIMEOUT_MS = 60_000
export const DEFAULT_SUDO_MAX_TIMEOUT_MS = 300_000
const AUDIT_MAX_BYTES = 5 * 1024 * 1024

/** `starhive-sudod` 系统级 root-only 策略、凭据与审计默认路径。 */
export const DEFAULT_SUDOD_CONFIG_DIR = '/etc/starhive-sudod'
export const DEFAULT_SUDOD_POLICY_PATH = '/etc/starhive-sudod/sudo-policy.json'
export const DEFAULT_SUDOD_AUTH_TOKEN_PATH = '/etc/starhive-sudod/auth.token'
export const DEFAULT_SUDOD_AUDIT_DIR = '/var/log/starhive-sudod'
export const DEFAULT_SUDOD_AUDIT_PATH = '/var/log/starhive-sudod/sudo-audit.jsonl'
export const DEFAULT_SUDOD_SYSTEMD_UNIT_PATH = '/etc/systemd/system/starhive-sudod.service'
export const DEFAULT_SUDOD_LAUNCHD_PLIST_PATH = '/Library/LaunchDaemons/com.starhive.sudod.plist'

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

export function loadSudoPolicyFromFile(filePath: string): SudoPolicy {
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

export function loadSudoPolicy(root: string): SudoPolicy {
  return loadSudoPolicyFromFile(sudoPolicyFilePath(root))
}

export function saveSudoPolicyToFile(filePath: string, policy: SudoPolicy, mode = 0o600): SudoPolicy {
  const validated = sudoPolicySchema.parse(policy)
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  atomicWriteJsonSync(filePath, validated, mode)
  return validated
}

export function saveSudoPolicy(root: string, policy: SudoPolicy): SudoPolicy {
  return saveSudoPolicyToFile(sudoPolicyFilePath(root), policy, 0o600)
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

function isFilesystemRoot(p: string): boolean {
  return dirname(p) === p
}

function touchesSensitiveDir(
  candidate: string,
  stateDirs: readonly string[],
  forbidAncestors = false,
): boolean {
  const norm = resolve(candidate)
  const real = resolveWithNearestExistingRealpathSync(norm)
  for (const dir of stateDirs) {
    if (isInsideSensitiveRoot(dir, norm) || isInsideSensitiveRoot(dir, real)) {
      return true
    }
    if (
      forbidAncestors &&
      ((!isFilesystemRoot(norm) && isInsideSensitiveRoot(norm, dir)) ||
        (!isFilesystemRoot(real) && isInsideSensitiveRoot(real, dir)))
    ) {
      return true
    }
  }
  return false
}

function expandHomePrefix(token: string, home: string): string {
  if (token === '~' || token === '$HOME' || token === '${HOME}') return home
  if (token.startsWith('~/')) return join(home, token.slice(2))
  if (token.startsWith('$HOME/')) return join(home, token.slice('$HOME/'.length))
  if (token.startsWith('${HOME}/')) return join(home, token.slice('${HOME}/'.length))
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
  if (req.cwd !== undefined && touchesSensitiveDir(baseCwd, stateDirs, false)) {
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
          if (touchesSensitiveDir(resolvedDir, stateDirs, false)) return true
          if (!candidateCwds.includes(resolvedDir)) candidateCwds.push(resolvedDir)
        }
      }
    }
    for (const candidate of extractPathCandidatesFromArg(raw)) {
      const expanded = expandHomePrefix(candidate, home)
      if (expanded.length === 0) continue
      for (const cwd of candidateCwds) {
        const resolved = resolve(cwd, expanded)
        if (touchesSensitiveDir(resolved, stateDirs, true)) return true
      }
    }
  }
  return false
}

const REMOTE_DISALLOWED_INTERPRETER_EXACT = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'ash',
  'csh',
  'tcsh',
  'mksh',
  'node',
  'nodejs',
  'deno',
  'bun',
  'pwsh',
  'powershell',
  'cmd',
])

const REMOTE_DISALLOWED_INTERPRETER_RE = /^(?:python|perl|ruby|php)(?:\d+(?:\.\d+)*)?$/

function extractExecutableBasename(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  const parts = trimmed.split(/[/\\]/)
  const base = (parts[parts.length - 1] ?? '').toLowerCase()
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

function isDisallowedRemoteInterpreter(rawCmd: string): boolean {
  const name = extractExecutableBasename(rawCmd)
  if (name.length === 0) return false
  return REMOTE_DISALLOWED_INTERPRETER_EXACT.has(name) || REMOTE_DISALLOWED_INTERPRETER_RE.test(name)
}

/**
 * 解析远程 `sudo.exec` 实际启动的可执行命令名（穿透 `env` 包装器及 `-S` / `KEY=VAL` / 选项参数）。
 * 命中常见 shell / 脚本解释器时返回匹配到的命令名，否则返回 `null`。
 */
function resolveRemoteDisallowedInterpreter(argv: readonly string[]): string | null {
  let tokens = [...argv]
  let depth = 0
  while (tokens.length > 0 && depth < 8) {
    depth += 1
    const head = tokens[0]!
    const base = extractExecutableBasename(head)
    if (base !== 'env') {
      return isDisallowedRemoteInterpreter(head) ? head : null
    }
    // 解析 env 参数，找到实际执行的子命令
    let idx = 1
    let resolvedNext: string[] | null = null
    while (idx < tokens.length) {
      const tok = tokens[idx]!
      if (tok === '--') {
        resolvedNext = tokens.slice(idx + 1)
        break
      }
      if (tok === '-S' || tok === '--split-string') {
        const splitArg = tokens[idx + 1] ?? ''
        resolvedNext = [...tokenizeShellCommand(splitArg), ...tokens.slice(idx + 2)]
        break
      }
      if (tok.startsWith('-S') && tok.length > 2) {
        resolvedNext = [...tokenizeShellCommand(tok.slice(2)), ...tokens.slice(idx + 1)]
        break
      }
      if (tok.startsWith('--split-string=')) {
        resolvedNext = [...tokenizeShellCommand(tok.slice('--split-string='.length)), ...tokens.slice(idx + 1)]
        break
      }
      if (tok === '-u' || tok === '--unset' || tok === '-C' || tok === '--chdir') {
        idx += 2
        continue
      }
      if (tok.startsWith('-')) {
        idx += 1
        continue
      }
      if (tok.includes('=')) {
        idx += 1
        continue
      }
      resolvedNext = tokens.slice(idx)
      break
    }
    if (resolvedNext === null || resolvedNext.length === 0) return null
    tokens = resolvedNext
  }
  return null
}

/**
 * 在目标节点评估本地策略：
 * 1. 必须已显式开启 `enabled: true`；
 * 2. 远端调用必须满足 `allowRemote: true`，且禁止 `--shell` 脚本模式（防止通配符/变量拼接绕过静态路径检查）；
 * 3. 未配置 `allowedCommands` 白名单时，远端调用拒绝直接或经 `env` 间接启动常见 shell / 脚本解释器；
 * 4. 禁止借 sudo 访问 `<brokerRoot>/state`、`/etc/starhive-sudod`、`~/.local/share/starhive-net`、`~/.config/starhive-hub` 等敏感凭据目录及其祖先目录（排除文件系统根 `/`）；
 * 5. 若配置了 `allowedCommands` 白名单，则拒绝 `--shell` 并校验可执行文件名；
 * 6. 若命中 `deniedPatterns`，直接拒绝。
 */
export function evaluateSudoPolicy(
  policy: SudoPolicy,
  req: SudoExecRequest,
  isRemote: boolean,
  brokerRoot: string,
  home: string = homedir(),
  extraSensitiveDirs: readonly string[] = [],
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
  if (isRemote && (req.argv === undefined || req.argv.length === 0)) {
    return {
      allowed: false,
      reason: '安全护栏拒绝：远程 sudo 调用禁止使用 --shell 脚本模式（请使用 -- <cmd> [args...]）',
    }
  }
  const hasAllowedWhitelist = policy.allowedCommands !== undefined && policy.allowedCommands.length > 0
  if (isRemote && !hasAllowedWhitelist && req.argv !== undefined) {
    const blockedInterpreter = resolveRemoteDisallowedInterpreter(req.argv)
    if (blockedInterpreter !== null) {
      return {
        allowed: false,
        reason: `安全护栏拒绝：未配置 allowedCommands 白名单时，远程 sudo 调用禁止启动 shell/脚本解释器 "${blockedInterpreter}"`,
      }
    }
  }

  const commandText = formatSudoCommand(req)
  const protectedExtras = [
    ...(brokerRoot.trim().length > 0 ? [join(resolve(brokerRoot), 'state')] : []),
    DEFAULT_SUDOD_CONFIG_DIR,
    DEFAULT_SUDOD_AUDIT_DIR,
    DEFAULT_SUDOD_SYSTEMD_UNIT_PATH,
    DEFAULT_SUDOD_LAUNCHD_PLIST_PATH,
    ...extraSensitiveDirs,
  ]
  const sensitiveDirs = collectCanonicalSensitiveRootsSync(home, protectedExtras)
  if (referencesSensitiveDir(req, commandText, sensitiveDirs, home)) {
    return {
      allowed: false,
      reason:
        '安全护栏拒绝：禁止通过 sudo 访问 Starhive 敏感凭据与策略目录或其祖先目录（<root>/state、starhive-net、starhive-hub、starhive-sudod）',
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

/** 强制追加脱敏后的审计记录至指定文件，超限自动轮转。 */
export function appendSudoAuditToFile(filePath: string, entry: SudoAuditEntry): void {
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

/** 强制追加脱敏后的审计记录至 `<root>/state/sudo-audit.jsonl`，超限自动轮转。 */
export function appendSudoAudit(root: string, entry: SudoAuditEntry): void {
  appendSudoAuditToFile(sudoAuditFilePath(root), entry)
}

/** 读取指定审计文件最近 N 条记录（按时间倒序返回，最新在前）。 */
export function readSudoAuditFromFile(filePath: string, limit = 20): SudoAuditEntry[] {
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

/** 读取最近 N 条审计记录（按时间倒序返回，最新在前）。 */
export function readSudoAudit(root: string, limit = 20): SudoAuditEntry[] {
  return readSudoAuditFromFile(sudoAuditFilePath(root), limit)
}
