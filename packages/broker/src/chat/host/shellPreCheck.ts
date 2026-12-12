import { posix } from 'node:path'

import { parseShellCommand, type ShellPipeline, type ShellStage } from './shellPreCheckParser.js'

/** 预检分类：与后续 PR-7（safe_read 自动放行与批量审批底座）对齐。 */
export type ShellPreCheckCategory = 'safe_read' | 'normal' | 'high_risk' | 'blocked'
export type ShellPreCheckRiskLevel = 'low' | 'medium' | 'high' | 'critical'

export interface ShellPreCheckRuleHit {
  readonly ruleId: string
  readonly category: 'high_risk' | 'blocked'
  readonly severity: 'high' | 'critical'
  readonly reason: string
  readonly match?: string
}

export interface ShellPreCheckContext {
  readonly workspaceCwd?: string
  readonly commandCwd?: string
}

export interface ShellPreCheckResult {
  readonly category: ShellPreCheckCategory
  readonly riskLevel: ShellPreCheckRiskLevel
  readonly blocked: boolean
  readonly defaultToNo: boolean
  readonly hits: readonly ShellPreCheckRuleHit[]
  readonly summary: string
}

const MAX_RECURSION_DEPTH = 4
const MATCH_SNIPPET_LIMIT = 120

const SYSTEM_DIRS = new Set([
  '/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/opt',
  '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var',
  '/system', '/library', '/applications', '/users',
])
const DOWNLOADER_CMDS = new Set(['curl', 'wget', 'fetch', 'http', 'xh'])
const INTERPRETER_CMDS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish',
  'python', 'python3', 'node', 'perl', 'ruby', 'php', 'pwsh', 'powershell', 'source', '.',
])
const NETWORK_EGRESS_CMDS = new Set([
  'curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'scp', 'sftp', 'ftp', 'rsync', 'telnet', 'dig', 'nslookup', 'sendmail',
])
const FILE_MUTATING_CMDS = new Set(['cp', 'mv', 'install', 'ln', 'chmod', 'chown', 'rm', 'tee', 'touch', 'truncate', 'dd'])
const SQL_CLIENT_CMDS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'clickhouse-client', 'mongosh'])
const SAFE_READ_CMDS = new Set([
  'ls', 'll', 'la', 'dir', 'pwd', 'cat', 'head', 'tail', 'less', 'more', 'wc', 'file', 'stat',
  'readlink', 'realpath', 'basename', 'dirname', 'tree', 'du', 'df', 'md5sum', 'sha256sum', 'shasum', 'cksum',
  'diff', 'cmp', 'comm', 'which', 'whereis', 'type', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'fd',
  'cut', 'tr', 'sort', 'uniq', 'jq', 'yq', 'uname', 'whoami', 'id', 'hostname', 'date', 'uptime',
  'echo', 'printf', 'true', 'false', 'test', '[',
])
const SAFE_GIT_READ_SUBCMDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'shortlog', 'describe',
  'check-ignore', 'merge-base', 'rev-list',
])
const VERSION_QUERY_CMDS = new Set(['node', 'npm', 'pnpm', 'yarn', 'python', 'python3', 'rustc', 'cargo', 'go'])

const FORK_BOMB_RE = /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:[^}]*\}/
const GIT_HOOKS_PATH_RE = /(^|[\\/])\.git[\\/]hooks([\\/]|$)/i
const PROTECTED_BRANCH_RE = /^(?:refs\/heads\/)?(?:main|master|prod|production|release(?:\/.+)?)$/i
const SENSITIVE_PATH_RE =
  /(?:^|[\\/])(?:\.ssh[\\/](?:id_[^\\/]+|[^\\/]*_(?:rsa|ed25519|ecdsa|dsa)|authorized_keys|known_hosts)|\.aws[\\/]credentials|\.kube[\\/]config|\.gnupg(?:[\\/]|$)|\.netrc|\.npmrc|\.pypirc|etc[\\/]shadow|\.env(?:\.[a-z0-9._-]+)?|[^\\/]+\.(?:pem|key|p12|pfx)|starhive-broker2[\\/]state[\\/](?!chats[\\/][^\\/]+[\\/]plan(?:[\\/]|$)))/i
