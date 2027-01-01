import {
  GLOBAL_DENIED_REMOTE_FLAGS,
  isShortFlagBundleAllowed,
  matchesAllowedCommand,
  SAFE_SERVICE_NAME_RE,
  splitFlagToken,
  validateRemoteAllowedServiceName,
} from './remoteRuleHelpers.js'

const SAFE_UNIT_ARG_RE = /^[A-Za-z0-9@._:-]{1,128}$/
const SAFE_SIMPLE_ARG_RE = /^[A-Za-z0-9._:-]{1,128}$/
const SAFE_PS_VALUE_RE = /^[A-Za-z0-9_,%:+=-]{1,128}$/
const SAFE_JOURNAL_TIME_RE = /^[A-Za-z0-9:._+\-\s]{1,64}$/
const SAFE_MOUNT_PATH_RE = /^\/(?:[A-Za-z0-9._/-]{0,128})?$/
const SAFE_LAUNCHD_TARGET_RE = /^(?:(?:system|gui\/\d+)\/)?[A-Za-z0-9._-]{1,128}$/
const SAFE_IP_IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$/
const SAFE_IP_PREFIX_RE =
  /^(?:default|(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9A-Fa-f:]{2,39})(?:\/(?:\d{1,2}|1[01]\d|12[0-8]))?)$/

type IpObjectKind = 'addr' | 'link' | 'route'

interface IpReadonlyFilterSpec {
  readonly boolFilters: ReadonlySet<string>
  readonly identValueFilters: ReadonlySet<string>
  readonly prefixValueFilters: ReadonlySet<string>
  readonly allowBareDev: boolean
}

const IP_LEADING_BOOL_FLAGS = new Set([
  '-4', '-6', '-br', '-brief', '-j', '-json', '-o', '-oneline', '-s', '-stats', '-d', '-details',
])
const IP_OBJECT_KINDS = new Map<string, IpObjectKind>([
  ['addr', 'addr'],
  ['address', 'addr'],
  ['a', 'addr'],
  ['link', 'link'],
  ['l', 'link'],
  ['route', 'route'],
  ['r', 'route'],
])
const IP_READ_ACTIONS = new Set(['show', 'list', 'ls'])
const IP_RESERVED_ACTIONS = new Set([
  'set', 'add', 'del', 'delete', 'flush', 'replace', 'change', 'append', 'restore', 'save',
  'property', 'show', 'list', 'ls',
])
const IP_READONLY_FILTERS: Readonly<Record<IpObjectKind, IpReadonlyFilterSpec>> = {
  addr: {
    boolFilters: new Set([
      'up', 'nomaster', 'permanent', 'dynamic', 'primary', 'secondary', 'tentative', 'deprecated',
      'dadfailed', 'temporary', 'home', 'nodad', 'mngtmpaddr', 'noprefixroute', 'autojoin',
    ]),
    identValueFilters: new Set(['dev', 'scope', 'master', 'type', 'label', 'vrf']),
    prefixValueFilters: new Set(['to']),
    allowBareDev: true,
  },
  link: {
    boolFilters: new Set(['up', 'nomaster']),
    identValueFilters: new Set(['dev', 'group', 'master', 'vrf', 'type']),
    prefixValueFilters: new Set(),
    allowBareDev: true,
  },
  route: {
    boolFilters: new Set(['default']),
    identValueFilters: new Set(['dev', 'oif', 'table', 'vrf', 'proto', 'type', 'scope']),
    prefixValueFilters: new Set(['to', 'root', 'match', 'exact', 'via', 'src']),
    allowBareDev: false,
  },
}

function isSafeIpIdent(val: string): boolean {
  return SAFE_IP_IDENT_RE.test(val) && !val.includes('..')
}

export interface BuiltinRemoteMatch {
  matched: boolean
  ruleId?: string
  allowRootMountArg?: boolean
  denialCode?: string
  denialReason?: string
}

