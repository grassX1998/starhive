import { basename } from 'node:path'

const MAX_SHELL_RECURSION_DEPTH = 4

const BLOCKED_COMMANDS = new Set([
  // 文件写入、变更与删除
  'rm', 'rmdir', 'mv', 'cp', 'install', 'mkdir', 'mktemp', 'touch', 'truncate',
  'chmod', 'chown', 'chgrp', 'chattr', 'setfacl', 'ln', 'unlink', 'shred', 'dd',
  'tee', 'sponge', 'patch', 'mkfs', 'fdisk', 'parted', 'mount', 'umount', 'wipefs',
  'rsync', 'scp', 'sftp', 'zip',
  // 提权、进程与系统控制
  'sudo', 'su', 'doas', 'pkexec', 'kill', 'pkill', 'killall', 'xkill',
  'shutdown', 'reboot', 'poweroff', 'halt', 'init', 'telinit', 'nohup', 'crontab', 'at',
  'useradd', 'userdel', 'usermod', 'passwd', 'groupadd', 'groupdel', 'visudo',
  'iptables', 'nft', 'ufw', 'firewall-cmd', 'sysctl',
  // 交互编辑器与动态求值
  'vi', 'vim', 'nvim', 'nano', 'emacs', 'ed', 'ex', 'eval', 'exec', 'source', '.',
])

const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash'])
const SCRIPT_INTERPRETERS = new Set([
  'python', 'python3', 'node', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua', 'pwsh', 'powershell',
])
const GIT_WRITE_SUBCOMMANDS = new Set([
  'add', 'am', 'apply', 'archive', 'bisect', 'bundle', 'checkout', 'cherry-pick', 'clean', 'clone',
  'commit', 'fetch', 'format-patch', 'gc', 'init', 'merge', 'mv', 'notes', 'prune', 'pull', 'push',
  'rebase', 'repack', 'replace', 'reset', 'restore', 'revert', 'rm', 'switch',
  'update-ref', 'update-index', 'write-tree', 'commit-tree', 'mktree', 'hash-object',
])
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env',
])
const SERVICE_WRITE_ACTIONS = new Set([
  'start', 'stop', 'restart', 'reload', 'try-restart', 'reload-or-restart',
  'enable', 'disable', 'mask', 'unmask', 'daemon-reload', 'daemon-reexec',
  'kill', 'set-property', 'revert', 'edit', 'load', 'unload', 'bootout',
  'bootstrap', 'kickstart', 'remove', 'submit',
])
const CONTAINER_WRITE_SUBCOMMANDS = new Set([
  'run', 'exec', 'rm', 'rmi', 'stop', 'start', 'restart', 'kill', 'pause', 'unpause',
  'build', 'buildx', 'push', 'pull', 'prune', 'commit', 'cp', 'create', 'rename', 'update',
  'apply', 'delete', 'patch', 'edit', 'scale', 'rollout', 'replace', 'drain', 'cordon',
  'uncordon', 'taint', 'label', 'annotate', 'set', 'autoscale', 'expose', 'port-forward',
])
const CONTAINER_VALUE_FLAGS = new Set([
  '-n', '--namespace', '--context', '--kubeconfig', '--cluster', '--user', '-H', '--host',
])
const PKG_MANAGER_COMMANDS = new Set([
  'npm', 'pnpm', 'yarn', 'pip', 'pip3', 'cargo', 'apt', 'apt-get', 'brew', 'yum', 'dnf', 'pacman',
])
const PKG_VALUE_FLAGS = new Set(['-F', '--filter', '-C', '--dir', '--prefix', '--cwd', '--manifest-path'])
const PKG_WRITE_SUBCOMMANDS = new Set([
  'install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade',
  'publish', 'unpublish', 'link', 'unlink', 'init', 'create', 'prune', 'purge', 'autoremove',
  'reinstall', 'clean', 'dist-upgrade', 'full-upgrade', 'set-version',
])
const GH_READONLY_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  pr: new Set(['list', 'view', 'status', 'checks', 'diff']),
  issue: new Set(['list', 'view', 'status']),
  release: new Set(['list', 'view']),
  repo: new Set(['list', 'view']),
  run: new Set(['list', 'view']),
  workflow: new Set(['list', 'view']),
  auth: new Set(['status']),
}