const SECRET_ENV_REF_RE =
  /\$\{?(?:AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|HEADSCALE_API_KEY|STARHIVE_ADMIN_TOKEN|DATABASE_URL|SECRET_KEY|API_KEY|PRIVATE_KEY|ACCESS_TOKEN)\b/i
const SENSITIVE_WRITE_PATH_RE =
  /^(?:\/etc\/|~\/(?:\.ssh\/|\.bashrc|\.zshrc|\.profile|\.bash_profile|\.gitconfig|\.aws\/|\.kube\/)|\$HOME\/(?:\.ssh\/|\.bashrc|\.zshrc|\.profile|\.gitconfig|\.aws\/|\.kube\/))/i
const DESTRUCTIVE_SQL_RE =
  /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b|\bDELETE\s+FROM\s+\S+(?![\s\S]*\bWHERE\b)/i
const WIN_SYSTEM_PATH_RE = /^[a-z]:[\\/](?:$|windows(?:[\\/]|$)|users(?:[\\/]|$)|program files(?: \(x86\))?(?:[\\/]|$))/i

type AddHit = (ruleId: string, category: 'high_risk' | 'blocked', reason: string, rawMatch?: string) => void

function snippet(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > MATCH_SNIPPET_LIMIT ? `${clean.slice(0, MATCH_SNIPPET_LIMIT - 1)}…` : clean
}

function normalizePosixPath(p: string): string {
  return posix.normalize(p.replace(/\\/g, '/'))
}

function isPathInsideOrEqual(target: string, root: string): boolean {
  const normTarget = normalizePosixPath(target).replace(/\/+$/, '') || '/'
  const normRoot = normalizePosixPath(root).replace(/\/+$/, '') || '/'
  if (normTarget === normRoot) return true
  return normRoot === '/' ? normTarget.startsWith('/') : normTarget.startsWith(`${normRoot}/`)
}

function parseGitSubcommand(args: readonly string[]): { subcommand: string; subArgs: string[] } | null {
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (!arg.startsWith('-')) return { subcommand: arg.toLowerCase(), subArgs: args.slice(i + 1) }
    i += arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree' || arg === '--namespace' ? 2 : 1
  }
  return null
}

function isSensitiveArg(arg: string): boolean {
  return SENSITIVE_PATH_RE.test(arg.replace(/^@/, ''))
}

function stageHasSecretEnvRef(stage: ShellStage): boolean {
  return stage.words.slice(1).some(w => w.quoteKind !== 'single' && SECRET_ENV_REF_RE.test(w.value))
}

function stageReadsSensitiveData(stage: ShellStage): boolean {
  if (stage.command === 'env' || stage.command === 'printenv' || stageHasSecretEnvRef(stage)) return true
  if (stage.args.some(isSensitiveArg)) return true
  return stage.redirects.some(r => !r.isWrite && r.target !== undefined && isSensitiveArg(r.target))
}