function matchSystemctlReadonly(args: readonly string[]): BuiltinRemoteMatch {
  const subcommands = new Set(['status', 'is-active', 'is-enabled', 'list-units', 'show'])
  const boolFlags = new Set([
    '--no-pager', '--full', '--plain', '--no-legend', '--all', '-a', '-l', '--value',
  ])
  const valueFlags = new Set(['--type', '-t', '--state', '--lines', '-n', '--property', '-p'])

  let subcommand: string | null = null
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!
    if (tok === '--') return { matched: false }
    if (tok.startsWith('-')) {
      const { flag, inlineValue } = splitFlagToken(tok)
      if (GLOBAL_DENIED_REMOTE_FLAGS.has(flag)) return { matched: false }
      if (boolFlags.has(flag) && inlineValue === undefined) continue
      if (valueFlags.has(flag)) {
        const val = inlineValue ?? args[++i]
        if (val === undefined || !/^[A-Za-z0-9@._,:+-]{1,128}$/.test(val) || val.includes('..')) {
          return { matched: false }
        }
        continue
      }
      if (inlineValue === undefined && isShortFlagBundleAllowed(tok, boolFlags)) continue
      return { matched: false }
    }
    if (subcommand === null) {
      if (!subcommands.has(tok)) return { matched: false }
      subcommand = tok
    } else if (!SAFE_UNIT_ARG_RE.test(tok) || tok.includes('..')) {
      return { matched: false }
    }
  }
  return subcommand !== null
    ? { matched: true, ruleId: `readonly-diag:systemctl:${subcommand}` }
    : { matched: false }
}

function matchJournalctlReadonly(args: readonly string[]): BuiltinRemoteMatch {
  const boolFlags = new Set(['--no-pager', '--no-hostname', '-r', '--reverse', '-q', '--quiet', '--utc', '-k', '--dmesg'])
  const allowedOutputs = new Set(['short', 'short-iso', 'short-precise', 'cat', 'json', 'json-pretty'])

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!
    if (!tok.startsWith('-') || tok === '--') return { matched: false }
    const { flag, inlineValue } = splitFlagToken(tok)
    if (GLOBAL_DENIED_REMOTE_FLAGS.has(flag)) return { matched: false }
    if (boolFlags.has(flag) && inlineValue === undefined) continue
    if (inlineValue === undefined && isShortFlagBundleAllowed(tok, boolFlags)) continue

    if (flag === '-u' || flag === '--unit') {
      const val = inlineValue ?? args[++i]
      if (val === undefined || !SAFE_SERVICE_NAME_RE.test(val) || val.includes('..')) return { matched: false }
      continue
    }
    if (flag === '-n' || flag === '--lines') {
      const val = inlineValue ?? args[++i]
      if (val === undefined || !/^\d{1,3}$/.test(val)) return { matched: false }
      const n = Number.parseInt(val, 10)
      if (n < 1 || n > 500) return { matched: false }
      continue
    }
    if (flag === '-o' || flag === '--output') {
      const val = inlineValue ?? args[++i]
      if (val === undefined || !allowedOutputs.has(val)) return { matched: false }
      continue
    }
    if (flag === '--since' || flag === '--until') {
      const val = inlineValue ?? args[++i]
      if (val === undefined || !SAFE_JOURNAL_TIME_RE.test(val) || val.includes('..')) return { matched: false }
      continue
    }
    if (flag === '-p' || flag === '--priority') {
      const val = inlineValue ?? args[++i]
      if (val === undefined || !/^[A-Za-z0-9.]{1,32}$/.test(val)) return { matched: false }
      continue
    }
    return { matched: false }
  }
  return { matched: true, ruleId: 'readonly-diag:journalctl' }
}

function matchTailscaleReadonly(args: readonly string[]): BuiltinRemoteMatch {
  const subcommands = new Set(['status', 'version', 'netcheck', 'ip', 'ping'])
  const boolFlags = new Set(['--json', '--peers', '--self', '--active', '-4', '-6', '--until-direct', '--verbose'])
  const valueFlags = new Set(['-c', '--c', '--timeout'])
  if (args.length === 0 || !subcommands.has(args[0]!)) return { matched: false }
  const sub = args[0]!
  for (let i = 1; i < args.length; i += 1) {
    const tok = args[i]!
    if (tok.startsWith('-')) {
      const { flag, inlineValue } = splitFlagToken(tok)
      if (GLOBAL_DENIED_REMOTE_FLAGS.has(flag)) return { matched: false }
      if (boolFlags.has(flag) && inlineValue === undefined) continue
      if (valueFlags.has(flag)) {
        const val = inlineValue ?? args[++i]
        if (val === undefined || !/^[A-Za-z0-9._-]{1,32}$/.test(val)) return { matched: false }
        continue
      }
      return { matched: false }
    }
    if (!SAFE_SIMPLE_ARG_RE.test(tok) || tok.includes('..')) return { matched: false }
  }
  return { matched: true, ruleId: `readonly-diag:tailscale:${sub}` }
}

function matchLaunchctlReadonly(args: readonly string[]): BuiltinRemoteMatch {
  if (args.length === 0) return { matched: false }
  const sub = args[0]!
  if (sub !== 'print' && sub !== 'list') return { matched: false }
  for (let i = 1; i < args.length; i += 1) {
    const tok = args[i]!
    if (tok.startsWith('-') || !SAFE_LAUNCHD_TARGET_RE.test(tok) || tok.includes('..')) {
      return { matched: false }
    }
  }
  return { matched: true, ruleId: `readonly-diag:launchctl:${sub}` }
}

