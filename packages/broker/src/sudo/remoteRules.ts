import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

import type {
  SudoExecRequest,
  SudoPolicy,
  SudoRemoteProfile,
  SudoRemoteRule,
} from '@starhive/protocol'

import {
  matchReadonlyDiagPreset,
  matchServiceOpsPreset,
  type BuiltinRemoteMatch,
} from './remotePresets.js'
import {
  GLOBAL_DENIED_REMOTE_FLAGS,
  hasPathSeparator,
  isShortFlagBundleAllowed,
  matchesAllowedCommand,
  splitFlagToken,
  validateRemoteAllowedServiceName,
} from './remoteRuleHelpers.js'

export {
  hasPathSeparator,
  isTrustedAbsoluteExecutable,
  matchesAllowedCommand,
  normalizeServiceName,
  validateRemoteAllowedServiceName,
} from './remoteRuleHelpers.js'

export const REMOTE_SETUP_HINT_CMD =
  'sudo node ~/.local/share/starhive-broker2/current/main.mjs sudo setup --allow-remote --remote-profile readonly-diag'

/** macOS（无内核挂载命名空间隔离）严禁在远程白名单放行的通用 Shell/解释器/归档/文件工具。 */
const DARWIN_FORBIDDEN_REMOTE_BINARIES = new Set([
  'sh', 'bash', 'dash', 'zsh', 'ksh', 'csh', 'tcsh', 'fish', 'busybox',
  'python', 'python2', 'python3', 'node', 'nodejs', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua',
  'pwsh', 'osascript', 'tclsh', 'expect',
  'env', 'sudo', 'su', 'doas', 'timeout', 'nice', 'nohup', 'xargs', 'find', 'awk', 'gawk',
  'tar', 'cpio', 'zip', 'unzip', 'gzip', 'bzip2', 'xz', 'rsync', 'scp', 'sftp', 'ssh',
  'dd', 'cp', 'mv', 'rm', 'chmod', 'chown', 'tee', 'cat', 'head', 'tail', 'sed',
  'git', 'make', 'docker', 'podman',
])

const VERSIONED_FORBIDDEN_BINARY_RE = /^(?:python|perl|ruby|php|lua|node|bash|zsh|ksh)-?\d+(?:\.\d+)*$/
const UNESCAPED_GLOB_RE = /[*?[\]]/

export function resolveEffectiveRemoteProfile(policy: SudoPolicy): SudoRemoteProfile {
  return policy.remoteProfile ?? 'none'
}

export function hasEffectiveRemotePolicy(policy: SudoPolicy): boolean {
  const profile = resolveEffectiveRemoteProfile(policy)
  if (profile === 'readonly-diag' || profile === 'service-ops') return true
  return (policy.remoteRules?.length ?? 0) > 0
}

export function isLegacyUnrestrictedRemoteBlocked(policy: SudoPolicy): boolean {
  return policy.allowRemote && !hasEffectiveRemotePolicy(policy)
}

function normalizeBinaryBaseName(bin: string): string {
  const parts = bin.trim().split(/[\\/]+/).filter(Boolean)
  const last = (parts[parts.length - 1] ?? '').toLowerCase()
  return last.endsWith('.exe') ? last.slice(0, -4) : last
}

function isDarwinForbiddenRemoteBinary(bin: string): boolean {
  const base = normalizeBinaryBaseName(bin)
  if (base.length === 0) return true
  if (DARWIN_FORBIDDEN_REMOTE_BINARIES.has(base) || VERSIONED_FORBIDDEN_BINARY_RE.test(base)) {
    return true
  }
  if (hasPathSeparator(bin)) {
    try {
      const realBase = normalizeBinaryBaseName(realpathSync(bin))
      if (DARWIN_FORBIDDEN_REMOTE_BINARIES.has(realBase) || VERSIONED_FORBIDDEN_BINARY_RE.test(realBase)) {
        return true
      }
    } catch {
      // ignore missing path
    }
  }
  return false
}

function looksLikePathToken(token: string): boolean {
  if (token === '~' || token.startsWith('~/') || token.startsWith('$HOME')) return true
  if (token.startsWith('/') || token.startsWith('./') || token.startsWith('../')) return true
  return token.includes('/') || token.includes('\\') || token.includes('..')
}