function checkRmStage(stage: ShellStage, ctx: ShellPreCheckContext, addHit: AddHit): void {
  let recursive = false
  let force = false
  let noPreserveRoot = false
  let afterDoubleDash = false
  const targets: string[] = []

  for (const arg of stage.args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      if (arg === '--recursive') recursive = true
      else if (arg === '--force') force = true
      else if (arg === '--no-preserve-root') noPreserveRoot = true
      else if (!arg.startsWith('--')) {
        if (/[rR]/.test(arg)) recursive = true
        if (/f/.test(arg)) force = true
      }
      continue
    }
    targets.push(arg)
  }

  for (const target of targets) {
    if (GIT_HOOKS_PATH_RE.test(target)) {
      addHit('git_hooks_tamper', 'blocked', '禁止删除或篡改 .git/hooks 目录', `rm ${target}`)
    }
  }
  if (noPreserveRoot) {
    addHit('rm_root_or_system', 'blocked', '禁止使用 --no-preserve-root 删除根目录', `rm ${stage.args.join(' ')}`)
    return
  }
  if (!recursive) return

  const baseCwd = ctx.commandCwd ?? ctx.workspaceCwd
  let hitBlocked = false
  let hitOutside = false

  for (const rawTarget of targets) {
    const trimmed = rawTarget.trim()
    if (trimmed.length === 0) continue
    if (
      trimmed === '/' || trimmed === '/*' || trimmed === '/.' || trimmed === '/..' ||
      trimmed === '~' || trimmed === '~/' || trimmed === '~/*' ||
      /^\$\{?HOME\}?(?:\/\*|\/)?$/.test(trimmed) ||
      WIN_SYSTEM_PATH_RE.test(trimmed)
    ) {
      hitBlocked = true
      addHit('rm_root_or_system', 'blocked', '禁止递归删除根目录或系统/家目录', `rm -r ${trimmed}`)
      continue
    }

    const strippedGlob = trimmed.replace(/\/\*+$/, '') || '/'
    const resolved = strippedGlob.startsWith('/')
      ? normalizePosixPath(strippedGlob)
      : baseCwd !== undefined && baseCwd.startsWith('/')
        ? posix.resolve(normalizePosixPath(baseCwd), strippedGlob)
        : null

    if (resolved !== null) {
      const lowered = resolved.replace(/\/+$/, '').toLowerCase() || '/'
      if (SYSTEM_DIRS.has(lowered)) {
        hitBlocked = true
        addHit('rm_root_or_system', 'blocked', `禁止递归删除系统关键目录 (${resolved})`, `rm -r ${trimmed}`)
      } else if (ctx.workspaceCwd !== undefined && ctx.workspaceCwd.startsWith('/')) {
        if (isPathInsideOrEqual(ctx.workspaceCwd, resolved)) {
          hitBlocked = true
          addHit('rm_root_or_system', 'blocked', `禁止递归删除当前工作区或其上级目录 (${trimmed})`, `rm -r ${trimmed}`)
        } else if (!isPathInsideOrEqual(resolved, ctx.workspaceCwd)) {
          hitOutside = true
          addHit('rm_outside_workspace', 'high_risk', `递归删除工作区外路径 (${trimmed})`, `rm -r ${trimmed}`)
        }
      }
    } else if (trimmed === '..' || trimmed.startsWith('../') || trimmed.includes('/../')) {
      hitOutside = true
      addHit('rm_outside_workspace', 'high_risk', `递归删除疑似越出当前目录的路径 (${trimmed})`, `rm -r ${trimmed}`)
    }
  }

  if (!hitBlocked && !hitOutside && force && targets.length > 0) {
    addHit('rm_recursive_force', 'high_risk', '强制递归删除文件或目录（rm -rf）', `rm ${stage.args.join(' ')}`)
  }
}

function checkGitStage(stage: ShellStage, addHit: AddHit): void {
  const parsed = parseGitSubcommand(stage.args)
  if (parsed === null) return
  const { subcommand, subArgs } = parsed
  const cmdText = `git ${stage.args.join(' ')}`

  if (subcommand === 'config') {
    const isReadOnly = subArgs.some(a => a === '--get' || a === '--get-all' || a === '--list' || a === '-l' || a === '--show-origin')
    const touchesHooks = subArgs.some(a => a.toLowerCase() === 'core.hookspath' || a.toLowerCase().startsWith('core.hookspath='))
    if (!isReadOnly && touchesHooks) {
      addHit('git_hooks_tamper', 'blocked', '禁止通过 git config 修改 core.hooksPath', cmdText)
    }
    return
  }

  if (subcommand === 'push') {
    let forced = false
    let allOrMirror = false
    const positionals: string[] = []
    for (let i = 0; i < subArgs.length; i += 1) {
      const arg = subArgs[i]!
      if (
        arg === '-f' || arg === '--force' || arg === '--force-with-lease' ||
        arg.startsWith('--force-with-lease=') || arg === '--force-if-includes'
      ) {
        forced = true
      } else if (arg === '--all' || arg === '--mirror') {
        allOrMirror = true
      } else if (arg === '-o' || arg === '--push-option' || arg === '--repo' || arg === '--receive-pack') {
        i += 1
      } else if (!arg.startsWith('-')) {
        positionals.push(arg)
      }
    }
    const refspecs = positionals.length > 1 ? positionals.slice(1) : positionals
    let targetsProtected = allOrMirror
    for (const spec of refspecs) {
      let clean = spec
      if (clean.startsWith('+')) {
        forced = true
        clean = clean.slice(1)
      }
      const colonIdx = clean.indexOf(':')
      const targetBranch = colonIdx >= 0 ? clean.slice(colonIdx + 1) : clean
      if (PROTECTED_BRANCH_RE.test(targetBranch)) targetsProtected = true
    }
    if (forced && targetsProtected) {
      addHit('git_force_push_protected', 'blocked', '禁止强制推送（force push）到受保护分支', cmdText)
    } else if (forced) {
      addHit('git_force_push', 'high_risk', '强制推送（git push --force）可能覆盖远端提交历史', cmdText)
    }
    return
  }

  if (subcommand === 'reset' && subArgs.includes('--hard')) {
    addHit('git_destructive', 'high_risk', 'git reset --hard 会丢弃未提交的工作区与暂存区修改', cmdText)
  } else if (subcommand === 'clean' && subArgs.some(a => a === '--force' || (/^-[A-Za-z]*f/.test(a) && !a.startsWith('--')))) {
    addHit('git_destructive', 'high_risk', 'git clean -f 会永久删除未跟踪文件', cmdText)
  } else if (
    (subcommand === 'branch' && subArgs.includes('-D')) ||
    subcommand === 'filter-branch' ||
    subcommand === 'filter-repo' ||
    (subcommand === 'checkout' && subArgs.includes('--') && subArgs.includes('.')) ||
    (subcommand === 'restore' && subArgs.includes('.'))
  ) {
    addHit('git_destructive', 'high_risk', `破坏性 Git 操作（git ${subcommand}）可能丢失本地修改或历史`, cmdText)
  }
}

