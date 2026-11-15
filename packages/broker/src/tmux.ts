import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'

import { SESSION_KINDS, type SessionInfo, type SessionKind } from '@starhive/protocol'

import { silentLogger, type Logger } from './log.js'

/** tmux 会话不存在（list/kill/has 的调用方可映射成 NOT_FOUND）。 */
export class TmuxSessionNotFoundError extends Error {
  constructor(name: string) {
    super(`tmux session not found: ${name}`)
    this.name = 'TmuxSessionNotFoundError'
  }
}

/** 托管模式下 tmux server 未运行（systemd 负责拉起）；对用户给可读恢复提示。 */
export class TmuxServerUnavailableError extends Error {
  constructor() {
    super('终端服务未运行，正在恢复')
    this.name = 'TmuxServerUnavailableError'
  }
}

/** kind → 启动命令；shell 缺省为 `$SHELL -l`，codex/claude 缺省为同名命令。 */
export interface TmuxCommands {
  shell?: string
  codex?: string
  claude?: string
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
}

export interface CreateSessionInput {
  kind: SessionKind
  cwd: string
  name?: string
}

export interface TmuxManager {
  create(input: CreateSessionInput): Promise<SessionInfo>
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
  return /can't find session|session not found|no such session/i.test(text)
}

/** server 存活但没有会话（exit-empty off 的托管 server 属正常状态）。 */
function isNoSessionsError(error: unknown): boolean {
  const err = error as TmuxRunError
  const text = `${err.stderr ?? ''} ${err.message}`
  return /no sessions|no current session/i.test(text)
}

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

  function notifyUnavailable(): void {
    try {
      options.onServerUnavailable?.()
    } catch (error) {
      logger.warn(`onServerUnavailable threw: ${(error as Error).message}`)
    }
  }

  function baseArgs(): string[] {
    // -N（tmux 3.2+）：server 不存在时不自动拉起；托管模式由 systemd 负责。
    return ['-L', socket, '-f', '/dev/null', ...(managed ? ['-N'] : [])]
  }

  function run(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        'tmux',
        [...baseArgs(), ...args],
        { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env },
        (error, stdout, stderr) => {
          if (error !== null) {
            const err = error as TmuxRunError
            err.stderr = stderr
            logger.debug(`tmux ${args.join(' ')} failed: ${stderr.trim()}`)
            reject(err)
            return
          }
          resolve(stdout)
        },
      )
    })
  }

  function commandFor(kind: SessionKind): string[] {
    if (kind === 'shell') {
      if (commands.shell !== undefined) return splitCommand(commands.shell)
      const shell = env.SHELL ?? 'bash'
      return [shell, '-l']
    }
    const override =
      kind === 'codex'
        ? (commands.codex ?? env.STARHIVE_BROKER_CODEX_CMD ?? 'codex')
        : (commands.claude ?? env.STARHIVE_BROKER_CLAUDE_CMD ?? 'claude')
    return splitCommand(override)
  }

  function parseSessionLine(line: string): SessionInfo | null {
    const fields = line.split(FIELD_SEPARATOR)
    const [name, kindRaw, cwdOption, panePath, createdRaw, attachedRaw, pidRaw] = fields
    if (name === undefined || name.length === 0) return null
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
      throw error
    }
    const sessions: SessionInfo[] = []
    for (const line of stdout.split('\n')) {
      if (line.length === 0) continue
      const parsed = parseSessionLine(line)
      if (parsed !== null) sessions.push(parsed)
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
      throw error
    }
  }

  /**
   * 关闭私有 tmux server 的状态栏。用 server 级 option，已有会话与新建会话都继承；
   * server 尚未启动时视为无需处理。
   */
  async function configure(): Promise<void> {
    try {
      await run(['set-option', '-g', 'status', 'off'])
    } catch (error) {
      if (isNoServerError(error)) {
        if (managed) notifyUnavailable()
        return
      }
      throw error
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
      throw error
    }
  }

  async function create(input: CreateSessionInput): Promise<SessionInfo> {
    const name = input.name ?? generateName(input.kind)
    if (name.length === 0) throw new Error('tmux session name must not be empty')
    if (name.includes(':') || name.includes('.')) {
      throw new Error(`invalid tmux session name (contains ':' or '.'): ${name}`)
    }

    const argv = commandFor(input.kind)
    try {
      await run(['new-session', '-d', '-s', name, '-c', input.cwd, ...argv])
    } catch (error) {
      if (isNoServerError(error)) {
        notifyUnavailable()
        throw new TmuxServerUnavailableError()
      }
      throw error
    }

    try {
      await configure()
      // set-option 的 -t 不接受 `=` 前缀（tmux 3.4 实测），刚创建的会话名精确匹配。
      await run(['set-option', '-t', name, '@starhive_kind', input.kind])
      await run(['set-option', '-t', name, '@starhive_cwd', input.cwd])
    } catch (error) {
      try {
        await run(['kill-session', '-t', `=${name}`])
      } catch {
        // create 已失败，清理失败不覆盖原始错误。
      }
      throw error
    }

    const created = (await list()).find(session => session.name === name)
    if (created === undefined) {
      throw new Error(`tmux session disappeared after create: ${name}`)
    }
    logger.debug(`tmux session created: ${name} kind=${input.kind} cwd=${input.cwd}`)
    return created
  }

  function attachArgs(session: string): string[] {
    return [...baseArgs(), 'attach', '-t', `=${session}`]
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
      throw error
    }
  }

  return { create, list, kill, has, configure, attachArgs, hasServer }
}
