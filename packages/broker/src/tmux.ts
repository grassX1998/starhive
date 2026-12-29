import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'

import { SESSION_KINDS, type ChatEngine, type SessionInfo, type SessionKind } from '@starhive/protocol'

import { silentLogger, type Logger } from './log.js'
import { AGY_FORCE_FILE_STORAGE_ENV, isMacLaunchdEnv } from './shared/agyAuth.js'
import { appendDefaultAgyModelArgs } from './shared/agyLaunch.js'
import {
  collectSensitiveEnvValues,
  execTmuxScript,
  redactTmuxArgs,
  redactTmuxError,
  redactTmuxText,
} from './tmuxSecurity.js'

/** tmux 会话不存在（list/kill/has 的调用方可映射成 NOT_FOUND）。 */
export class TmuxSessionNotFoundError extends Error {
  readonly code = 'NOT_FOUND' as const

  constructor(name: string) {
    super(`会话不存在：${name}`)
    this.name = 'TmuxSessionNotFoundError'
  }
}

/** 托管模式下 tmux server 未运行（systemd 负责拉起）；对用户给可读恢复提示。 */
export class TmuxServerUnavailableError extends Error {
  readonly code = 'BAD_REQUEST' as const

  constructor() {
    super('终端服务未运行，正在恢复')
    this.name = 'TmuxServerUnavailableError'
  }
}

/**
 * 新建的会话启动后立即退出（命令不存在、登录环境不完整等）。
 * message 面向用户，不包含原始 tmux 命令或 stderr。
 */
export class TmuxSessionExitedError extends Error {
  readonly code = 'BAD_REQUEST' as const

  constructor(kind: SessionKind, command: string) {
    super(`${kind} 启动后立即退出，请确认该设备上已安装并能在登录 shell 中运行 \`${command}\``)
    this.name = 'TmuxSessionExitedError'
  }
}

/** tmux 操作失败的对外错误：只给可读提示，原始命令/stderr 仅写 broker 日志。 */
export class TmuxOperationError extends Error {
  readonly code = 'INTERNAL' as const

  constructor(message = '终端操作失败，请稍后重试') {
    super(message)
    this.name = 'TmuxOperationError'
  }
}

/** kind → 启动命令；shell 缺省为 `$SHELL -l`，codex/opencode/agy 缺省为同名命令。 */
export interface TmuxCommands {
  shell?: string
  codex?: string
  opencode?: string
  agy?: string
}

/**
 * 内部会话（Phase C agent-host）的 `@starhive_kind` 取值与会话名前缀。
 * 这些会话不出现在 session.list，也不允许经 session.create/term.open/session.kill 操作。
 */
export const INTERNAL_SESSION_KIND = 'agent-host'
export const INTERNAL_SESSION_PREFIX = 'chat-'

export function isInternalSessionName(name: string): boolean {
  return name.startsWith(INTERNAL_SESSION_PREFIX)
}

export function isInternalSessionKind(kind: string | undefined): boolean {
  return kind === INTERNAL_SESSION_KIND
}

export interface CreateInternalSessionInput {
  name: string
  cwd: string
  /** 登录 shell 内执行的命令 argv（不经过字符串拼接）。 */
  command: string[]
  kind?: string
  /** 可选注入到内部会话的非敏感环境变量（如默认并发/线程护栏）。 */
  env?: Readonly<Record<string, string>>
}

export interface TmuxManagerOptions {
  /** 私有 socket 名，生产用 starhive2；测试必须用唯一名。 */
  socket: string
  commands?: TmuxCommands
  /** 命令环境，默认 process.env；用于读取 SHELL / STARHIVE_BROKER_*_CMD。 */
  env?: NodeJS.ProcessEnv
  logger?: Logger
  /** 单条 tmux 命令超时，默认 10s。 */
  timeoutMs?: number
  generateName?: (kind: SessionKind) => string
  /**
   * 托管模式（run --tmux-managed）：所有 tmux 命令加 `-N`，绝不自行拉起 server；
   * server 不在时由 systemd 恢复，broker 只按退避探测。
   */
  managed?: boolean
  /** 检测到 server 不可用时通知调用方（用于启动退避探测）。 */
  onServerUnavailable?: () => void
  /** 新建会话后确认其存活的等待时间，默认 350ms。 */
  createSettleMs?: number
  /** Broker 托管引擎可执行文件符号链接目录（`<root>/engines/bin`），前置注入会话 PATH。 */
  managedBinDir?: string
  /** 可选：返回当前 agy 隔离配置目录（存在时为 `kind: 'agy'` TUI 会话自动追加 `--add-dir`）。 */
  resolveAgyConfigDir?: () => Promise<string | null> | string | null
  /** 可选：返回指定引擎的运行时环境变量（仅内存注入 tmux 会话环境，不写磁盘或历史）。 */
  resolveEngineEnv?: (
    kind: ChatEngine,
  ) => Promise<Record<string, string> | null> | Record<string, string> | null
}