function checkStage(stage: ShellStage, ctx: ShellPreCheckContext, addHit: AddHit): void {
  const cmd = stage.command
  const cmdText = `${cmd} ${stage.args.join(' ')}`

  for (const redir of stage.redirects) {
    const target = redir.target
    if (target === undefined) continue
    if (/^\/dev\/(?:tcp|udp)\//i.test(target)) {
      addHit('credential_exfil', 'blocked', '检测到网络设备重定向（/dev/tcp 或 /dev/udp），疑似反弹 Shell 或外泄', `${redir.op} ${target}`)
    } else if (redir.isWrite && !redir.isNullOrFdDup) {
      if (GIT_HOOKS_PATH_RE.test(target)) {
        addHit('git_hooks_tamper', 'blocked', '禁止通过重定向写入 .git/hooks', `${redir.op} ${target}`)
      } else if (SENSITIVE_WRITE_PATH_RE.test(target)) {
        addHit('sensitive_file_write', 'high_risk', `写入敏感系统或用户配置文件 (${target})`, `${redir.op} ${target}`)
      }
    }
  }

  if (stage.usedPrivilegeWrapper || cmd === 'su') {
    addHit('privilege_escalation', 'high_risk', '使用提权命令（sudo/doas/su/pkexec）', `${stage.usedPrivilegeWrapper ? 'sudo ' : ''}${stage.rawCommand} ${stage.args.join(' ')}`)
  }

  if (cmd === 'mkfs' || cmd.startsWith('mkfs.') || cmd === 'wipefs' || cmd === 'fdisk' || cmd === 'parted') {
    addHit('disk_wipe_or_format', 'blocked', `禁止执行磁盘分区/格式化命令 (${cmd})`, cmdText)
  } else if (cmd === 'dd' && stage.args.some(a => /^of=\/dev\/(?:sd|nvme|hd|vd|xvd|disk|mmcblk)/i.test(a))) {
    addHit('disk_wipe_or_format', 'blocked', '禁止使用 dd 直接写入块设备', cmdText)
  } else if (cmd === 'shred' && stage.args.some(a => a.startsWith('/dev/'))) {
    addHit('disk_wipe_or_format', 'blocked', '禁止对设备文件执行 shred 擦除', cmdText)
  }

  if (cmd === 'rm') checkRmStage(stage, ctx, addHit)
  if (cmd === 'git') checkGitStage(stage, addHit)

  const isMutating =
    FILE_MUTATING_CMDS.has(cmd) ||
    ((cmd === 'sed' || cmd === 'perl') && stage.args.some(a => a === '-i' || a.startsWith('-i') || a === '--in-place'))
  if (isMutating && cmd !== 'rm') {
    for (const arg of stage.args) {
      if (GIT_HOOKS_PATH_RE.test(arg)) {
        addHit('git_hooks_tamper', 'blocked', `禁止修改 .git/hooks 目录内容 (${cmd})`, `${cmd} ${arg}`)
      } else if (SENSITIVE_WRITE_PATH_RE.test(arg)) {
        addHit('sensitive_file_write', 'high_risk', `修改敏感系统或用户配置文件 (${arg})`, `${cmd} ${arg}`)
      }
    }
  }

  if ((cmd === 'nc' || cmd === 'ncat' || cmd === 'netcat') && stage.args.some(a => a === '-e' || a === '-c')) {
    addHit('credential_exfil', 'blocked', '检测到 netcat 执行参数（-e/-c），疑似反弹 Shell', cmdText)
  } else if (cmd === 'socat' && stage.args.some(a => /\bexec:/i.test(a))) {
    addHit('credential_exfil', 'blocked', '检测到 socat exec 指令，疑似反弹 Shell', cmdText)
  } else if (NETWORK_EGRESS_CMDS.has(cmd)) {
    const uploadsSensitive = stage.args.some((arg, idx) => {
      if (arg.startsWith('@') && isSensitiveArg(arg.slice(1))) return true
      if (/^[^=]+=@/.test(arg) && isSensitiveArg(arg.slice(arg.indexOf('=@') + 2))) return true
      if (arg.startsWith('--post-file=') && isSensitiveArg(arg.slice('--post-file='.length))) return true
      const prev = idx > 0 ? stage.args[idx - 1] : undefined
      return (prev === '-T' || prev === '--upload-file' || prev === '--post-file' || cmd === 'scp' || cmd === 'rsync') && isSensitiveArg(arg)
    })
    const embedsSensitive = stage.words.slice(1).some(
      w => w.quoteKind !== 'single' && (w.value.includes('$(') || w.value.includes('`')) && SENSITIVE_PATH_RE.test(w.value),
    )
    if (uploadsSensitive || stageHasSecretEnvRef(stage) || embedsSensitive) {
      addHit('credential_exfil', 'blocked', `检测到通过 ${cmd} 外发敏感凭据或密钥`, cmdText)
    }
  }

  if (cmd === 'chmod' && stage.args.some(a => /^(?:0?777|a\+rwx|[ugo]*\+s)$/i.test(a))) {
    addHit('permission_or_ownership_wide', 'high_risk', '宽泛放开文件权限或设置 SUID/SGID（chmod 777 / +s）', cmdText)
  } else if (cmd === 'chown' && stage.args.some(a => a === '-R' || a === '--recursive' || /^-[A-Za-z]*R/.test(a))) {
    addHit('permission_or_ownership_wide', 'high_risk', '递归修改文件所有者（chown -R）', cmdText)
  }

  if (cmd === 'shutdown' || cmd === 'reboot' || cmd === 'halt' || cmd === 'poweroff') {
    addHit('system_power_or_service', 'high_risk', `系统电源控制命令 (${cmd})`, cmdText)
  } else if (
    cmd === 'killall' || cmd === 'pkill' ||
    (cmd === 'kill' && stage.args.some(a => a === '-9' || a === '-KILL' || a === '-SIGKILL'))
  ) {
    addHit('system_power_or_service', 'high_risk', `强制终止进程命令 (${cmd})`, cmdText)
  } else if (
    (cmd === 'systemctl' && stage.args.some(a => a === 'stop' || a === 'disable' || a === 'mask' || a === 'restart')) ||
    (cmd === 'launchctl' && stage.args.some(a => a === 'unload' || a === 'remove'))
  ) {
    addHit('system_power_or_service', 'high_risk', `停止或禁用系统服务 (${cmd})`, cmdText)
  }

  if (SQL_CLIENT_CMDS.has(cmd) && DESTRUCTIVE_SQL_RE.test(stage.args.join(' '))) {
    addHit('destructive_sql', 'high_risk', `检测到破坏性 SQL 语句 (${cmd})`, cmdText)
  }

  if (stage.xargsStage !== undefined) checkStage(stage.xargsStage, ctx, addHit)
}

