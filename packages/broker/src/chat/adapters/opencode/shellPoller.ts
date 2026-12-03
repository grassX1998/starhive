import { MAX_CHAT_TEXT_CHARS } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import {
  MAX_SUMMARY_CHARS,
  isRecord,
  nonNegativeIntField,
  numberField,
  stringField,
  truncate,
} from './helpers.js'
import type { OpencodeHttpClient } from './httpClient.js'
import {
  SHELL_OUTPUT_FAST_MS,
  SHELL_OUTPUT_LIMIT_BYTES,
  SHELL_OUTPUT_MAX_BYTES,
  SHELL_OUTPUT_POLL_MS,
  type ExplicitShell,
  type ShellPoll,
} from './types.js'

export interface OpencodeShellPollerContext {
  http: OpencodeHttpClient
  isClosing: () => boolean
  emit: (event: AdapterEvent) => void
}

/** shell 实时输出（按字节 cursor 增量读取）与显式 `!cmd` 会话管理。 */
export class OpencodeShellPoller {
  private readonly shellPolls = new Map<string, ShellPoll>()
  /** 显式 shell（`!cmd`）的 shellID → 合成 tool 呈现。 */
  private readonly explicitShells = new Map<string, ExplicitShell>()
  private readonly pendingShellCommands: string[] = []

  constructor(private readonly ctx: OpencodeShellPollerContext) {}