export interface CreateSessionInput {
  kind: SessionKind
  cwd: string
  name?: string
}

export interface TmuxManager {
  create(input: CreateSessionInput): Promise<SessionInfo>
  /** 由 broker 自己托管的内部会话（agent-host）；不由 session.list 返回。 */
  createInternal(input: CreateInternalSessionInput): Promise<void>
  list(): Promise<SessionInfo[]>
  kill(name: string): Promise<void>
  has(name: string): Promise<boolean>
  /** server 级关闭状态栏；对新建与已有会话都生效（-f /dev/null 仍保留）。 */
  configure(): Promise<void>
  attachArgs(session: string): string[]
  /** 私有 server 是否在监听（托管模式探测用，绝不启动 server）。 */
  hasServer(): Promise<boolean>
}

// tmux format 会把不可打印字符（如 \x1f）转义成字面量，制表符是唯一可靠的字段分隔符。
const FIELD_SEPARATOR = '\t'
const LIST_FORMAT = [
  '#{session_name}',
  '#{@starhive_kind}',
  '#{@starhive_cwd}',
  '#{pane_current_path}',
  '#{session_created}',
  '#{session_attached}',
  '#{pane_pid}',
].join(FIELD_SEPARATOR)

interface TmuxRunError extends Error {
  stderr?: string
  cmd?: string
  code?: number | string
}

function isNoServerError(error: unknown): boolean {
  const err = error as TmuxRunError
  const text = `${err.stderr ?? ''} ${err.message}`
  return /no server running|error connecting to|no such file or directory/i.test(text)
}

function isNotFoundError(error: unknown): boolean {
  const err = error as TmuxRunError
  const text = `${err.stderr ?? ''} ${err.message}`
  // tmux 3.4 的 has-session `-t =name` 在目标不存在时报 "no current target"。
  return /can't find session|session not found|no such session|no current target/i.test(text)
}

/** server 存活但没有会话（exit-empty off 的托管 server 属正常状态）。 */
function isNoSessionsError(error: unknown): boolean {
  const err = error as TmuxRunError
  const text = `${err.stderr ?? ''} ${err.message}`
  return /no sessions|no current session/i.test(text)
}

/** copy-mode 与剪贴板相关的 server 级选项；配色对应 Web 终端主题（背景 #1b1b1f、前景 #d9d9de）。 */
const COPY_MODE_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['mouse', 'on'],
  ['set-clipboard', 'on'],
  ['mode-style', 'bg=#3b4252,fg=#d9d9de'],
  ['copy-mode-position-format', ''],
  ['copy-mode-position-style', 'default'],
]

/**
 * server 级终端特性：为 xterm-256color 启用 24-bit RGB、Synchronized Output（DECSET 2026）
 * 与 OSC 52 剪贴板写入（clipboard），对齐 xterm.js 6 的同步重绘与剪贴板能力。
 * 使用固定槽位 [10] 保持幂等（不覆盖内置 [0..2]，重复 configure 不会无限追加）。
 */
const SERVER_TERMINAL_FEATURES: ReadonlyArray<readonly [string, string]> = [
  ['terminal-features[10]', 'xterm-256color:RGB:sync:clipboard'],
]

/** 简单命令切分：支持单/双引号，不解释转义。 */
export function splitCommand(command: string): string[] {
  const parts = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  const argv = parts.map(part => {
    const quote = part[0]
    if ((quote === '"' || quote === "'") && part.endsWith(quote)) {
      return part.slice(1, -1)
    }
    return part
  })
  if (argv.length === 0) throw new Error(`empty command: ${JSON.stringify(command)}`)
  return argv
}

