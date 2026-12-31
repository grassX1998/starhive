import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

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
  isInsideSensitiveRoot,
  resolveWithNearestExistingRealpathSync,
} from '../shared/sensitivePaths.js'
import {
  collectSudoProtectedDirs,
  SENSITIVE_RELATIVE_PATH_SEGMENTS,
} from './protectedPaths.js'
import {
  evaluateRemoteStructuredPolicy,
  isLegacyUnrestrictedRemoteBlocked,
  matchesAllowedCommand,
  resolveEffectiveRemoteProfile,
} from './remoteRules.js'

export {
  brokerMacosAuthDir,
  brokerMacosAuthTokenPath,
  brokerSystemdAuthDropInDir,
  brokerSystemdAuthDropInPath,
  DEFAULT_BROKER_LAUNCHD_PLIST_PATH,
  DEFAULT_SUDOD_AUDIT_DIR,
  DEFAULT_SUDOD_AUDIT_PATH,
  DEFAULT_SUDOD_AUTH_TOKEN_PATH,
  DEFAULT_SUDOD_CONFIG_DIR,
  DEFAULT_SUDOD_LAUNCHD_PLIST_PATH,
  DEFAULT_SUDOD_POLICY_PATH,
  DEFAULT_SUDOD_SYSTEMD_DROPIN_DIR,
  DEFAULT_SUDOD_SYSTEMD_UNIT_PATH,
  ETC_SUDOERS_DIR,
  ETC_SUDOERS_PATH,
} from './protectedPaths.js'

export const DEFAULT_SUDO_TIMEOUT_MS = 60_000
export const DEFAULT_SUDO_MAX_TIMEOUT_MS = 300_000
const AUDIT_MAX_BYTES = 5 * 1024 * 1024