function matchIpReadonly(args: readonly string[]): BuiltinRemoteMatch {
  let idx = 0
  while (idx < args.length && args[idx]!.startsWith('-')) {
    if (!IP_LEADING_BOOL_FLAGS.has(args[idx]!)) return { matched: false }
    idx += 1
  }
  const obj = args[idx]
  const objKind = obj !== undefined ? IP_OBJECT_KINDS.get(obj) : undefined
  if (obj === undefined || objKind === undefined) return { matched: false }
  idx += 1

  if (idx === args.length) {
    return { matched: true, ruleId: `readonly-diag:ip:${obj}` }
  }
  if (!IP_READ_ACTIONS.has(args[idx]!)) return { matched: false }
  idx += 1

  const spec = IP_READONLY_FILTERS[objKind]
  let hasDev = false
  while (idx < args.length) {
    const tok = args[idx]!
    if (tok.startsWith('-')) return { matched: false }
    if (spec.boolFilters.has(tok)) {
      idx += 1
      continue
    }
    if (spec.identValueFilters.has(tok)) {
      if (tok === 'dev') {
        if (hasDev) return { matched: false }
        hasDev = true
      }
      const val = args[idx + 1]
      if (val === undefined || !isSafeIpIdent(val)) return { matched: false }
      idx += 2
      continue
    }
    if (spec.prefixValueFilters.has(tok)) {
      const val = args[idx + 1]
      if (val === undefined || !SAFE_IP_PREFIX_RE.test(val)) return { matched: false }
      idx += 2
      continue
    }
    if (spec.allowBareDev && !hasDev && !IP_RESERVED_ACTIONS.has(tok) && isSafeIpIdent(tok)) {
      hasDev = true
      idx += 1
      continue
    }
    return { matched: false }
  }
  return { matched: true, ruleId: `readonly-diag:ip:${obj}` }
}

function matchPsReadonly(args: readonly string[]): BuiltinRemoteMatch {
  const boolFlags = new Set(['-e', '-f', '-a', '-u', '-x', '--no-headers'])
  const valueFlags = new Set(['-o', '-p', '--pid', '--sort'])
  const bsdPresets = new Set(['aux', 'ef', 'ax'])
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!
    if (bsdPresets.has(tok)) continue
    if (!tok.startsWith('-')) return { matched: false }
    const { flag, inlineValue } = splitFlagToken(tok)
    if (GLOBAL_DENIED_REMOTE_FLAGS.has(flag)) return { matched: false }
    if (boolFlags.has(flag) && inlineValue === undefined) continue
    if (valueFlags.has(flag)) {
      const val = inlineValue ?? args[++i]
      if (val === undefined || !SAFE_PS_VALUE_RE.test(val)) return { matched: false }
      continue
    }
    if (inlineValue === undefined && isShortFlagBundleAllowed(tok, boolFlags)) continue
    if (tok === '-eo') {
      const val = args[++i]
      if (val === undefined || !SAFE_PS_VALUE_RE.test(val)) return { matched: false }
      continue
    }
    return { matched: false }
  }
  return { matched: true, ruleId: 'readonly-diag:ps' }
}

function matchSimpleFlagProbe(
  cmd: string,
  args: readonly string[],
  allowedFlags: ReadonlySet<string>,
  opts?: { allowArgRe?: RegExp; allowRootMountArg?: boolean },
): BuiltinRemoteMatch {
  for (const tok of args) {
    if (tok.startsWith('-')) {
      if (GLOBAL_DENIED_REMOTE_FLAGS.has(tok)) return { matched: false }
      if (allowedFlags.has(tok) || isShortFlagBundleAllowed(tok, allowedFlags)) continue
      return { matched: false }
    }
    if (opts?.allowArgRe === undefined || !opts.allowArgRe.test(tok) || tok.includes('..')) {
      return { matched: false }
    }
  }
  return {
    matched: true,
    ruleId: `readonly-diag:${cmd}`,
    ...(opts?.allowRootMountArg === true ? { allowRootMountArg: true } : {}),
  }
}