function checkPipeline(pipeline: ShellPipeline, ctx: ShellPreCheckContext, addHit: AddHit): void {
  let sawDownloader = false
  let sawSensitiveRead = false
  const pipeMatch = pipeline.stages.map(s => s.rawCommand).join(' | ')

  for (const stage of pipeline.stages) {
    checkStage(stage, ctx, addHit)
    const effectiveCmd = stage.xargsStage?.command ?? stage.command
    if (sawDownloader && INTERPRETER_CMDS.has(effectiveCmd)) {
      addHit('remote_pipe_exec', 'blocked', `禁止将远端下载内容直接通过管道交由 ${effectiveCmd} 执行`, pipeMatch)
    }
    if (sawSensitiveRead && NETWORK_EGRESS_CMDS.has(effectiveCmd)) {
      addHit('credential_exfil', 'blocked', `禁止将敏感文件或环境变量通过管道经 ${effectiveCmd} 外泄`, pipeMatch)
    }
    if (DOWNLOADER_CMDS.has(stage.command)) sawDownloader = true
    if (stageReadsSensitiveData(stage)) sawSensitiveRead = true
  }
}

function isStageSafeRead(stage: ShellStage): boolean {
  if (stage.usedPrivilegeWrapper || stage.xargsStage !== undefined || stage.command.length === 0) return false
  if (stage.redirects.some(r => r.isWrite && !r.isNullOrFdDup) || stageReadsSensitiveData(stage)) return false

  const cmd = stage.command
  if (SAFE_READ_CMDS.has(cmd)) return true
  if (cmd === 'sed') return !stage.args.some(a => a === '-i' || a.startsWith('-i') || a === '--in-place')
  if (cmd === 'awk') return !stage.args.some(a => /\bsystem\s*\(|>>?|\|/.test(a))
  if (cmd === 'find') {
    return !stage.args.some(
      a => a === '-delete' || a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir' || a.startsWith('-fprint'),
    )
  }
  if (cmd === 'git') {
    const parsed = parseGitSubcommand(stage.args)
    if (parsed === null) return stage.args.includes('--version')
    const { subcommand, subArgs } = parsed
    if (SAFE_GIT_READ_SUBCMDS.has(subcommand)) return true
    if (subcommand === 'branch') {
      return !subArgs.some(a => /^-[dDmMcC]$|^--(?:delete|move|copy|set-upstream|unset-upstream|edit-description)$/.test(a) || !a.startsWith('-'))
    }
    if (subcommand === 'tag') return subArgs.every(a => a === '-l' || a === '--list' || a.startsWith('--sort='))
    if (subcommand === 'remote') return subArgs.length === 0 || subArgs[0] === '-v' || subArgs[0] === '--verbose' || subArgs[0] === 'show'
    if (subcommand === 'stash') return subArgs[0] === 'list' || subArgs[0] === 'show'
    if (subcommand === 'config') return subArgs.some(a => a === '--get' || a === '--get-all' || a === '--list' || a === '-l')
    return false
  }
  if (VERSION_QUERY_CMDS.has(cmd)) {
    return stage.args.length === 1 && (stage.args[0] === '-v' || stage.args[0] === '--version' || stage.args[0] === 'version')
  }
  return false
}

function evaluateRecursive(
  command: string,
  ctx: ShellPreCheckContext,
  depth: number,
  hits: ShellPreCheckRuleHit[],
  seenKeys: Set<string>,
): { allSafeRead: boolean; hasAnyStage: boolean } {
  const addHit: AddHit = (ruleId, category, reason, rawMatch) => {
    const match = rawMatch !== undefined ? snippet(rawMatch) : undefined
    const key = `${ruleId}:${match ?? ''}`
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    hits.push({
      ruleId,
      category,
      severity: category === 'blocked' ? 'critical' : 'high',
      reason,
      ...(match !== undefined ? { match } : {}),
    })
  }

  if (FORK_BOMB_RE.test(command)) {
    addHit('disk_wipe_or_format', 'blocked', '检测到 Fork 炸弹模式，已阻断', command)
  }

  const parsed = parseShellCommand(command)
  if (parsed.hasRemoteSubshellExec) {
    addHit('remote_pipe_exec', 'blocked', '禁止通过进程替换或命令替换直接执行远端下载脚本', command)
  }
  if (parsed.hasOpaqueEval) {
    addHit('opaque_eval', 'high_risk', 'eval 执行动态变量内容，无法静态确认安全性', command)
  }

  let allSafeRead = !parsed.hasDynamicExpansion
  let hasAnyStage = false
  for (const pipeline of parsed.pipelines) {
    checkPipeline(pipeline, ctx, addHit)
    for (const stage of pipeline.stages) {
      hasAnyStage = true
      if (allSafeRead && !isStageSafeRead(stage)) allSafeRead = false
    }
  }

  for (const embedded of parsed.embeddedCommands) {
    if (depth >= MAX_RECURSION_DEPTH) {
      addHit('deep_shell_nesting', 'high_risk', '命令嵌套层级过深，存在规避静态预检风险', embedded)
      allSafeRead = false
      break
    }
    evaluateRecursive(embedded, ctx, depth + 1, hits, seenKeys)
  }

  return { allSafeRead, hasAnyStage }
}

function buildSummary(category: ShellPreCheckCategory, hits: readonly ShellPreCheckRuleHit[]): string {
  if (hits.length === 0) return ''
  const prefix = category === 'blocked' ? '安全守卫已拦截' : '安全守卫高风险预警'
  return `${prefix}：${hits.map(hit => `[${hit.ruleId}] ${hit.reason}`).join('；')}`
}

/** Host 层确定性 Shell 命令静态预检守卫：零外部依赖，输出 safe_read / normal / high_risk / blocked。 */
export function evaluateShellPreCheck(command: string, ctx: ShellPreCheckContext = {}): ShellPreCheckResult {
  const trimmed = command.trim()
  if (trimmed.length === 0) {
    return { category: 'normal', riskLevel: 'medium', blocked: false, defaultToNo: false, hits: [], summary: '' }
  }

  const hits: ShellPreCheckRuleHit[] = []
  const { allSafeRead, hasAnyStage } = evaluateRecursive(trimmed, ctx, 0, hits, new Set())
  hits.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1))

  const hasBlocked = hits.some(hit => hit.category === 'blocked')
  const hasHighRisk = hits.some(hit => hit.category === 'high_risk')
  const category: ShellPreCheckCategory = hasBlocked
    ? 'blocked'
    : hasHighRisk
      ? 'high_risk'
      : hasAnyStage && allSafeRead
        ? 'safe_read'
        : 'normal'
  const riskLevel: ShellPreCheckRiskLevel =
    category === 'blocked' ? 'critical' : category === 'high_risk' ? 'high' : category === 'safe_read' ? 'low' : 'medium'

  return {
    category,
    riskLevel,
    blocked: category === 'blocked',
    defaultToNo: category === 'blocked' || category === 'high_risk',
    hits,
    summary: buildSummary(category, hits),
  }
}