function defaultSessionName(kind: SessionKind): string {
  return `${kind}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
}

function parseInteger(value: string | undefined): number | null {
  if (value === undefined || value.length === 0) return null
  const parsed = Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/** POSIX shell 单引号转义（tmux 命令仍以 argv 形式传递，这里只用于登录 shell 的 -c 串）。 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

interface LaunchCommand {
  argv: string[]
  /** 面向用户的命令描述（错误提示与日志用）。 */
  label: string
}

/**
 * tmux 管理器。所有命令都带 `-L <socket> -f /dev/null`，只触碰私有 server；
 * broker 本身不保存会话状态，以 tmux 的 user option（@starhive_kind/@starhive_cwd）为标记。
 */
export function createTmuxManager(options: TmuxManagerOptions): TmuxManager {
  const socket = options.socket
  const commands = options.commands ?? {}
  const env = options.env ?? process.env
  const logger = options.logger ?? silentLogger
  const timeoutMs = options.timeoutMs ?? 10_000
  const generateName = options.generateName ?? defaultSessionName
  const managed = options.managed === true
  const createSettleMs = Math.max(0, Math.floor(options.createSettleMs ?? 350))
  const managedBinDir = options.managedBinDir

  function notifyUnavailable(): void {
    try {
      options.onServerUnavailable?.()
    } catch (error) {
      logger.warn(`onServerUnavailable threw: ${(error as Error).message}`)
    }
  }

  /** 原始 tmux 错误只进日志（强制脱敏），不返回给 UI。 */
  function logRawFailure(context: string, error: unknown, secretValues?: readonly string[]): void {
    const err = error as TmuxRunError
    const message = redactTmuxText(typeof err.message === 'string' ? err.message : String(error), secretValues)
    const stderr =
      typeof err.stderr === 'string' ? redactTmuxText(err.stderr.trim(), secretValues) : ''
    logger.warn(
      `tmux ${context} failed: ${message}${stderr.length > 0 ? ` (stderr: ${stderr})` : ''}`,
    )
  }

  function humanizeFailure(
    context: string,
    error: unknown,
    message?: string,
    secretValues?: readonly string[],
  ): Error {
    logRawFailure(context, error, secretValues)
    return new TmuxOperationError(message)
  }

  function baseArgs(): string[] {
    // -u：强制客户端按 UTF-8 处理。macOS 的 launchd 环境没有 LANG/LC_*，tmux 3.8 会把
    // 格式串输出里的 Tab 替换成 `_`，导致会话列表整行解析失败（「终端会话创建后无法读取」）。
    // -N（tmux 3.2+）：server 不存在时不自动拉起；托管模式由 systemd/launchd 负责。
    return ['-u', '-L', socket, '-f', '/dev/null', ...(managed ? ['-N'] : [])]
  }

  function run(args: string[], secretValues?: readonly string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        'tmux',
        [...baseArgs(), ...args],
        { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env },
        (error, stdout, stderr) => {
          if (error !== null) {
            const err = error as TmuxRunError
            err.stderr = stderr
            redactTmuxError(err, secretValues)
            logger.debug(`tmux ${redactTmuxArgs(args, secretValues)} failed: ${(err.stderr ?? '').trim()}`)
            reject(err)
            return
          }
          resolve(stdout)
        },
      )
    })
  }

  function loginShell(): string {
    return env.SHELL !== undefined && env.SHELL.length > 0 ? env.SHELL : '/bin/bash'
  }

  /**
   * 会话启动命令。codex/opencode/agy（含自定义命令）经用户登录 shell 启动
   * （`$SHELL -lc 'exec …'`），以继承用户级 PATH、代理等；shell 会话保持 `$SHELL -l`。
   */
  function launchCommandFor(kind: SessionKind, agyConfigDir?: string | null): LaunchCommand {
    if (kind === 'shell') {
      if (commands.shell !== undefined) {
        return { argv: splitCommand(commands.shell), label: commands.shell }
      }
      return { argv: [loginShell(), '-l'], label: loginShell() }
    }
    const override =
      kind === 'codex'
        ? (commands.codex ?? env.STARHIVE_BROKER_CODEX_CMD ?? 'codex')
        : (commands.agy ?? env.STARHIVE_BROKER_AGY_CMD ?? 'agy')
    let parts = splitCommand(override)
    if (kind === 'agy') {
      parts = appendDefaultAgyModelArgs(parts)
    }
    if (
      kind === 'agy' &&
      agyConfigDir !== undefined &&
      agyConfigDir !== null &&
      agyConfigDir.length > 0 &&
      !parts.includes('--add-dir')
    ) {
      parts.push('--add-dir', agyConfigDir)
    }
    const command = parts.map(shellQuote).join(' ')
    const pathPrefix =
      managedBinDir !== undefined && managedBinDir.length > 0
        ? `export PATH=${shellQuote(managedBinDir)}:"$PATH"; `
        : ''
    const agyStoragePrefix =
      kind === 'agy' && isMacLaunchdEnv(env)
        ? `[ -n "\${${AGY_FORCE_FILE_STORAGE_ENV}:-}" ] || export ${AGY_FORCE_FILE_STORAGE_ENV}=1; `
        : ''
    return {
      argv: [loginShell(), '-lc', `${pathPrefix}${agyStoragePrefix}exec ${command}`],
      label: override,
    }
  }

  function parseSessionLine(line: string): SessionInfo | 'internal' | null {
    const fields = line.split(FIELD_SEPARATOR)
    const [name, kindRaw, cwdOption, panePath, createdRaw, attachedRaw, pidRaw] = fields
    if (name === undefined || name.length === 0) return null
    // agent-host 内部会话（名称前缀或 kind 标记）不向用户暴露。
    if (isInternalSessionName(name) || isInternalSessionKind(kindRaw)) return 'internal'
    const cwd = cwdOption !== undefined && cwdOption.length > 0 ? cwdOption : panePath
    if (cwd === undefined || cwd.length === 0) return null

    const kind: SessionKind =
      kindRaw !== undefined && (SESSION_KINDS as readonly string[]).includes(kindRaw)
        ? (kindRaw as SessionKind)
        : 'shell'

    const createdSeconds = parseInteger(createdRaw) ?? 0
    const attached = parseInteger(attachedRaw)
    const pid = parseInteger(pidRaw)

    return {
      name,
      kind,
      cwd,
      createdAt: new Date(createdSeconds * 1000).toISOString(),
      pid: pid !== null && pid > 0 ? pid : null,
      attachedClients: attached !== null && attached >= 0 ? attached : 0,
    }
  }

  async function list(): Promise<SessionInfo[]> {
    let stdout: string
    try {
      stdout = await run(['list-sessions', '-F', LIST_FORMAT])
    } catch (error) {
      if (isNoServerError(error)) {
        if (managed) {
          logger.warn('tmux server is not running; returning empty session list')
          notifyUnavailable()
        }
        return []
      }
      throw humanizeFailure('list-sessions', error, '读取终端会话失败，请稍后重试')
    }
    const sessions: SessionInfo[] = []
    for (const line of stdout.split('\n')) {
      if (line.length === 0) continue
      const parsed = parseSessionLine(line)
      if (parsed === 'internal') continue
      if (parsed !== null) sessions.push(parsed)
      else logger.warn(`tmux list-sessions: unparseable line ${JSON.stringify(line.slice(0, 200))}`)
    }
    return sessions
  }

  async function has(name: string): Promise<boolean> {
    try {
      await run(['has-session', '-t', `=${name}`])
      return true
    } catch (error) {
      if (isNoServerError(error)) {
        if (managed) {
          notifyUnavailable()
          throw new TmuxServerUnavailableError()
        }
        return false
      }
      if (isNotFoundError(error)) return false
      throw humanizeFailure('has-session', error, '查询终端会话失败，请稍后重试')
    }
  }

  /**
   * 私有 tmux server 的界面设置：关闭状态栏；统一开启鼠标（滚轮进入 copy-mode 翻历史，
   * 滚回底部自动退出），并让 copy-mode 不显眼——隐藏右上角位置指示，选区用与 Web 主题
   * 相近的灰蓝色（tmux 3.8 默认 mouse on 且指示器为黄底，3.4 默认 mouse off 滚轮变方向键）。
   * 用 server 级 option，已有会话与新建会话都继承；server 尚未启动时视为无需处理。
   * `-q` 让旧版 tmux 忽略不认识的选项（copy-mode-position-* 自 3.6 起才有）。
   */
  async function configure(): Promise<void> {
    try {
      await run(['set-option', '-g', 'status', 'off'])
      for (const [option, value] of COPY_MODE_OPTIONS) await run(['set-option', '-gq', option, value])
      for (const [option, value] of SERVER_TERMINAL_FEATURES) {
        await run(['set-option', '-sq', option, value])
      }
    } catch (error) {
      if (isNoServerError(error)) {
        if (managed) notifyUnavailable()
        return
      }
      throw humanizeFailure('set-option status', error, '终端配置失败，请稍后重试')
    }
  }

  async function kill(name: string): Promise<void> {
    try {
      await run(['kill-session', '-t', `=${name}`])
    } catch (error) {
      if (isNoServerError(error)) {
        if (managed) notifyUnavailable()
        throw new TmuxSessionNotFoundError(name)
      }
      if (isNotFoundError(error)) {
        throw new TmuxSessionNotFoundError(name)
      }
      throw humanizeFailure('kill-session', error, '关闭终端会话失败，请稍后重试')
    }
  }

  async function create(input: CreateSessionInput): Promise<SessionInfo> {
    const name = input.name ?? generateName(input.kind)
    if (name.length === 0) throw new Error('tmux session name must not be empty')
    if (name.includes(':') || name.includes('.')) {
      throw new Error(`invalid tmux session name (contains ':' or '.'): ${name}`)
    }

    let agyConfigDir: string | null = null
    if (input.kind === 'agy' && options.resolveAgyConfigDir !== undefined) {
      try {
        const candidate = await options.resolveAgyConfigDir()
        if (candidate !== null && candidate.length > 0) {
          const isDir = await stat(candidate).then(
            info => info.isDirectory(),
            () => false,
          )
          if (isDir) agyConfigDir = candidate
        }
      } catch {
        // 探测失败不阻塞打开终端。
      }
    }
    let engineEnv: Record<string, string> | null = null
    if (input.kind !== 'shell' && options.resolveEngineEnv !== undefined) {
      try {
        engineEnv = (await options.resolveEngineEnv(input.kind)) ?? null
      } catch {
        // 环境变量读取失败不阻塞打开终端。
      }
    }
    const launch = launchCommandFor(input.kind, agyConfigDir)
    const secretValues = collectSensitiveEnvValues(engineEnv)
    try {
      // 新建会话与 @starhive_kind/@starhive_cwd 用同一次 tmux 调用（`;` 分隔）完成，
      // 避免会话提前退出导致后续 set-option 单独失败。set-option 的 -t 不接受 `=` 前缀。
      const envArgs: string[] =
        managedBinDir !== undefined && managedBinDir.length > 0
          ? ['-e', `PATH=${managedBinDir}${env.PATH !== undefined && env.PATH.length > 0 ? `:${env.PATH}` : ''}`]
          : []
      let hasEngineEnv = false
      if (engineEnv !== null) {
        for (const [key, value] of Object.entries(engineEnv)) {
          if (key === 'PATH' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\0\r\n]/.test(value)) {
            continue
          }
          envArgs.push('-e', `${key}=${value}`)
          hasEngineEnv = true
        }
      }
      const createCmds: string[][] = [
        ['new-session', '-d', '-s', name, '-c', input.cwd, ...envArgs, ...launch.argv],
        ['set-option', '-t', name, '@starhive_kind', input.kind],
        ['set-option', '-t', name, '@starhive_cwd', input.cwd],
      ]
      const canUseStdinScript =
        hasEngineEnv && createCmds.every(cmd => cmd.every(arg => !/[\0\r\n]/.test(arg)))
      if (canUseStdinScript) {
        await execTmuxScript(createCmds, {
          baseArgs: baseArgs(),
          managed,
          env,
          timeoutMs,
          secretValues,
          onDebugFailure: (summary, stderr) => logger.debug(`tmux ${summary} failed: ${stderr}`),
        })
      } else {
        await run([...createCmds[0]!, ';', ...createCmds[1]!, ';', ...createCmds[2]!], secretValues)
      }
    } catch (error) {
      if (isNoServerError(error)) {
        notifyUnavailable()
        throw new TmuxServerUnavailableError()
      }
      // 命令不存在/登录环境不完整时会话可能在 set-option 执行前就退出。
      if (isNotFoundError(error)) {
        logRawFailure(`create ${name}`, error, secretValues)
        throw new TmuxSessionExitedError(input.kind, launch.label)
      }
      throw humanizeFailure(
        `create ${name}`,
        error,
        `创建 ${input.kind} 会话失败，请稍后重试`,
        secretValues,
      )
    }

    try {
      await configure()
    } catch (error) {
      try {
        await run(['kill-session', '-t', `=${name}`])
      } catch {
        // create 已失败，清理失败不覆盖原始错误。
      }
      throw error
    }

    // 给会话一点启动时间，确认命令没有立即退出（例如设备上未安装）。
    await delay(createSettleMs)
    if (!(await has(name))) {
      logger.warn(
        `tmux session exited immediately: ${name} kind=${input.kind} command=${launch.label}`,
      )
      throw new TmuxSessionExitedError(input.kind, launch.label)
    }

    const created = (await list()).find(session => session.name === name)
    if (created === undefined) {
      if (!(await has(name))) {
        throw new TmuxSessionExitedError(input.kind, launch.label)
      }
      throw new TmuxOperationError('终端会话创建后无法读取，请稍后重试')
    }
    logger.debug(`tmux session created: ${name} kind=${input.kind} cwd=${input.cwd}`)
    return created
  }

  function attachArgs(session: string): string[] {
    return [...baseArgs(), 'attach', '-t', `=${session}`]
  }

  /**
   * 内部会话（agent-host）：命令由调用方以 argv 给出，这里经登录 shell
   * `exec <quoted argv>` 启动（继承用户级 PATH/代理），并写 `@starhive_kind=agent-host`。
   * 绝不进入 session.list；调用方负责传唯一的 `chat-<chatId>` 名称。
   */
  async function createInternal(input: CreateInternalSessionInput): Promise<void> {
    const name = input.name
    if (name.length === 0) throw new Error('tmux session name must not be empty')
    if (name.includes(':') || name.includes('.')) {
      throw new Error(`invalid tmux session name (contains ':' or '.'): ${name}`)
    }
    const kind = input.kind ?? INTERNAL_SESSION_KIND
    const command = input.command.map(shellQuote).join(' ')
    const envArgs = env.STARHIVE_SUPERVISOR ? ['-e', `STARHIVE_SUPERVISOR=${env.STARHIVE_SUPERVISOR}`] : []
    for (const [key, value] of Object.entries(input.env ?? {})) {
      if (key !== 'STARHIVE_SUPERVISOR' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !/[\0\r\n]/.test(value)) {
        envArgs.push('-e', `${key}=${value}`)
      }
    }
    try {
      await run([
        'new-session', '-d', '-s', name, '-c', input.cwd, ...envArgs,
        loginShell(), '-lc', `exec ${command}`, ';',
        'set-option', '-t', name, '@starhive_kind', kind, ';',
        'set-option', '-t', name, '@starhive_cwd', input.cwd,
      ])
    } catch (error) {
      if (isNoServerError(error)) {
        notifyUnavailable()
        throw new TmuxServerUnavailableError()
      }
      if (isNotFoundError(error)) {
        logRawFailure(`createInternal ${name}`, error)
        throw new TmuxOperationError('对话服务启动后立即退出，请稍后重试')
      }
      throw humanizeFailure(`createInternal ${name}`, error, '启动对话服务失败，请稍后重试')
    }
    await configure()
    await delay(createSettleMs)
    if (!(await has(name))) {
      logger.warn(`tmux internal session exited immediately: ${name} command=${command}`)
      throw new TmuxOperationError('对话服务启动后立即退出，请稍后重试')
    }
  }

  /**
   * 探测私有 server 是否存活。命令本身带 `-N`（托管模式），不会顺带拉起 server；
   * server 存活但没有会话时仍视为可用。
   */
  async function hasServer(): Promise<boolean> {
    try {
      await run(['list-sessions'])
      return true
    } catch (error) {
      if (isNoServerError(error)) return false
      if (isNoSessionsError(error)) return true
      throw humanizeFailure('list-sessions (probe)', error, '终端服务探测失败，请稍后重试')
    }
  }

  return { create, createInternal, list, kill, has, configure, attachArgs, hasServer }
}