export interface ParsedShellCommand {
  unsafeReason?: string
  segments: string[][]
  segmentTexts: string[]
  substitutions: string[]
}

/**
 * 引号感知的轻量 Shell 词法切分器：
 * - 切分管道与控制连接符（&& / || / | / ; / 换行）
 * - 提取 $() 与反引号命令替换体用于递归校验
 * - 识别引号外非 /dev/null 输出重定向、>(...) 进程替换与后台符 &
 */
export function parseShellCommand(command: string): ParsedShellCommand {
  const segments: string[][] = []
  const segmentTexts: string[] = []
  const substitutions: string[] = []

  let currentTokens: string[] = []
  let currentToken = ''
  let hasToken = false
  let segStart = 0
  let quote: "'" | '"' | null = null
  let pendingRedirectOutput = false

  const fail = (unsafeReason: string): ParsedShellCommand => ({
    unsafeReason,
    segments: [],
    segmentTexts: [],
    substitutions: [],
  })

  const flushToken = (): string | undefined => {
    if (!hasToken) return undefined
    const tok = currentToken
    currentToken = ''
    hasToken = false
    if (pendingRedirectOutput) {
      pendingRedirectOutput = false
      return tok !== '/dev/null' ? `包含文件输出重定向（目标：${tok}）` : undefined
    }
    currentTokens.push(tok)
    return undefined
  }

  const flushSegment = (endIndex: number): string | undefined => {
    const err = flushToken()
    if (err !== undefined) return err
    if (pendingRedirectOutput) return '包含不完整的文件输出重定向'
    if (currentTokens.length > 0) {
      segments.push(currentTokens)
      segmentTexts.push(command.slice(segStart, endIndex).trim())
      currentTokens = []
    }
    return undefined
  }

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else currentToken += ch
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      hasToken = true
      currentToken += command[i + 1]!
      i += 1
      continue
    }
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1
      let innerQuote: "'" | '"' | null = null
      let j = i + 2
      for (; j < command.length; j += 1) {
        const c = command[j]!
        if (innerQuote === "'") {
          if (c === "'") innerQuote = null
          continue
        }
        if (c === '\\' && j + 1 < command.length) {
          j += 1
          continue
        }
        if (innerQuote === '"') {
          if (c === '"') innerQuote = null
          continue
        }
        if (c === "'" || c === '"') innerQuote = c
        else if (c === '(') depth += 1
        else if (c === ')') {
          depth -= 1
          if (depth === 0) break
        }
      }
      if (depth !== 0) return fail('命令替换 $() 括号未闭合')
      const inner = command.slice(i + 2, j)
      substitutions.push(inner)
      hasToken = true
      currentToken += `$(${inner})`
      i = j
      continue
    }
    if (ch === '`') {
      let j = i + 1
      let found = false
      for (; j < command.length; j += 1) {
        if (command[j] === '\\' && j + 1 < command.length) {
          j += 1
          continue
        }
        if (command[j] === '`') {
          found = true
          break
        }
      }
      if (!found) return fail('反引号命令替换未闭合')
      const inner = command.slice(i + 1, j)
      substitutions.push(inner)
      hasToken = true
      currentToken += `\`${inner}\``
      i = j
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else currentToken += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      const err = flushToken()
      if (err !== undefined) return fail(err)
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      const err = flushSegment(i)
      if (err !== undefined) return fail(err)
      segStart = i + 1
      continue
    }
    if (ch === '|') {
      const err = flushSegment(i)
      if (err !== undefined) return fail(err)
      if (command[i + 1] === '|') i += 1
      segStart = i + 1
      continue
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        const err = flushSegment(i)
        if (err !== undefined) return fail(err)
        i += 1
        segStart = i + 1
        continue
      }
      if (command[i + 1] === '>') {
        const err = flushToken()
        if (err !== undefined) return fail(err)
        i += command[i + 2] === '>' ? 2 : 1
        pendingRedirectOutput = true
        continue
      }
      return fail('禁止后台常驻执行 (&)')
    }
    if (ch === '>' || (ch === '<' && command[i + 1] === '>')) {
      if (ch === '>' && command[i + 1] === '(') return fail('禁止进程输出替换 >(...)')
      if (hasToken && /^\d+$/.test(currentToken)) {
        currentToken = ''
        hasToken = false
      } else {
        const err = flushToken()
        if (err !== undefined) return fail(err)
      }
      if (ch === '<') {
        i += 1
        pendingRedirectOutput = true
        continue
      }
      if (command[i + 1] === '>' || command[i + 1] === '|') {
        i += 1
        pendingRedirectOutput = true
        continue
      }
      if (command[i + 1] === '&') {
        let j = i + 2
        while (j < command.length && (command[j] === ' ' || command[j] === '\t')) j += 1
        let target = ''
        while (j < command.length && /[0-9-]/.test(command[j]!)) {
          target += command[j]
          j += 1
        }
        if (target.length > 0) {
          i = j - 1
          continue
        }
        return fail('包含非标准文件描述符重定向')
      }
      pendingRedirectOutput = true
      continue
    }
    hasToken = true
    currentToken += ch
  }

  if (quote !== null) return fail('命令行存在未闭合引号')
  const endErr = flushSegment(command.length)
  if (endErr !== undefined) return fail(endErr)
  return { segments, segmentTexts, substitutions }
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)
}

