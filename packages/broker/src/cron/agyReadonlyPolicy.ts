import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import type { ChatApprovalRequestEvent } from '../chat/log.js'
import {
  inspectShellCommandSafety,
  parseShellCommand,
  unwrapPrefixCommand,
} from './readonlyCommandGuard.js'

export interface AgyPermissionRule {
  raw: string
  action: string
  pattern: string
}

export interface AgyPermissionsConfig {
  allow: readonly AgyPermissionRule[]
  ask: readonly AgyPermissionRule[]
  deny: readonly AgyPermissionRule[]
}

export type AgyRuleDecision = 'allow' | 'ask' | 'deny' | 'unmatched'

export interface ReadonlyApprovalEvaluation {
  allow: boolean
  reason: string
}

const EMPTY_PERMISSIONS: AgyPermissionsConfig = { allow: [], ask: [], deny: [] }

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'patch_file',
  'apply_patch',
  'exit_plan_mode',
  'write',
  'edit',
  'notebookedit',
])

const READ_FILE_TOOL_NAMES = new Set(['read_file', 'view_file', 'read'])
const COMMAND_TOOL_NAMES = new Set(['run_command', 'bash', 'shell', 'execute', 'command'])
const MAX_BUILTIN_RECURSION_DEPTH = 4
const STANDARD_BIN_PREFIXES = ['/usr/bin/', '/bin/', '/usr/local/bin/', '/opt/homebrew/bin/']

/**
 * Cron 只读巡检内置标准只读命令白名单（fail-closed）：
 * - 仅包含常见只读检索/阅读/文本过滤/版本控制/诊断命令，所有写参数与危险子命令由 readonlyCommandGuard 强制拦截；
 * - 未知二进制或自定义脚本（含相对/非标准路径）不在此名单中，仍须在 agy settings.json permissions.allow 中显式放行。
 */
const BUILTIN_READONLY_COMMANDS = new Set([
  // 目录与文件检索/读取
  'ls', 'dir', 'tree', 'find', 'fd', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack',
  'cat', 'head', 'tail', 'nl', 'tac', 'rev', 'less', 'more', 'bat',
  'stat', 'file', 'wc', 'du', 'df', 'realpath', 'readlink', 'dirname', 'basename',
  'pwd', 'which', 'whereis', 'type',
  // 纯文本处理、格式化与对比
  'sort', 'uniq', 'cut', 'tr', 'sed', 'awk', 'gawk', 'mawk', 'diff', 'comm', 'cmp',
  'fmt', 'fold', 'column', 'expand', 'unexpand', 'paste', 'join', 'strings',
  'hexdump', 'xxd', 'od', 'jq', 'yq', 'echo', 'printf', 'true', 'false', 'test', '[', 'xargs',
  // 版本控制与只读代码托管查询
  'git', 'gh',
  // 系统、哈希与只读诊断信息
  'date', 'uname', 'hostname', 'uptime', 'whoami', 'id', 'ps', 'free', 'nproc',
  'lscpu', 'lsblk', 'env', 'printenv', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum',
  'shasum', 'cksum', 'journalctl', 'systemctl',
  // 归档只读查看
  'tar', 'unzip',
])

/** 解析单条 Antigravity 权限规则（形如 `command(...)` / `read_file(...)`）。 */
export function parseAgyPermissionRule(raw: unknown): AgyPermissionRule | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  if (trimmed === '*') return { raw: trimmed, action: '*', pattern: '*' }
  const match = /^([A-Za-z0-9_*:-]+)\(([\s\S]*)\)$/.exec(trimmed)
  if (!match) return null
  const action = match[1]!.trim().toLowerCase()
  const pattern = match[2]!.trim()
  if (action.length === 0 || pattern.length === 0) return null
  return { raw: trimmed, action, pattern }
}

function resolveHomeDir(homeDir?: string): string {
  if (homeDir !== undefined && homeDir.trim().length > 0) return homeDir
  return process.env.HOME && process.env.HOME.trim().length > 0 ? process.env.HOME : homedir()
}

