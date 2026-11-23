import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

import { REQUEST_TIMEOUT_MS, isRecord } from './helpers.js'

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout | null
}

export interface AgyRpcHandlers {
  onServerRequest: (id: string | number, method: string, params: unknown) => void
  onNotification: (method: string, params: unknown) => void
  redact: (text: string) => string
}

/** ACP stdio JSON-RPC 2.0 按行分帧与请求-响应跟踪传输层。 */
export class AgyRpcTransport {
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private stdoutBuffer = ''
  private nextRequestId = 0
  private child: ChildProcessWithoutNullStreams | null = null
  private closed = false

  constructor(private readonly handlers: AgyRpcHandlers) {}

  attach(child: ChildProcessWithoutNullStreams): void {
    this.child = child
    this.closed = false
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

  request(method: string, params: unknown, running: boolean): Promise<unknown> {
    if (this.child === null || this.closed || !running) {
      return Promise.reject(new Error(`agy engine is not running (${method})`))
    }
    const { id, result } = this.register(method, REQUEST_TIMEOUT_MS)
    if (!this.writeLine({ jsonrpc: '2.0', id, method, params })) {
      this.unregister(id)
      return Promise.reject(new Error(`agy ${method} 写入失败`))
    }
    return result
  }

  async requestDelivered(
    method: string,
    params: unknown,
    running: boolean,
  ): Promise<{ result: Promise<unknown> }> {
    if (this.child === null || this.closed || !running) {
      throw new Error(`agy engine is not running (${method})`)
    }
    const { id, result } = this.register(method, null)
    result.catch(() => undefined)
    try {
      await this.writeLineAwait({ jsonrpc: '2.0', id, method, params })
    } catch (error) {
      this.unregister(id)
      throw new Error(`agy ${method} 写入失败：${(error as Error).message}`)
    }
    return { result }
  }

  writeLine(message: unknown): boolean {
    const stdin = this.child?.stdin
    if (stdin === undefined || stdin === null || stdin.destroyed || !stdin.writable) return false
    try {
      stdin.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  writeLineAwait(message: unknown): Promise<void> {
    const stdin = this.child?.stdin
    if (this.closed || stdin === undefined || stdin === null || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new Error('agy adapter stdin is not writable'))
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

  rejectAllRequests(error: Error): void {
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
      pending.reject(new Error(this.handlers.redact(`agy JSON-RPC ${code}: ${text}`)))
      return
    }
    pending.resolve(message.result)
  }

  private register(method: string, timeoutMs: number | null): { id: number; result: Promise<unknown> } {
    const id = ++this.nextRequestId
    const key = String(id)
    const result = new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              this.pendingRequests.delete(key)
              reject(new Error(this.handlers.redact(`agy ${method} 超时`)))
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