function firstPositionalAfterFlags(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
): { value: string; index: number } | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!
    if (tok === '--') return undefined
    if (valueFlags.has(tok)) {
      i += 1
      continue
    }
    if (tok.startsWith('-')) continue
    return { value: tok, index: i }
  }
  return undefined
}

function checkGitSegment(args: readonly string[]): string | undefined {
  const found = firstPositionalAfterFlags(args, GIT_GLOBAL_VALUE_FLAGS)
  if (found === undefined) return undefined
  const sub = found.value.toLowerCase()
  const rest = args.slice(found.index + 1)
  if (GIT_WRITE_SUBCOMMANDS.has(sub)) return `禁止执行 git 写操作子命令（git ${sub}）`

  if (sub === 'config') {
    const hasRead = rest.some(a =>
      ['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin'].includes(a),
    )
    const hasWrite = rest.some(a =>
      ['--unset', '--unset-all', '--add', '--replace-all', '--rename-section', '--remove-section'].includes(a),
    )
    if (!hasRead || hasWrite) return '禁止通过 git config 写入配置'
  } else if (sub === 'branch') {
    const hasMutateFlag = rest.some(
      a =>
        ['-d', '-D', '-m', '-M', '-c', '-C', '-f', '--delete', '--move', '--copy', '--set-upstream-to', '--unset-upstream', '--edit-description'].includes(a) ||
        a.startsWith('--set-upstream-to='),
    )
    if (hasMutateFlag) return '禁止通过 git branch 修改或删除分支'
    const isList = rest.some(a =>
      ['-l', '--list', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at'].includes(a),
    )
    if (!isList && rest.some(a => !a.startsWith('-'))) return '禁止通过 git branch 创建分支'
  } else if (sub === 'tag') {
    const hasWrite = rest.some(a => /^-([dafmsu]|-delete|-annotate|-force|-sign)/.test(a))
    const isRead = rest.length === 0 || rest.some(a => ['-l', '--list', '-v', '--verify'].includes(a))
    if (hasWrite || !isRead) return '禁止通过 git tag 创建或删除标签'
  } else if (sub === 'stash') {
    const action = rest.find(a => !a.startsWith('-'))?.toLowerCase()
    if (action !== 'list' && action !== 'show') return '禁止执行 git stash 变更操作'
  } else if (sub === 'remote') {
    const action = rest.find(a => !a.startsWith('-'))?.toLowerCase()
    if (action !== undefined && action !== 'show' && action !== 'get-url') {
      return `禁止执行 git remote 写操作（${action}）`
    }
  } else if (sub === 'worktree') {
    if (rest.find(a => !a.startsWith('-'))?.toLowerCase() !== 'list') {
      return '禁止执行 git worktree 变更操作'
    }
  } else if (sub === 'submodule') {
    const action = rest.find(a => !a.startsWith('-'))?.toLowerCase()
    if (action !== undefined && action !== 'status' && action !== 'summary') {
      return `禁止执行 git submodule 变更操作（${action}）`
    }
  }
  return undefined
}

function checkGhSegment(args: readonly string[]): string | undefined {
  const firstPos = firstPositionalAfterFlags(args, new Set(['-R', '--repo']))
  if (firstPos === undefined) return undefined
  const first = firstPos.value.toLowerCase()
  const rest = args.slice(firstPos.index + 1)
  if (first === 'api') {
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]!
      if (['-f', '-F', '--field', '--raw-field', '--input'].includes(tok)) {
        return '禁止通过 gh api 发送写请求参数'
      }
      if (tok === '-X' || tok === '--method') {
        const method = rest[i + 1]?.toUpperCase()
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          return `禁止通过 gh api 执行非只读方法（${method ?? 'unknown'}）`
        }
      } else if (tok.startsWith('--method=')) {
        const method = tok.slice('--method='.length).toUpperCase()
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          return `禁止通过 gh api 执行非只读方法（${method}）`
        }
      }
    }
    return undefined
  }
  const allowed = GH_READONLY_SUBCOMMANDS[first]
  if (allowed !== undefined) {
    const second = rest.find(a => !a.startsWith('-'))?.toLowerCase()
    if (second !== undefined && !allowed.has(second)) {
      return `禁止执行 gh ${first} ${second} 变更操作`
    }
  }
  return undefined
}