export interface SafeReadAutoApproveVerdict {
  readonly allowed: boolean
  readonly reason: string
  readonly preCheck: ShellPreCheckResult
}

const DYNAMIC_VAR_EXPANSION_RE = /\$[A-Za-z_@{*#?$-]/
const SED_EXEC_OR_WRITE_RE =
  /(?:^|[;}\s])(?:[0-9,$/!]*\s*)?(?:w\s+\S|e(?:\s|$))|s([/|#:]).*?\1.*?\1[a-z]*[ew]/i

function stageHasDynamicVarExpansion(stage: ShellStage): boolean {
  return stage.words.some(w => w.quoteKind !== 'single' && DYNAMIC_VAR_EXPANSION_RE.test(w.value))
}

function hasDangerousSafeReadArgs(stage: ShellStage): string | null {
  const cmd = stage.command
  const args = stage.args
  let afterDoubleDash = false
  let nonFlagArgs = 0

  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      if (cmd === 'sort' && (arg === '-o' || arg === '--output' || arg.startsWith('--output=') || (!arg.startsWith('--') && /o/.test(arg)))) {
        return 'sort 携带写文件参数 (-o/--output)'
      }
      if (cmd === 'yq' && (arg === '-i' || arg === '--inplace' || arg.startsWith('--inplace='))) {
        return 'yq 携带原地修改参数 (-i/--inplace)'
      }
      if (
        cmd === 'fd' &&
        (arg === '-x' || arg === '-X' || arg === '--exec' || arg.startsWith('--exec=') || arg === '--exec-batch' || arg.startsWith('--exec-batch='))
      ) {
        return 'fd 携带命令执行参数 (-x/-X/--exec)'
      }
      if (cmd === 'rg' && (arg === '--pre' || arg.startsWith('--pre=') || arg === '--pre-glob' || arg.startsWith('--pre-glob='))) {
        return 'rg 携带外部预处理器参数 (--pre)'
      }
      if (cmd === 'tree' && (arg === '-o' || (!arg.startsWith('--') && /o/.test(arg)))) {
        return 'tree 携带写文件参数 (-o)'
      }
      if (cmd === 'date' && (arg === '-s' || arg === '--set' || arg.startsWith('--set='))) {
        return 'date 携带修改系统时间参数 (-s/--set)'
      }
      if (cmd === 'jq' && (arg === '--rawfile' || arg === '--slurpfile' || arg === '--argfile' || arg === '-f' || arg === '--from-file')) {
        return 'jq 携带外部文件读取参数'
      }
      if (
        cmd === 'git' &&
        (arg === '-c' ||
          arg === '--config-env' ||
          arg.startsWith('--config-env=') ||
          arg === '--exec-path' ||
          arg.startsWith('--exec-path=') ||
          arg === '--ext-diff' ||
          arg === '--textconv')
      ) {
        return `git 携带可能触发外部执行的参数 (${arg})`
      }
      if ((cmd === 'sed' || cmd === 'awk') && (arg === '-f' || arg === '--file' || arg.startsWith('--file='))) {
        return `${cmd} 携带外部脚本文件参数 (-f/--file)`
      }
      continue
    }
    nonFlagArgs += 1
  }

  if (cmd === 'hostname' && nonFlagArgs > 0) {
    return 'hostname 携带位置参数（可能修改主机名）'
  }
  if (cmd === 'sed' && args.some(a => SED_EXEC_OR_WRITE_RE.test(a))) {
    return 'sed 脚本包含写文件或命令执行指令 (w/e)'
  }
  if (cmd === 'awk' && args.some(a => /\b(?:system|getline)\b|>>?|\|/.test(a))) {
    return 'awk 脚本包含潜在执行或 IO 指令'
  }
  return null
}

/**
 * 封闭只读自动放行判定（PR-7）：
 * 仅允许无重定向、无子命令替换、无子 Shell、无环境变量注入、无写/执行副作用参数的确定性只读白名单命令。
 */
export function evaluateSafeReadAutoApprove(
  command: string,
  ctx: ShellPreCheckContext = {},
): SafeReadAutoApproveVerdict {
  const preCheck = evaluateShellPreCheck(command, ctx)
  const trimmed = command.trim()
  if (trimmed.length === 0) {
    return { allowed: false, reason: '空命令不允许自动放行', preCheck }
  }
  if (preCheck.category !== 'safe_read' || preCheck.hits.length > 0) {
    return { allowed: false, reason: `命令风险分类为 ${preCheck.category}，非只读白名单`, preCheck }
  }

  const parsed = parseShellCommand(trimmed)
  if (parsed.hasDynamicExpansion || parsed.embeddedCommands.length > 0) {
    return { allowed: false, reason: '包含命令替换、进程替换或动态展开，禁止自动放行', preCheck }
  }
  if (parsed.hasSubshell) {
    return { allowed: false, reason: '包含子 Shell 分组，禁止自动放行', preCheck }
  }
  if (parsed.pipelines.length === 0) {
    return { allowed: false, reason: '未解析出有效只读命令阶段', preCheck }
  }

  for (const pipeline of parsed.pipelines) {
    if (pipeline.background) {
      return { allowed: false, reason: '后台执行命令禁止自动放行', preCheck }
    }
    for (const stage of pipeline.stages) {
      if (stage.redirects.length > 0) {
        return { allowed: false, reason: '包含重定向操作符，禁止自动放行', preCheck }
      }
      if (stage.envAssignments.length > 0) {
        return { allowed: false, reason: '包含环境变量赋值，禁止自动放行', preCheck }
      }
      if (stageHasDynamicVarExpansion(stage)) {
        return { allowed: false, reason: '包含未定值变量展开，禁止自动放行', preCheck }
      }
      const dangerousReason = hasDangerousSafeReadArgs(stage)
      if (dangerousReason !== null) {
        return { allowed: false, reason: dangerousReason, preCheck }
      }
    }
  }

  return { allowed: true, reason: 'safe_read 封闭只读白名单自动放行', preCheck }
}
