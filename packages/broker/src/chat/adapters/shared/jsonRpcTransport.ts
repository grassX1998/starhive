import type { Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

import { isRecord } from './parse.js'

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout | null
}

export interface NdjsonRpcHandlers {
  onServerRequest(id: string | number, method: string, params: unknown): void
  onNotification(method: string, params: unknown): void
  redact(text: string): string
}

export interface NdjsonRpcTransportOptions {
  engineLabel: string
  defaultTimeoutMs?: number
  /** 为 `'2.0'` 时在请求与通知帧中附加 `jsonrpc: '2.0'`。 */
  jsonRpcVersion?: '2.0'
}

/**
 * 行分隔 JSON-RPC（NDJSON）stdio 传输层。
 * 负责 stdout 按行分帧、请求/响应匹配与超时清理，以及安全写入 stdin。
 * 由 Codex app-server 与 Agy ACP 共用。
 */
export class NdjsonRpcTransport {
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private stdoutBuffer = ''
  private nextRequestId = 0
  private stdin: Writable | null = null
  private closed = false
  private readonly engineLabel: string
  private readonly defaultTimeoutMs: number
  private readonly jsonRpcVersion: '2.0' | undefined

  constructor(
    private readonly handlers: NdjsonRpcHandlers,
    options: NdjsonRpcTransportOptions,
  ) {
    this.engineLabel = options.engineLabel
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000
    this.jsonRpcVersion = options.jsonRpcVersion
  }

  attach(stdin: Writable): void {
    this.stdin = stdin
    this.closed = false
  }

  detach(): void {
    this.stdin = null
  }

  markClosed(): void {
    this.closed = true
  }

  onStdout(chunk: Buffer): void {
    this.stdoutBuffer += this.stdoutDecoder.write(chunk)
    for (;;) {
      const index = this.stdoutBuffer.indexOf('\n')
      if (index < 0) break
      const line = this.stdoutBuffer.slice(0, index)
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1)
      this.handleLine(line)
    }
  }

  flushStdout(): void {
    const rest = `${this.stdoutBuffer}${this.stdoutDecoder.end()}`
    this.stdoutBuffer = ''
    if (rest.trim().length > 0) this.handleLine(rest)
  }

  handleLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let message: unknown
    try {
      message = JSON.parse(trimmed)
    } catch {
      // 非 JSON 行（引擎调试输出）丢弃；不把原始内容写入事件，避免泄露密钥。
      return
    }
    if (!isRecord(message)) return
    const id = message.id
    const hasId = typeof id === 'string' || typeof id === 'number'
    if (typeof message.method === 'string') {
      if (hasId) this.handlers.onServerRequest(id, message.method, message.params)
      else this.handlers.onNotification(message.method, message.params)
      return
    }
    if (hasId) this.handleResponse(String(id), message)
  }

  request(
    method: string,
    params: unknown,
    options?: { timeoutMs?: number | null; running?: boolean },
  ): Promise<unknown> {
    if (this.stdin === null || this.closed || options?.running === false) {
      return Promise.reject(new Error(`${this.engineLabel} engine is not running (${method})`))
    }
    const timeoutMs = options?.timeoutMs !== undefined ? options.timeoutMs : this.defaultTimeoutMs
    const { id, result } = this.register(method, timeoutMs)
    const frame =
      this.jsonRpcVersion !== undefined
        ? { jsonrpc: this.jsonRpcVersion, id, method, params }
        : { id, method, params }
    if (!this.writeLine(frame)) {
      this.unregister(id)
      return Promise.reject(new Error(`${this.engineLabel} ${method} 写入失败`))
    }
    return result
  }

  async requestDelivered(
    method: string,
    params: unknown,
    options?: { timeoutMs?: number | null; running?: boolean },
  ): Promise<{ result: Promise<unknown> }> {
    if (this.stdin === null || this.closed || options?.running === false) {
      throw new Error(`${this.engineLabel} engine is not running (${method})`)
    }
    const timeoutMs = options?.timeoutMs !== undefined ? options.timeoutMs : null
    const { id, result } = this.register(method, timeoutMs)
    result.catch(() => undefined)
    const frame =
      this.jsonRpcVersion !== undefined
        ? { jsonrpc: this.jsonRpcVersion, id, method, params }
        : { id, method, params }
    try {
      await this.writeLineAwait(frame)
    } catch (error) {
      this.unregister(id)
      throw new Error(`${this.engineLabel} ${method} 写入失败：${(error as Error).message}`)
    }
    return { result }
  }

  notify(method: string, params: unknown): void {
    const frame =
      this.jsonRpcVersion !== undefined
        ? { jsonrpc: this.jsonRpcVersion, method, params }
        : { method, params }
    this.writeLine(frame)
  }

  writeLine(message: unknown): boolean {
    const stdin = this.stdin
    if (stdin === null || stdin.destroyed || !stdin.writable) return false
    try {
      stdin.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  writeLineAwait(message: unknown): Promise<void> {
    const stdin = this.stdin
    if (this.closed || stdin === null || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new Error(`${this.engineLabel} adapter stdin is not writable`))
    }
    return new Promise<void>((resolve, reject) => {
      try {
        stdin.write(`${JSON.stringify(message)}\n`, error => {
          if (error) reject(error)
          else resolve()
        })
      } catch (error) {
        reject(error as Error)
      }
    })
  }

  rejectAll(error: Error): void {
    for (const [key, pending] of this.pendingRequests) {
      this.pendingRequests.delete(key)
      if (pending.timer !== null) clearTimeout(pending.timer)
      pending.reject(error)
    }
  }

  private handleResponse(key: string, message: Record<string, unknown>): void {
    const pending = this.pendingRequests.get(key)
    if (pending === undefined) return
    this.pendingRequests.delete(key)
    if (pending.timer !== null) clearTimeout(pending.timer)
    const error = message.error
    if (isRecord(error)) {
      const code = typeof error.code === 'number' ? error.code : 'error'
      const text = typeof error.message === 'string' ? error.message : 'unknown error'
      pending.reject(new Error(this.handlers.redact(`${this.engineLabel} JSON-RPC ${code}: ${text}`)))
      return
    }
    pending.resolve(message.result)
  }

  private register(
    method: string,
    timeoutMs: number | null,
  ): { id: number; result: Promise<unknown> } {
    const id = ++this.nextRequestId
    const key = String(id)
    const result = new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              this.pendingRequests.delete(key)
              reject(new Error(this.handlers.redact(`${this.engineLabel} ${method} 超时`)))
            }, timeoutMs)
      this.pendingRequests.set(key, { resolve, reject, timer })
    })
    return { id, result }
  }

  private unregister(id: number): void {
    const pending = this.pendingRequests.get(String(id))
    if (pending === undefined) return
    this.pendingRequests.delete(String(id))
    if (pending.timer !== null) clearTimeout(pending.timer)
  }
}