function checkCurlOrWget(cmd: string, args: readonly string[]): string | undefined {
  if (cmd === 'curl') {
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i]!
      if (
        ['-o', '--output', '-O', '--remote-name', '-T', '--upload-file', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-F', '--form', '--json'].includes(tok) ||
        tok.startsWith('--output=') ||
        tok.startsWith('--data')
      ) {
        return `禁止 curl 写文件或提交数据参数（${tok}）`
      }
      if (tok === '-X' || tok === '--request') {
        const method = args[i + 1]?.toUpperCase()
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          return `禁止 curl 执行非只读 HTTP 方法（${method ?? 'unknown'}）`
        }
      } else if (tok.startsWith('--request=')) {
        const method = tok.slice('--request='.length).toUpperCase()
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          return `禁止 curl 执行非只读 HTTP 方法（${method}）`
        }
      }
    }
    return undefined
  }
  const hasReadonlyOutput =
    args.includes('--spider') ||
    args.includes('--version') ||
    args.includes('-V') ||
    args.some((tok, idx) => (tok === '-O' || tok === '--output-document') && args[idx + 1] === '-') ||
    args.some(tok => tok === '-O-' || tok === '--output-document=-')
  return hasReadonlyOutput ? undefined : '禁止 wget 默认写盘下载'
}

