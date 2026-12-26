import { spawn } from 'node:child_process'

const SENSITIVE_KEY_PATTERN =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|BEARER)/i

/**
 * 从环境变量映射中提取需要强制脱敏的敏感值集合（按长度降序，避免短子串破坏长串脱敏）。
 * 短标志值（如 `FLAG=1`）除非键名明显敏感且长度 >= 4，否则不做全局替换，以免破坏错误码/日志可读性。
 */
export function collectSensitiveEnvValues(
  envMap: Record<string, string> | null | undefined,
): string[] {
  if (envMap === null || envMap === undefined) return []
  const values = new Set<string>()
  for (const [key, value] of Object.entries(envMap)) {
    if (value.length === 0) continue
    if (value.length >= 8 || (SENSITIVE_KEY_PATTERN.test(key) && value.length >= 4)) {
      values.add(value)
    }
  }
  return [...values].sort((a, b) => b.length - a.length)
}

/**
 * 对任意文本（错误消息、stderr、命令行字符串）进行脱敏：
 * 1. 屏蔽 `-e KEY=VALUE`（含单/双引号包裹形式）；
 * 2. 屏蔽本次调用已知的敏感环境变量明文值。
 */
export function redactTmuxText(text: string, secretValues?: readonly string[]): string {
  if (text.length === 0) return text
  let redacted = text
    .replace(
      /(^|[\s;])(-e\s+)'([A-Za-z_][A-Za-z0-9_]*)=[^']*'/g,
      "$1$2'$3=[REDACTED]'",
    )
    .replace(
      /(^|[\s;])(-e\s+)"([A-Za-z_][A-Za-z0-9_]*)=[^"]*"/g,
      '$1$2"$3=[REDACTED]"',
    )
    .replace(
      /(^|[\s;])(-e\s+)([A-Za-z_][A-Za-z0-9_]*)=[^\s'"]+/g,
      '$1$2$3=[REDACTED]',
    )
  if (secretValues !== undefined) {
    for (const secret of secretValues) {
      if (secret.length > 0 && redacted.includes(secret)) {
        redacted = redacted.split(secret).join('[REDACTED]')
      }
    }
  }
  return redacted
}

/** 对 tmux 参数数组脱敏并拼接为日志摘要。 */
export function redactTmuxArgs(args: readonly string[], secretValues?: readonly string[]): string {
  const joined = args
    .map((arg, i) => {
      if (i > 0 && args[i - 1] === '-e') {
        return `${arg.split('=')[0] ?? ''}=[REDACTED]`
      }
      return arg
    })
    .join(' ')
  return redactTmuxText(joined, secretValues)
}

/** 原地脱敏 tmux 执行错误对象的 message / stderr / cmd 字段。 */
export function redactTmuxError<
  T extends { message: string; stderr?: string; cmd?: string },
>(error: T, secretValues?: readonly string[]): T {
  error.message = redactTmuxText(error.message, secretValues)
  if (typeof error.stderr === 'string') {
    error.stderr = redactTmuxText(error.stderr, secretValues)
  }
  if (typeof error.cmd === 'string') {
    error.cmd = redactTmuxText(error.cmd, secretValues)
  }
  return error
}

/**
 * 将单个参数转义为 tmux 配置文件语法（用于 `tmux source-file -`）。
 * tmux 单引号内部不做变量展开或反斜杠转义，单引号自身通过相邻双引号段 `'"'"'` 拼接。
 */
export function quoteTmuxArg(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

/** 将多条 tmux 命令格式化为单行 `;` 串联脚本（前一条失败时 tmux 中止后续命令）。 */
export function formatTmuxScript(commands: ReadonlyArray<readonly string[]>): string {
  return `${commands.map(cmd => cmd.map(quoteTmuxArg).join(' ')).join(' ; ')}\n`
}

export interface TmuxScriptError extends Error {
  stderr?: string
  cmd?: string
  code?: number | string
}

export interface ExecTmuxScriptOptions {
  baseArgs: readonly string[]
  managed: boolean
  env: NodeJS.ProcessEnv
  timeoutMs: number
  secretValues?: readonly string[]
  onDebugFailure?: (redactedSummary: string, redactedStderr: string) => void
}

/**
 * 经 `tmux source-file -` 的 stdin 管道执行多条命令，避免含密钥的 `-e KEY=VALUE`
 * 出现在子进程 argv（`/proc/<pid>/cmdline`）中，且不落盘。
 */
export function execTmuxScript(
  scriptCommands: ReadonlyArray<readonly string[]>,
  options: ExecTmuxScriptOptions,
): Promise<string> {
  const args = [
    ...options.baseArgs,
    ...(options.managed ? [] : ['start-server', ';']),
    'source-file',
    '-',
  ]
  const script = formatTmuxScript(scriptCommands)
  const redactedSummary = scriptCommands
    .map(cmd => redactTmuxArgs(cmd, options.secretValues))
    .join(' ; ')

  return new Promise((resolve, reject) => {
    const child = spawn('tmux', args, { env: options.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const maxBuffer = 2 * 1024 * 1024

    const finish = (err: TmuxScriptError | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err !== null) {
        err.stderr = stderr
        redactTmuxError(err, options.secretValues)
        options.onDebugFailure?.(redactedSummary, (err.stderr ?? '').trim())
        reject(err)
        return
      }
      resolve(stdout)
    }

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      const timeoutErr: TmuxScriptError = new Error(
        `tmux source-file timed out after ${options.timeoutMs}ms`,
      )
      timeoutErr.code = 'ETIMEDOUT'
      finish(timeoutErr)
    }, options.timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (Buffer.byteLength(stdout, 'utf8') > maxBuffer) {
        child.kill('SIGTERM')
        finish(new Error('tmux source-file stdout maxBuffer exceeded'))
      }
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
      if (Buffer.byteLength(stderr, 'utf8') > maxBuffer) {
        child.kill('SIGTERM')
        finish(new Error('tmux source-file stderr maxBuffer exceeded'))
      }
    })
    child.on('error', error => {
      finish(error as TmuxScriptError)
    })
    child.on('close', (code, signal) => {
      if (timedOut) return
      if (code !== 0) {
        const detail = stderr.trim()
        const reason = signal !== null ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`
        const err: TmuxScriptError = new Error(
          detail.length > 0
            ? `tmux source-file failed (${reason}): ${detail}`
            : `tmux source-file failed (${reason})`,
        )
        if (code !== null) err.code = code
        finish(err)
        return
      }
      finish(null)
    })
    child.stdin.on('error', () => {
      // server 未启动等场景下 tmux 会立即关闭 stdin，忽略 EPIPE 并交由 close 统一处理。
    })
    child.stdin.end(script, 'utf8')
  })
}