/** 从 `~/.gemini/antigravity-cli/settings.json` 读取 `permissions.{allow,ask,deny}` 规则。 */
export function loadAgyPermissions(homeDir?: string): AgyPermissionsConfig {
  const settingsPath = join(resolveHomeDir(homeDir), '.gemini', 'antigravity-cli', 'settings.json')
  if (!existsSync(settingsPath)) return EMPTY_PERMISSIONS
  try {
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as unknown
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return EMPTY_PERMISSIONS
    const perms = (raw as { permissions?: unknown }).permissions
    if (perms === null || typeof perms !== 'object' || Array.isArray(perms)) return EMPTY_PERMISSIONS
    const obj = perms as { allow?: unknown; ask?: unknown; deny?: unknown }
    const parseList = (list: unknown): AgyPermissionRule[] =>
      Array.isArray(list)
        ? list.map(parseAgyPermissionRule).filter((r): r is AgyPermissionRule => r !== null)
        : []
    return {
      allow: parseList(obj.allow),
      ask: parseList(obj.ask),
      deny: parseList(obj.deny),
    }
  } catch {
    return EMPTY_PERMISSIONS
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*')
  return new RegExp(`^${escaped}$`)
}

function hasShellCombinators(command: string): boolean {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      i += 1
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '`' || (ch === '$' && command[i + 1] === '(')) return true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r' || ch === '`') return true
    if (ch === '$' && command[i + 1] === '(') return true
  }
  return false
}

function matchesCommandRule(rule: AgyPermissionRule, command: string): boolean {
  if (rule.action !== '*' && rule.action !== 'command' && rule.action !== 'run_command') return false
  const cmd = command.trim()
  if (cmd.length === 0) return false
  const pat = rule.pattern
  if (pat === '*') return true
  if (pat.includes('*')) return globToRegExp(pat).test(cmd)
  if (cmd === pat) return true
  // 简单命令前缀规则（如 command(ls) / command(git status)）仅对单条无组合符命令生效，避免绕过。
  if (!hasShellCombinators(pat) && !hasShellCombinators(cmd)) {
    return cmd.startsWith(`${pat} `) || cmd.startsWith(`${pat}\t`)
  }
  return false
}

function expandHomePrefix(value: string, homeDir?: string): string {
  if (!value.startsWith('~/') && value !== '~') return value
  const home = resolveHomeDir(homeDir)
  return value === '~' ? home : join(home, value.slice(2))
}

function matchesReadFileRule(rule: AgyPermissionRule, targetPath: string, homeDir?: string): boolean {
  if (rule.action !== '*' && rule.action !== 'read_file') return false
  const target = expandHomePrefix(targetPath.trim(), homeDir).replace(/\\/g, '/')
  if (target.length === 0) return false
  const pat = expandHomePrefix(rule.pattern, homeDir).replace(/\\/g, '/')
  if (pat === '*') return true
  if (pat.includes('*')) {
    const regex = globToRegExp(pat)
    return regex.test(target) || regex.test(basename(target))
  }
  if (pat.endsWith('/')) {
    const prefix = pat.slice(0, -1)
    return target === prefix || target.startsWith(pat) || target.includes(`/${pat}`)
  }
  return target === pat || target.endsWith(`/${pat}`) || basename(target) === pat
}

/** 按 Antigravity 规则优先级（deny > ask > allow）评估单条命令权限。 */
export function matchAgyCommandPermission(
  command: string,
  permissions: AgyPermissionsConfig,
): AgyRuleDecision {
  const trimmed = command.trim()
  if (trimmed.length === 0) return 'unmatched'
  const parsed = parseShellCommand(trimmed)
  const candidates = [trimmed, ...parsed.segmentTexts, ...parsed.substitutions]

  for (const candidate of candidates) {
    if (permissions.deny.some(rule => matchesCommandRule(rule, candidate))) return 'deny'
  }
  for (const candidate of candidates) {
    if (permissions.ask.some(rule => matchesCommandRule(rule, candidate))) return 'ask'
  }
  if (permissions.allow.some(rule => matchesCommandRule(rule, trimmed))) return 'allow'
  if (
    parsed.segmentTexts.length > 1 &&
    parsed.segmentTexts.every(seg => permissions.allow.some(rule => matchesCommandRule(rule, seg)))
  ) {
    return 'allow'
  }
  return 'unmatched'
}

/** 按 Antigravity 规则优先级（deny > ask > allow）评估 read_file 权限。 */
export function matchAgyReadFilePermission(
  targetPath: string,
  permissions: AgyPermissionsConfig,
  homeDir?: string,
): AgyRuleDecision {
  if (permissions.deny.some(rule => matchesReadFileRule(rule, targetPath, homeDir))) return 'deny'
  if (permissions.ask.some(rule => matchesReadFileRule(rule, targetPath, homeDir))) return 'ask'
  if (permissions.allow.some(rule => matchesReadFileRule(rule, targetPath, homeDir))) return 'allow'
  return 'unmatched'
}

function extractBuiltinCommandName(rawCmd: string): string | null {
  if (rawCmd.includes('\\')) return null
  if (!rawCmd.includes('/')) return rawCmd.toLowerCase()
  for (const prefix of STANDARD_BIN_PREFIXES) {
    if (rawCmd.startsWith(prefix)) {
      const rest = rawCmd.slice(prefix.length)
      if (rest.length > 0 && !rest.includes('/')) return rest.toLowerCase()
      return null
    }
  }
  return null
}

function isBuiltinReadonlySegment(tokens: readonly string[], depth = 0): boolean {
  if (depth > MAX_BUILTIN_RECURSION_DEPTH) return false
  const effective = unwrapPrefixCommand(tokens)
  if (effective.length === 0) return true
  const cmd = extractBuiltinCommandName(effective[0]!)
  if (cmd === null || !BUILTIN_READONLY_COMMANDS.has(cmd)) return false
  if (cmd === 'xargs') {
    const args = effective.slice(1)
    let j = 0
    while (j < args.length) {
      const tok = args[j]!
      if (tok === '--') { j += 1; break }
      if (['-n', '-P', '-I', '-L', '-d', '-E', '-s'].includes(tok)) { j += 2; continue }
      if (tok.startsWith('-')) { j += 1; continue }
      break
    }
    return j < args.length ? isBuiltinReadonlySegment(args.slice(j), depth + 1) : true
  }
  return true
}

/**
 * 判断命令是否可通过「settings.json permissions.allow 与内置标准只读白名单」的组合校验（fail-closed）：
 * - 任一命令段或命令替换体若命中 deny / ask，均由调用方（及递归校验）拒绝；
 * - 管道/组合命令的每一段均须命中 settings.json permissions.allow 或内置只读白名单；
 * - 所有命令替换体 $() / `...` 也须递归满足相同要求。
 */
export function isCommandAllowedByPolicyOrBuiltin(
  command: string,
  permissions: AgyPermissionsConfig,
  depth = 0,
): boolean {
  if (depth > MAX_BUILTIN_RECURSION_DEPTH) return false
  const trimmed = command.trim()
  if (trimmed.length === 0) return false
  const parsed = parseShellCommand(trimmed)
  if (parsed.unsafeReason !== undefined || parsed.segments.length === 0) return false

  for (const sub of parsed.substitutions) {
    const subDecision = matchAgyCommandPermission(sub, permissions)
    if (subDecision === 'deny' || subDecision === 'ask') return false
    if (subDecision !== 'allow' && !isCommandAllowedByPolicyOrBuiltin(sub, permissions, depth + 1)) {
      return false
    }
  }

  for (let i = 0; i < parsed.segments.length; i += 1) {
    const segTokens = parsed.segments[i]!
    const segText = parsed.segmentTexts[i] ?? ''
    const allowedBySettings =
      segText.length > 0 && permissions.allow.some(rule => matchesCommandRule(rule, segText))
    if (!allowedBySettings && !isBuiltinReadonlySegment(segTokens, depth)) {
      return false
    }
  }
  return true
}

/**
 * 评估 Cron 只读巡检（agy 引擎）收到的单条审批请求是否可安全自动放行：
 * 1. 所有文件写入/修改/删除/计划确认类审批一律拒绝；
 * 2. run_command 须同时通过：① 未命中 settings.json permissions.deny/ask；② 命中 settings.json permissions.allow 或内置标准只读巡检白名单；③ 通过只读安全护栏；
 * 3. read_file 须命中 settings.json read_file permissions.allow（且未命中 deny/ask）；
 * 4. 其余未知工具一律拒绝（fail-closed）。
 */
export function evaluateAgyReadonlyApproval(
  req: ChatApprovalRequestEvent,
  permissions: AgyPermissionsConfig,
  homeDir?: string,
): ReadonlyApprovalEvaluation {
  if (!req.choices.includes('once')) {
    return { allow: false, reason: '审批选项不支持自动放行（缺少 once）' }
  }

  const lowerTool = req.tool.trim().toLowerCase()
  if (req.kind === 'file' || req.kind === 'edit' || req.kind === 'plan' || WRITE_TOOL_NAMES.has(lowerTool)) {
    return { allow: false, reason: `禁止写文件或变更类操作（${req.tool}）` }
  }

  if (req.kind === 'command' && COMMAND_TOOL_NAMES.has(lowerTool)) {
    const command = req.command?.trim()
    if (command === undefined || command.length === 0) {
      return { allow: false, reason: '缺少可校验的命令文本' }
    }
    const permDecision = matchAgyCommandPermission(command, permissions)
    if (permDecision === 'deny') {
      return { allow: false, reason: '命令命中 agy settings.json permissions.deny' }
    }
    if (permDecision === 'ask') {
      return { allow: false, reason: '命令命中 agy settings.json permissions.ask，需人工审批' }
    }
    const unsafeReason = inspectShellCommandSafety(command)
    if (unsafeReason !== undefined) {
      return { allow: false, reason: `命令未通过只读安全护栏：${unsafeReason}` }
    }
    const allowedByBuiltinOrMixed =
      permDecision === 'allow' ? false : isCommandAllowedByPolicyOrBuiltin(command, permissions)
    if (permDecision !== 'allow' && !allowedByBuiltinOrMixed) {
      return { allow: false, reason: '命令未在 agy settings.json permissions.allow 或内置只读白名单中放行' }
    }
    return {
      allow: true,
      reason:
        permDecision === 'allow'
          ? '命中 agy settings.json permissions.allow 且通过只读安全护栏'
          : '命中内置标准只读巡检白名单且通过只读安全护栏',
    }
  }

  if (req.kind === 'tool' && READ_FILE_TOOL_NAMES.has(lowerTool)) {
    const target = req.target?.trim()
    if (target === undefined || target.length === 0) {
      return { allow: false, reason: '缺少可校验的读取路径' }
    }
    const permDecision = matchAgyReadFilePermission(target, permissions, homeDir)
    if (permDecision === 'deny') {
      return { allow: false, reason: '读取路径命中 agy settings.json permissions.deny' }
    }
    if (permDecision === 'ask') {
      return { allow: false, reason: '读取路径命中 agy settings.json permissions.ask，需人工审批' }
    }
    if (permDecision !== 'allow') {
      return { allow: false, reason: '读取路径未在 agy settings.json permissions.allow 中放行' }
    }
    return { allow: true, reason: '命中 agy settings.json read_file permissions.allow' }
  }

  return { allow: false, reason: `不支持在只读巡检中自动放行工具（${req.tool}）` }
}