export const DEFAULT_SUDO_POLICY: SudoPolicy = {
  enabled: false,
  allowRemote: false,
  remoteProfile: 'none',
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
    remoteProfile: resolveEffectiveRemoteProfile(policy),
    remoteRulesCount: policy.remoteRules?.length ?? 0,
    remoteAllowedServicesCount: policy.remoteAllowedServices?.length ?? 0,
    legacyUnrestrictedRemoteBlocked: isLegacyUnrestrictedRemoteBlocked(policy),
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
  matchedRule?: string
  denialCode?: string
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
  allowRootMountArg = false,
): boolean {
  const norm = resolve(candidate)
  const real = resolveWithNearestExistingRealpathSync(norm)
  const skipRootAncestor = allowRootMountArg && isFilesystemRoot(norm) && isFilesystemRoot(real)
  for (const dir of stateDirs) {
    if (isInsideSensitiveRoot(dir, norm) || isInsideSensitiveRoot(dir, real)) {
      return true
    }
    if (
      forbidAncestors &&
      !skipRootAncestor &&
      (isInsideSensitiveRoot(norm, dir) || isInsideSensitiveRoot(real, dir))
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

/** 切目录/改根/改仓库根目录类旗标（提取目标目录加入 `candidateCwds` 并在多基址下校验）。 */
const CHANGE_DIR_FLAGS = new Set([
  '-C',
  '--directory',
  '--chdir',
  '-D',
  '--root',
  '--prefix',
  '--git-dir',
  '--work-tree',
])

const ATTACHED_CHANGE_DIR_PREFIXES = ['-C', '-D'] as const

function extractChangeDirTarget(rawTokens: readonly string[], index: number): string | null {
  const raw = rawTokens[index]!
  if (raw === 'cd' && index + 1 < rawTokens.length) {
    const next = rawTokens[index + 1]!
    return next.startsWith('-') ? null : next
  }
  if (CHANGE_DIR_FLAGS.has(raw) && index + 1 < rawTokens.length) {
    return rawTokens[index + 1]!
  }
  const eqIdx = raw.indexOf('=')
  if (eqIdx > 0 && eqIdx < raw.length - 1) {
    const flag = raw.slice(0, eqIdx)
    if (CHANGE_DIR_FLAGS.has(flag)) {
      return raw.slice(eqIdx + 1)
    }
  }
  for (const prefix of ATTACHED_CHANGE_DIR_PREFIXES) {
    if (raw.startsWith(prefix) && raw.length > prefix.length) {
      return raw.slice(prefix.length)
    }
  }
  return null
}

function extractPathCandidatesFromArg(arg: string): string[] {
  const trimmed = arg.trim()
  if (trimmed.length === 0) return []
  const out: string[] = []
  const eqIdx = trimmed.indexOf('=')
  if (eqIdx > 0 && eqIdx < trimmed.length - 1) {
    out.push(trimmed.slice(eqIdx + 1))
  }
  // 拆解短选项粘连形式（如 -C/、-f/etc/starhive-sudod/auth.token、-D/var/log/starhive-sudod）
  if (/^-[A-Za-z].+/.test(trimmed) && (trimmed.includes('/') || trimmed.includes('..') || trimmed.includes('~'))) {
    out.push(trimmed.slice(2))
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

function commandTextReferencesSegment(commandText: string, segment: string, requireLeadingBoundary: boolean): boolean {
  let idx = commandText.indexOf(segment)
  while (idx !== -1) {
    const before = idx > 0 ? commandText[idx - 1] : undefined
    const after = commandText[idx + segment.length]
    const leadingOk =
      !requireLeadingBoundary ||
      before === undefined ||
      before === sep ||
      before === '/' ||
      /[\s"'`;&|<>)=:]/.test(before)
    const trailingOk =
      after === undefined ||
      after === sep ||
      after === '/' ||
      /[\s"'`;&|<>)=:]/.test(after)
    if (leadingOk && trailingOk) return true
    idx = commandText.indexOf(segment, idx + 1)
  }
  return false
}

function referencesSensitiveDir(
  req: SudoExecRequest,
  commandText: string,
  stateDirs: readonly string[],
  home: string,
  allowRootMountArg: boolean,
): boolean {
  for (const dir of stateDirs) {
    if (commandTextReferencesSegment(commandText, dir, false)) return true
  }
  for (const relSeg of SENSITIVE_RELATIVE_PATH_SEGMENTS) {
    if (commandTextReferencesSegment(commandText, relSeg, true)) return true
  }

  const baseCwd = req.cwd !== undefined ? resolve(req.cwd) : process.cwd()
  if (req.cwd !== undefined && touchesSensitiveDir(baseCwd, stateDirs, false, false)) {
    return true
  }

  const candidateCwds = [baseCwd]
  const rawTokens =
    req.argv !== undefined ? req.argv : req.shell !== undefined ? tokenizeShellCommand(req.shell) : []

  for (let i = 0; i < rawTokens.length; i += 1) {
    const raw = rawTokens[i]!
    const changeDirTarget = extractChangeDirTarget(rawTokens, i)
    if (changeDirTarget !== null) {
      const nextDir = expandHomePrefix(changeDirTarget, home)
      if (nextDir.length > 0) {
        for (const cwd of [...candidateCwds]) {
          const resolvedDir = resolve(cwd, nextDir)
          // 切目录目标本身不得指向敏感目录或其祖先（包括 `/`）
          if (touchesSensitiveDir(resolvedDir, stateDirs, raw !== 'cd', false)) return true
          if (!candidateCwds.includes(resolvedDir)) candidateCwds.push(resolvedDir)
        }
      }
    }

    for (const candidate of extractPathCandidatesFromArg(raw)) {
      const expanded = expandHomePrefix(candidate, home)
      if (expanded.length === 0) continue
      const isBareRoot = expanded === '/'
      for (const cwd of candidateCwds) {
        const resolved = resolve(cwd, expanded)
        if (touchesSensitiveDir(resolved, stateDirs, true, allowRootMountArg && isBareRoot)) {
          return true
        }
      }
      // 强制隐式 `/` 基址校验：阻断相对路径配合任意切目录参数（如 `tar -C / ... etc/starhive-sudod/sudo-policy.json`）绕过
      if (!expanded.startsWith('/')) {
        const resolvedFromRoot = resolve('/', expanded)
        if (!isFilesystemRoot(resolvedFromRoot) && touchesSensitiveDir(resolvedFromRoot, stateDirs, true, false)) {
          return true
        }
        // 隐式 `home` 基址内部校验：阻断相对 home 敏感路径（如 `.local/share/starhive-broker2/state/...`）
        const resolvedFromHome = resolve(home, expanded)
        if (touchesSensitiveDir(resolvedFromHome, stateDirs, false, false)) {
          return true
        }
      }
    }
  }
  return false
}

function isLocalBenignRootMountCommand(req: SudoExecRequest): boolean {
  if (req.argv === undefined || req.argv.length === 0) return false
  return matchesAllowedCommand(req.argv[0]!, ['df', '/usr/bin/df', '/bin/df'])
}

/**
 * 在目标节点评估本地/远程策略：
 * 1. 必须已显式开启 `enabled: true`；
 * 2. 远端调用默认拒绝（`allowRemote` 默认 `false`），开启后强制校验结构化白名单（`remoteProfile` / `remoteRules`），空白名单 Fail-Closed；
 * 3. 多基址（含隐式 `'/'` 与 `home`）敏感目录护栏，阻断 `<brokerRoot>/state`、`/etc/starhive-sudod`、`/var/log/starhive-sudod`、`10-sudod-auth.conf`、`/etc/sudoers*`、systemd unit/plist、`starhive-net`、`starhive-hub` 及其祖先目录；
 * 4. 本机若配置了 `allowedCommands` 白名单，拒绝 `--shell` 并校验可执行文件名/受信任绝对路径；
 * 5. 本机与远程均受 `deniedPatterns` 约束。
 */
export function evaluateSudoPolicy(
  policy: SudoPolicy,
  req: SudoExecRequest,
  isRemote: boolean,
  brokerRoot: string,
  home: string = homedir(),
  extraSensitiveDirs: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): PolicyEvaluation {
  if (!policy.enabled) {
    return {
      allowed: false,
      denialCode: 'SUDO_DISABLED',
      reason:
        '当前节点未启用免密 sudo（enabled=false）。请在该节点终端运行：sudo node ~/.local/share/starhive-broker2/current/main.mjs sudo setup',
    }
  }
  if (isRemote && !policy.allowRemote) {
    return {
      allowed: false,
      denialCode: 'REMOTE_DISABLED',
      reason:
        '目标节点已配置为仅允许本机执行 sudo（allowRemote=false），拒绝远程调用。如需启用受控远程白名单，请在目标节点运行：sudo node ~/.local/share/starhive-broker2/current/main.mjs sudo setup --allow-remote --remote-profile readonly-diag',
    }
  }

  let matchedRule: string | undefined
  let allowRootMountArg = !isRemote && isLocalBenignRootMountCommand(req)

  if (isRemote) {
    const remoteDecision = evaluateRemoteStructuredPolicy(policy, req, platform)
    if (!remoteDecision.allowed) {
      return {
        allowed: false,
        ...(remoteDecision.denialCode !== undefined ? { denialCode: remoteDecision.denialCode } : {}),
        ...(remoteDecision.reason !== undefined ? { reason: remoteDecision.reason } : {}),
      }
    }
    matchedRule = remoteDecision.matchedRule
    allowRootMountArg = remoteDecision.allowRootMountArg === true
  }

  const commandText = formatSudoCommand(req)
  const sensitiveDirs = collectSudoProtectedDirs({
    brokerRoot,
    brokerHome: home,
    extraSensitiveDirs,
  })
  if (referencesSensitiveDir(req, commandText, sensitiveDirs, home, allowRootMountArg)) {
    return {
      allowed: false,
      denialCode: 'SENSITIVE_PATH_FORBIDDEN',
      reason:
        '安全护栏拒绝：禁止通过 sudo 访问 Starhive 敏感凭据与策略目录、sudoers、认证 drop-in 或其祖先目录',
    }
  }

  if (!isRemote) {
    const allowed = policy.allowedCommands
    if (allowed !== undefined && allowed.length > 0) {
      if (req.argv === undefined || req.argv.length === 0) {
        return {
          allowed: false,
          denialCode: 'LOCAL_SHELL_FORBIDDEN_WITH_WHITELIST',
          reason:
            '当前节点启用了 allowedCommands 白名单，拒绝 --shell 脚本模式（请使用 -- <cmd> [args...]）',
        }
      }
      const bin = req.argv[0] ?? ''
      if (!matchesAllowedCommand(bin, allowed)) {
        return {
          allowed: false,
          denialCode: 'LOCAL_COMMAND_NOT_ALLOWED',
          reason: `命令 "${bin}" 不在当前节点 allowedCommands 白名单内`,
        }
      }
      matchedRule = `local-whitelist:${bin}`
    }
  }

  const denied = policy.deniedPatterns
  if (denied !== undefined && denied.length > 0) {
    for (const pattern of denied) {
      if (matchesPattern(commandText, pattern)) {
        return {
          allowed: false,
          denialCode: 'DENIED_PATTERN',
          reason: `命令命中当前节点拒绝模式 "${pattern}"`,
        }
      }
    }
  }

  return {
    allowed: true,
    ...(matchedRule !== undefined ? { matchedRule } : {}),
  }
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