export function unwrapPrefixCommand(tokens: readonly string[]): readonly string[] {
  let idx = 0
  while (idx < tokens.length && isEnvAssignment(tokens[idx]!)) idx += 1
  if (idx >= tokens.length) return []

  const cmd = basename(tokens[idx]!).toLowerCase()
  const rest = tokens.slice(idx + 1)
  if (cmd === 'env') {
    let j = 0
    while (j < rest.length) {
      const tok = rest[j]!
      if (tok === '--') { j += 1; break }
      if (tok === '-u' || tok === '--unset' || tok === '-C' || tok === '--chdir') { j += 2; continue }
      if (tok.startsWith('-') || isEnvAssignment(tok)) { j += 1; continue }
      break
    }
    return j < rest.length ? unwrapPrefixCommand(rest.slice(j)) : []
  }
  if (cmd === 'command') {
    if (rest.includes('-v') || rest.includes('-V')) return []
    let j = 0
    while (j < rest.length && rest[j]!.startsWith('-')) j += 1
    return j < rest.length ? unwrapPrefixCommand(rest.slice(j)) : []
  }
  if (cmd === 'time' || cmd === 'nice') {
    let j = 0
    while (j < rest.length) {
      const tok = rest[j]!
      if (tok === '-n' && cmd === 'nice') { j += 2; continue }
      if (tok.startsWith('-')) { j += 1; continue }
      break
    }
    return j < rest.length ? unwrapPrefixCommand(rest.slice(j)) : []
  }
  if (cmd === 'timeout') {
    let j = 0
    while (j < rest.length) {
      const tok = rest[j]!
      if (['-k', '-s', '--kill-after', '--signal'].includes(tok)) { j += 2; continue }
      if (tok.startsWith('-')) { j += 1; continue }
      break
    }
    if (j < rest.length) j += 1
    return j < rest.length ? unwrapPrefixCommand(rest.slice(j)) : []
  }
  return tokens.slice(idx)
}