function validateCustomValueToken(
  token: string,
  rule: SudoRemoteRule,
  argRegexes: Array<RegExp | null> | null,
): boolean {
  if (looksLikePathToken(token)) {
    if (rule.allowPaths !== true) return false
    if (rule.allowedPathPrefixes !== undefined && rule.allowedPathPrefixes.length > 0) {
      const norm = resolve(token)
      const matchedPrefix = rule.allowedPathPrefixes.some(prefix => {
        const normPrefix = resolve(prefix)
        return norm === normPrefix || norm.startsWith(`${normPrefix}/`)
      })
      if (!matchedPrefix) return false
    }
  }
  if (argRegexes !== null && argRegexes.length > 0) {
    if (!argRegexes.some(re => re !== null && re.test(token))) return false
  }
  return true
}

function matchCustomRemoteRule(
  rule: SudoRemoteRule,
  index: number,
  req: SudoExecRequest,
  bin: string,
  args: readonly string[],
): BuiltinRemoteMatch {
  if (!matchesAllowedCommand(bin, [rule.command])) return { matched: false }
  if (req.cwd !== undefined && rule.allowCustomCwd !== true) {
    return {
      matched: false,
      denialCode: 'REMOTE_CUSTOM_CWD_FORBIDDEN',
      denialReason: `远程规则 "${rule.id ?? rule.command}" 禁止自定义 cwd`,
    }
  }

  const allowedFlags = rule.allowedFlags !== undefined ? new Set(rule.allowedFlags) : null
  const deniedFlags = new Set(rule.deniedFlags ?? [])
  const argRegexes =
    rule.allowedArgPatterns?.map(pat => {
      try {
        return new RegExp(pat)
      } catch {
        return null
      }
    }) ?? null
  if (argRegexes !== null && argRegexes.some(r => r === null)) return { matched: false }

  let subcommandMatched = rule.subcommands === undefined || rule.subcommands.length === 0
  const allowedSubcommands = new Set(rule.subcommands ?? [])

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!
    if (tok === '--') return { matched: false }
    if (tok.startsWith('-')) {
      const { flag, inlineValue } = splitFlagToken(tok)
      if (GLOBAL_DENIED_REMOTE_FLAGS.has(flag) || deniedFlags.has(flag)) return { matched: false }
      if (allowedFlags !== null) {
        const directOk = allowedFlags.has(flag)
        const bundleOk = inlineValue === undefined && isShortFlagBundleAllowed(tok, allowedFlags)
        if (!directOk && !bundleOk) return { matched: false }
      }
      if (inlineValue !== undefined && !validateCustomValueToken(inlineValue, rule, argRegexes)) {
        return { matched: false }
      }
      continue
    }

    if (!subcommandMatched) {
      if (!allowedSubcommands.has(tok)) return { matched: false }
      subcommandMatched = true
      continue
    }

    if (!validateCustomValueToken(tok, rule, argRegexes)) return { matched: false }
  }

  if (!subcommandMatched) return { matched: false }
  return {
    matched: true,
    ruleId: rule.id ?? `custom:${index}:${rule.command}`,
    ...(rule.allowRootMountArg === true ? { allowRootMountArg: true } : {}),
  }
}

export interface RemotePolicyDecision {
  allowed: boolean
  matchedRule?: string
  allowRootMountArg?: boolean
  denialCode?: string
  reason?: string
}

/**
 * 评估远程 `sudo.exec` 结构化白名单策略（严格 Default Deny）：
 * 1. 无有效 `remoteProfile` / `remoteRules` 时一律 Fail-Closed 并返回精确配置命令；
 * 2. 禁止未转义通配符 glob；
 * 3. macOS（无内核挂载隔离）禁止在远程规则中放行通用 Shell/解释器/归档/文件工具；
 * 4. 依次匹配内置预设（`readonly-diag` / `service-ops`）与 `remoteRules`。
 */
