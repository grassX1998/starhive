import type { Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

import { REQUEST_TIMEOUT_MS, isRecord } from './helpers.js'

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

export interface CodexRpcCallbacks {
  onServerRequest(id: string | number, method: string, params: unknown): void
  onNotification(method: string, params: unknown): void
  redact(text: string): string
}

/**
 * Codex app-server 的行分隔 JSON-RPC 传输层。
 * 负责 stdout 行切分、请求/响应匹配与超时清理，以及安全写入 stdin。
 */
export class CodexRpcTransport {
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private stdoutBuffer = ''
  private nextRequestId = 0
  private stdin: Writable | null = null

  constructor(private readonly callbacks: CodexRpcCallbacks) {}

  attach(stdin: Writable): void {
    this.stdin = stdin
  }

  detach(): void {
    this.stdin = null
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

  request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.stdin === null) {
      return Promise.reject(new Error(`codex engine is not running (${method})`))
    }
    const id = ++this.nextRequestId
    const key = String(id)
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(key)
        reject(new Error(this.callbacks.redact(`codex ${method} 超时`)))
      }, timeoutMs)
      this.pendingRequests.set(key, { resolve, reject, timer })
      if (!this.writeLine({ id, method, params })) {
        clearTimeout(timer)
        this.pendingRequests.delete(key)
        reject(new Error(`codex ${method} 写入失败`))
      }
    })
  }

  notify(method: string, params: unknown): void {
    this.writeLine({ method, params })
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

  rejectAll(error: Error): void {
    for (const [key, pending] of this.pendingRequests) {
      this.pendingRequests.delete(key)
      clearTimeout(pending.timer)
      pending.reject(error)
    }
  }

  private handleLine(line: string): void {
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
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) {
        this.callbacks.onServerRequest(
          message.id as string | number,
          message.method,
          message.params,
        )
      } else {
        this.callbacks.onNotification(message.method, message.params)
      }
      return
    }
    if (message.id !== undefined) this.handleResponse(message)
  }

  private handleResponse(message: Record<string, unknown>): void {
    const key = String(message.id)
    const pending = this.pendingRequests.get(key)
    if (pending === undefined) return
    this.pendingRequests.delete(key)
    clearTimeout(pending.timer)
    const error = message.error
    if (isRecord(error)) {
      const code = typeof error.code === 'number' ? error.code : 'error'
      const text = typeof error.message === 'string' ? error.message : 'unknown error'
      pending.reject(new Error(this.callbacks.redact(`codex JSON-RPC ${code}: ${text}`)))
      return
    }
    pending.resolve(message.result)
  }
}