function inspectSimpleSegment(tokens: readonly string[], depth: number): string | undefined {
  if (depth > MAX_SHELL_RECURSION_DEPTH) return '嵌套命令层级过深，已按安全策略拦截'
  const effective = unwrapPrefixCommand(tokens)
  if (effective.length === 0) return undefined

  const cmd = basename(effective[0]!).toLowerCase()
  const args = effective.slice(1)

  if (BLOCKED_COMMANDS.has(cmd)) return `禁止执行写文件或高危命令（${cmd}）`

  if (SHELL_WRAPPERS.has(cmd)) {
    const cIndex = args.findIndex(tok => /^-[a-zA-Z]*c$/.test(tok))
    if (cIndex >= 0 && typeof args[cIndex + 1] === 'string') {
      return inspectShellCommandSafety(args[cIndex + 1]!, depth + 1)
    }
    return `禁止通过 ${cmd} 执行外部或交互式脚本`
  }

  if (SCRIPT_INTERPRETERS.has(cmd)) {
    const isMetaOnly =
      args.length > 0 && args.every(a => ['--version', '-v', '-V', '--help'].includes(a))
    return isMetaOnly ? undefined : `禁止在只读巡检中执行 ${cmd} 脚本或内联代码`
  }

  if (cmd === 'sed') {
    return args.some(a => a === '--in-place' || a.startsWith('--in-place=') || /^-[a-zA-Z]*i/.test(a))
      ? '禁止执行 sed 原地写文件（-i）'
      : undefined
  }
  if (cmd === 'sort') {
    return args.some(
      a => a === '-o' || a === '--output' || a.startsWith('--output=') || (/^-[a-zA-Z]*o/.test(a) && !a.startsWith('--')),
    )
      ? '禁止 sort 输出写文件（-o/--output）'
      : undefined
  }
  if (cmd === 'yq') {
    return args.some(
      a => a === '-i' || a === '--inplace' || (/^-[a-zA-Z]*i/.test(a) && !a.startsWith('--')),
    )
      ? '禁止执行 yq 原地写文件（-i/--inplace）'
      : undefined
  }
  if (cmd === 'awk' || cmd === 'gawk' || cmd === 'mawk') {
    const joined = args.join(' ')
    const hasUnsafeAwk =
      /\bsystem\s*\(/.test(joined) ||
      /\bgetline\b/.test(joined) ||
      /\b(?:print|printf)\b[^;\n}]*(?:>>?\s*(?!&)|\|\s*)/.test(joined) ||
      />>?\s*["'/]/.test(joined)
    return hasUnsafeAwk ? `禁止 ${cmd} 调用 system()、管道执行或输出写文件` : undefined
  }
  if (cmd === 'find') {
    const bad = args.find(a =>
      ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(a),
    )
    return bad !== undefined ? `禁止 find 写/执行参数（${bad}）` : undefined
  }
  if (cmd === 'xargs') {
    let j = 0
    while (j < args.length) {
      const tok = args[j]!
      if (tok === '--') { j += 1; break }
      if (['-n', '-P', '-I', '-L', '-d', '-E', '-s'].includes(tok)) { j += 2; continue }
      if (tok.startsWith('-')) { j += 1; continue }
      break
    }
    return j < args.length ? inspectSimpleSegment(args.slice(j), depth + 1) : undefined
  }
  if (cmd === 'tar') {
    const writes = args.some(
      a =>
        ['--create', '--extract', '--get', '--append', '--update', '--delete'].includes(a) ||
        (/^-[a-zA-Z]*[cxru]/.test(a) && !a.startsWith('--')),
    )
    return writes ? '禁止 tar 创建或解压写盘操作' : undefined
  }
  if (cmd === 'unzip') {
    return args.some(a => ['-l', '-Z', '-t', '-p'].includes(a)) ? undefined : '禁止 unzip 解压写盘操作'
  }
  if (['gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz'].includes(cmd)) {
    const readonly = args.some(a => ['-c', '--stdout', '--to-stdout', '-l', '--list', '-t', '--test'].includes(a))
    return readonly ? undefined : `禁止 ${cmd} 原地修改文件`
  }
  if (cmd === 'git') return checkGitSegment(args)
  if (cmd === 'gh') return checkGhSegment(args)
  if (cmd === 'curl' || cmd === 'wget') return checkCurlOrWget(cmd, args)
  if (cmd === 'systemctl' || cmd === 'service' || cmd === 'launchctl') {
    const action = args.find(a => !a.startsWith('-'))?.toLowerCase()
    return action !== undefined && SERVICE_WRITE_ACTIONS.has(action)
      ? `禁止通过 ${cmd} 执行服务变更操作（${action}）`
      : undefined
  }
  if (cmd === 'docker' || cmd === 'podman' || cmd === 'kubectl') {
    const sub = firstPositionalAfterFlags(args, CONTAINER_VALUE_FLAGS)?.value.toLowerCase()
    return sub !== undefined && CONTAINER_WRITE_SUBCOMMANDS.has(sub)
      ? `禁止执行 ${cmd} ${sub} 变更操作`
      : undefined
  }
  if (PKG_MANAGER_COMMANDS.has(cmd)) {
    const sub = firstPositionalAfterFlags(args, PKG_VALUE_FLAGS)?.value.toLowerCase()
    return sub !== undefined && PKG_WRITE_SUBCOMMANDS.has(sub)
      ? `禁止执行包管理写操作（${cmd} ${sub}）`
      : undefined
  }
  return undefined
}

/**
 * 检查 Shell 命令是否通过只读安全护栏。
 * 返回 `undefined` 表示安全；返回非空字符串表示具体拦截原因。
 */
export function inspectShellCommandSafety(command: string, depth = 0): string | undefined {
  if (depth > MAX_SHELL_RECURSION_DEPTH) return '嵌套命令层级过深，已按安全策略拦截'
  const trimmed = command.trim()
  if (trimmed.length === 0) return '空命令无法校验'

  const parsed = parseShellCommand(trimmed)
  if (parsed.unsafeReason !== undefined) return parsed.unsafeReason

  for (const sub of parsed.substitutions) {
    const subReason = inspectShellCommandSafety(sub, depth + 1)
    if (subReason !== undefined) return `命令替换包含不安全操作：${subReason}`
  }

  for (const seg of parsed.segments) {
    const segReason = inspectSimpleSegment(seg, depth)
    if (segReason !== undefined) return segReason
  }
  return undefined
}