export function evaluateRemoteStructuredPolicy(
  policy: SudoPolicy,
  req: SudoExecRequest,
  platform: NodeJS.Platform = process.platform,
): RemotePolicyDecision {
  if (!hasEffectiveRemotePolicy(policy)) {
    return {
      allowed: false,
      denialCode: 'REMOTE_WHITELIST_REQUIRED',
      reason: `目标节点未配置结构化远程白名单（remoteProfile / remoteRules），默认拒绝远程 sudo.exec。请在目标节点终端运行：${REMOTE_SETUP_HINT_CMD}`,
    }
  }

  const argv = req.argv
  if (argv === undefined || argv.length === 0) {
    return {
      allowed: false,
      denialCode: 'REMOTE_SHELL_FORBIDDEN',
      reason: '安全护栏拒绝：远程 sudo 调用禁止使用 --shell 脚本模式（请使用 -- <cmd> [args...]）',
    }
  }

  const bin = argv[0]!
  const args = argv.slice(1)

  if (args.some(arg => UNESCAPED_GLOB_RE.test(arg))) {
    return {
      allowed: false,
      denialCode: 'REMOTE_GLOB_FORBIDDEN',
      reason: '安全护栏拒绝：远程 sudo 调用禁止在参数中使用通配符（* / ? / [ ]）',
    }
  }

  if (platform === 'darwin' && isDarwinForbiddenRemoteBinary(bin)) {
    return {
      allowed: false,
      denialCode: 'REMOTE_PLATFORM_TOOL_FORBIDDEN',
      reason: `安全护栏拒绝：macOS 节点无内核挂载隔离，禁止远程白名单放行通用 Shell/解释器/归档或文件工具 "${bin}"`,
    }
  }

  const profile = resolveEffectiveRemoteProfile(policy)
  let firstSpecificDenial: { code: string; reason: string } | null = null

  const checkBuiltin = (res: BuiltinRemoteMatch): RemotePolicyDecision | null => {
    if (res.matched) {
      if (req.cwd !== undefined) {
        return {
          allowed: false,
          denialCode: 'REMOTE_CUSTOM_CWD_FORBIDDEN',
          reason: `远程预设规则 "${res.ruleId ?? bin}" 禁止自定义 cwd`,
        }
      }
      return {
        allowed: true,
        ...(res.ruleId !== undefined ? { matchedRule: res.ruleId } : {}),
        ...(res.allowRootMountArg === true ? { allowRootMountArg: true } : {}),
      }
    }
    if (res.denialCode !== undefined && res.denialReason !== undefined && firstSpecificDenial === null) {
      firstSpecificDenial = { code: res.denialCode, reason: res.denialReason }
    }
    return null
  }

  if (profile === 'readonly-diag' || profile === 'service-ops') {
    const diagDecision = checkBuiltin(matchReadonlyDiagPreset(bin, args))
    if (diagDecision !== null) return diagDecision
  }

  if (profile === 'service-ops') {
    const svcDecision = checkBuiltin(matchServiceOpsPreset(bin, args, policy.remoteAllowedServices))
    if (svcDecision !== null) return svcDecision
  }

  const customRules = policy.remoteRules ?? []
  for (let i = 0; i < customRules.length; i += 1) {
    const res = matchCustomRemoteRule(customRules[i]!, i, req, bin, args)
    if (res.matched) {
      return {
        allowed: true,
        ...(res.ruleId !== undefined ? { matchedRule: res.ruleId } : {}),
        ...(res.allowRootMountArg === true ? { allowRootMountArg: true } : {}),
      }
    }
    if (res.denialCode !== undefined && res.denialReason !== undefined && firstSpecificDenial === null) {
      firstSpecificDenial = { code: res.denialCode, reason: res.denialReason }
    }
  }

  if (firstSpecificDenial !== null) {
    return {
      allowed: false,
      denialCode: firstSpecificDenial.code,
      reason: firstSpecificDenial.reason,
    }
  }

  // 防 lint 提示：确保 validateRemoteAllowedServiceName 通过 re-export 保持引用
  void validateRemoteAllowedServiceName
  return {
    allowed: false,
    denialCode: 'REMOTE_RULE_NO_MATCH',
    reason: `命令 "${bin}" 及其参数未命中目标节点远程白名单（remoteProfile=${profile}）`,
  }
}