  async sendShell(sessionId: string, command: string): Promise<void> {
    this.pendingShellCommands.push(command)
    if (this.pendingShellCommands.length > 64) this.pendingShellCommands.shift()
    let response: { status: number; body: string }
    try {
      response = await this.ctx.http.request(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/shell`,
        { command },
      )
    } catch (error) {
      this.removePendingShell(command)
      throw this.ctx.http.redactError(error)
    }
    if (response.status < 200 || response.status >= 300) {
      this.removePendingShell(command)
      throw new Error(`opencode shell failed with HTTP ${response.status}`)
    }
  }

  private removePendingShell(command: string): void {
    const index = this.pendingShellCommands.indexOf(command)
    if (index >= 0) this.pendingShellCommands.splice(index, 1)
  }

  startShellPoll(toolId: string, shellID: string): void {
    if (this.ctx.isClosing() || this.shellPolls.has(toolId)) return
    const poll: ShellPoll = { shellID, cursor: 0, timer: null, stopped: false, outputText: '' }
    this.shellPolls.set(toolId, poll)
    this.scheduleShellPoll(toolId, 0)
  }

  private scheduleShellPoll(toolId: string, delayMs: number): void {
    const poll = this.shellPolls.get(toolId)
    if (poll === undefined || poll.stopped || this.ctx.isClosing()) return
    if (poll.timer !== null) clearTimeout(poll.timer)
    poll.timer = setTimeout(() => {
      poll.timer = null
      void this.pollShell(toolId)
    }, delayMs)
    poll.timer.unref()
  }

  private async fetchShellOutputChunk(
    toolId: string,
    poll: ShellPoll,
    ignoreStopped = false,
  ): Promise<'more' | 'idle' | 'stop'> {
    if ((!ignoreStopped && poll.stopped) || this.ctx.isClosing()) return 'stop'
    let response: { status: number; body: string }
    try {
      response = await this.ctx.http.request(
        'GET',
        `/api/shell/${encodeURIComponent(poll.shellID)}/output?cursor=${poll.cursor}&limit=${SHELL_OUTPUT_LIMIT_BYTES}`,
      )
    } catch {
      return 'stop'
    }
    if ((!ignoreStopped && poll.stopped) || this.ctx.isClosing()) return 'stop'
    if (response.status < 200 || response.status >= 300) return 'stop'
    const parsed = this.ctx.http.parseJson(response.body)
    const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null
    if (data === null) return 'stop'
    const output = stringField(data.output) ?? ''
    const serverCursor = numberField(data.cursor)
    const nextCursor =
      serverCursor !== undefined
        ? Math.trunc(serverCursor)
        : poll.cursor + Buffer.byteLength(output, 'utf8')
    if (output.length > 0) {
      if (nextCursor <= poll.cursor) {
        // cursor 没有前进：不再重复发送相同字节。
        return 'stop'
      }
      const text = output.slice(0, MAX_CHAT_TEXT_CHARS)
      poll.cursor = nextCursor
      poll.outputText = `${poll.outputText}${text}`.slice(0, MAX_CHAT_TEXT_CHARS)
      this.ctx.emit({ type: 'tool_output', id: toolId, cursor: nextCursor, text })
    } else if (serverCursor !== undefined && nextCursor > poll.cursor) {
      poll.cursor = nextCursor
    }
    if (poll.cursor >= SHELL_OUTPUT_MAX_BYTES) return 'stop'
    return data.truncated === true ? 'more' : 'idle'
  }

  private async pollShell(toolId: string): Promise<void> {
    const poll = this.shellPolls.get(toolId)
    if (poll === undefined || poll.stopped || this.ctx.isClosing()) return
    const state = await this.fetchShellOutputChunk(toolId, poll)
    if (poll.stopped || this.ctx.isClosing()) return
    if (state === 'stop') {
      this.stopShellPoll(toolId)
      return
    }
    this.scheduleShellPoll(toolId, state === 'more' ? SHELL_OUTPUT_FAST_MS : SHELL_OUTPUT_POLL_MS)
  }

  stopShellPoll(toolId: string): void {
    const poll = this.shellPolls.get(toolId)
    if (poll === undefined) return
    poll.stopped = true
    if (poll.timer !== null) clearTimeout(poll.timer)
    poll.timer = null
    this.shellPolls.delete(toolId)
  }

  private stopShellPollForShell(shellID: string): void {
    for (const [toolId, poll] of this.shellPolls) {
      if (poll.shellID === shellID) this.stopShellPoll(toolId)
    }
  }

  stopAll(): void {
    for (const toolId of [...this.shellPolls.keys()]) this.stopShellPoll(toolId)
  }

  hasExplicitShell(toolId: string): boolean {
    for (const explicit of this.explicitShells.values()) {
      if (explicit.toolId === toolId) return true
    }
    return false
  }

  hasActiveShell(toolId: string): boolean {
    return this.hasExplicitShell(toolId)
  }

  markShellStopped(toolId: string, output = '后台任务已停止'): boolean {
    this.stopShellPoll(toolId)
    let matched = false
    for (const [shellId, explicit] of [...this.explicitShells]) {
      if (explicit.toolId !== toolId) continue
      matched = true
      this.explicitShells.delete(shellId)
      this.ctx.emit({
        type: 'tool_call',
        id: explicit.toolId,
        name: 'shell',
        status: 'failed',
        summary: truncate(`运行命令 ${explicit.command}`, MAX_SUMMARY_CHARS),
        output,
        kind: 'shell',
        detail: { command: explicit.command.slice(0, MAX_CHAT_TEXT_CHARS) },
        durationMs: Math.max(0, Date.now() - explicit.startedAt),
      })
    }
    return matched
  }

  failAllExplicitShells(output: string): void {
    for (const explicit of [...this.explicitShells.values()]) {
      this.markShellStopped(explicit.toolId, output)
    }
  }

  clear(): void {
    this.explicitShells.clear()
    this.pendingShellCommands.length = 0
    this.stopAll()
  }

  /** `payload.shell` 的原生开始事件：用合成 tool id 呈现并开始字节 cursor 轮询。 */
  handleExplicitShellStarted(data: Record<string, unknown>): void {
    const shell = isRecord(data.shell) ? data.shell : data
    const shellID = stringField(shell.id)
    const command = stringField(shell.command)
    if (shellID === undefined || command === undefined) return
    const index = this.pendingShellCommands.indexOf(command)
    if (index < 0) return
    this.pendingShellCommands.splice(index, 1)
    const toolId = `shell-${shellID}`
    this.explicitShells.set(shellID, { toolId, command, startedAt: Date.now() })
    this.ctx.emit({
      type: 'tool_call',
      id: toolId,
      name: 'shell',
      status: 'running',
      summary: truncate(`运行命令 ${command}`, MAX_SUMMARY_CHARS),
      input: truncate(JSON.stringify({ command }), MAX_CHAT_TEXT_CHARS),
      kind: 'shell',
      detail: { command: command.slice(0, MAX_CHAT_TEXT_CHARS) },
    })
    this.startShellPoll(toolId, shellID)
  }

  handleShellEnded(data: Record<string, unknown>): void {
    const shell = isRecord(data.shell) ? data.shell : data
    const shellID = stringField(shell.id)
    if (shellID === undefined) return
    const explicit = this.explicitShells.get(shellID)
    const poll = explicit !== undefined ? this.shellPolls.get(explicit.toolId) : undefined
    this.stopShellPollForShell(shellID)
    if (explicit === undefined) return
    this.explicitShells.delete(shellID)
    const exit = nonNegativeIntField(shell.exit)
    const command = stringField(shell.command) ?? explicit.command
    void this.finishExplicitShell(explicit, poll, command, exit)
  }

  /**
   * 显式 shell 秒退时，`session.shell.ended` 可能早于首次轮询返回；
   * 结束前从当前 cursor 做最终补拉，避免短命令丢失输出。
   */
  private async finishExplicitShell(
    explicit: ExplicitShell,
    poll: ShellPoll | undefined,
    command: string,
    exit: number | undefined,
  ): Promise<void> {
    const finalPoll = poll ?? {
      shellID: explicit.toolId.slice('shell-'.length),
      cursor: 0,
      timer: null,
      stopped: true,
      outputText: '',
    }
    for (let round = 0; round < 4; round += 1) {
      if (this.ctx.isClosing()) return
      const state = await this.fetchShellOutputChunk(explicit.toolId, finalPoll, true)
      if (state !== 'more') break
    }
    if (this.ctx.isClosing()) return
    const output = finalPoll.outputText
    this.ctx.emit({
      type: 'tool_call',
      id: explicit.toolId,
      name: 'shell',
      status: exit === undefined || exit === 0 ? 'succeeded' : 'failed',
      summary: truncate(`运行命令 ${command}`, MAX_SUMMARY_CHARS),
      ...(output.length > 0 ? { output } : {}),
      kind: 'shell',
      detail: {
        command: command.slice(0, MAX_CHAT_TEXT_CHARS),
        ...(exit !== undefined ? { exitCode: exit } : {}),
      },
      durationMs: Math.max(0, Date.now() - explicit.startedAt),
    })
  }
}