export function matchReadonlyDiagPreset(bin: string, args: readonly string[]): BuiltinRemoteMatch {
  const allowedBin = (cmd: string): boolean =>
    matchesAllowedCommand(bin, [cmd, `/usr/bin/${cmd}`, `/bin/${cmd}`, `/usr/sbin/${cmd}`, `/sbin/${cmd}`, `/usr/local/bin/${cmd}`])

  if (allowedBin('systemctl')) return matchSystemctlReadonly(args)
  if (allowedBin('journalctl')) return matchJournalctlReadonly(args)
  if (allowedBin('tailscale')) return matchTailscaleReadonly(args)
  if (allowedBin('launchctl')) return matchLaunchctlReadonly(args)
  if (allowedBin('ip')) return matchIpReadonly(args)
  if (allowedBin('ps')) return matchPsReadonly(args)
  if (allowedBin('id')) {
    return matchSimpleFlagProbe('id', args, new Set(['-u', '-g', '-G', '-n', '-r', '-a']), {
      allowArgRe: /^[A-Za-z0-9._-]{1,64}$/,
    })
  }
  if (allowedBin('uname')) {
    return matchSimpleFlagProbe('uname', args, new Set(['-a', '-s', '-n', '-r', '-v', '-m', '-p', '-i', '-o']))
  }
  if (allowedBin('uptime')) {
    return matchSimpleFlagProbe('uptime', args, new Set(['-p', '-s', '--pretty', '--since']))
  }
  if (allowedBin('free')) {
    return matchSimpleFlagProbe('free', args, new Set(['-b', '-k', '-m', '-g', '-h', '--human', '-t', '--total', '-w', '--wide']))
  }
  if (allowedBin('df')) {
    return matchSimpleFlagProbe(
      'df',
      args,
      new Set(['-h', '-H', '-k', '-m', '-T', '-P', '-i', '-l', '--local', '--human-readable', '--print-type', '--inodes']),
      { allowArgRe: SAFE_MOUNT_PATH_RE, allowRootMountArg: true },
    )
  }
  if (allowedBin('ss')) {
    return matchSimpleFlagProbe(
      'ss',
      args,
      new Set(['-t', '-u', '-l', '-n', '-p', '-a', '-4', '-6', '-H', '-s', '--tcp', '--udp', '--listening', '--numeric', '--processes', '--all', '--summary', '--no-header']),
    )
  }
  return { matched: false }
}

export function matchServiceOpsPreset(
  bin: string,
  args: readonly string[],
  allowedServices: readonly string[] | undefined,
): BuiltinRemoteMatch {
  const validServices = new Set<string>()
  for (const svc of allowedServices ?? []) {
    const check = validateRemoteAllowedServiceName(svc)
    if (check.ok) validServices.add(check.normalized)
  }
  if (validServices.size === 0) return { matched: false }

  const isSystemctl = matchesAllowedCommand(bin, ['systemctl', '/usr/bin/systemctl', '/bin/systemctl'])
  if (isSystemctl) {
    const allowedActions = new Set(['restart', 'reload', 'start', 'stop', 'try-restart', 'reload-or-restart'])
    const allowedFlags = new Set(['--no-pager', '--no-block'])
    let action: string | null = null
    const targets: string[] = []
    for (const tok of args) {
      if (tok.startsWith('-')) {
        if (!allowedFlags.has(tok)) return { matched: false }
        continue
      }
      if (action === null) {
        if (!allowedActions.has(tok)) return { matched: false }
        action = tok
      } else {
        targets.push(tok)
      }
    }
    if (action === null || targets.length === 0) return { matched: false }
    for (const target of targets) {
      const check = validateRemoteAllowedServiceName(target)
      if (!check.ok) {
        return { matched: false, denialCode: 'REMOTE_SERVICE_FORBIDDEN', denialReason: check.error }
      }
      if (!validServices.has(check.normalized)) {
        return {
          matched: false,
          denialCode: 'REMOTE_SERVICE_FORBIDDEN',
          denialReason: `服务 "${target}" 不在目标节点 remoteAllowedServices 白名单内`,
        }
      }
    }
    return { matched: true, ruleId: `service-ops:systemctl:${action}` }
  }

  const isLaunchctl = matchesAllowedCommand(bin, ['launchctl', '/bin/launchctl'])
  if (isLaunchctl && args[0] === 'kickstart') {
    let idx = 1
    if (args[idx] === '-k') idx += 1
    const target = args[idx]
    if (target === undefined || idx !== args.length - 1 || !target.startsWith('system/')) {
      return { matched: false }
    }
    const label = target.slice('system/'.length)
    const check = validateRemoteAllowedServiceName(label)
    if (!check.ok || !validServices.has(check.normalized)) {
      return {
        matched: false,
        denialCode: 'REMOTE_SERVICE_FORBIDDEN',
        denialReason: check.ok ? `服务 "${label}" 不在目标节点 remoteAllowedServices 白名单内` : check.error,
      }
    }
    return { matched: true, ruleId: 'service-ops:launchctl:kickstart' }
  }

  return { matched: false }
}
