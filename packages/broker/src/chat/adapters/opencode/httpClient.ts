import { request as httpRequest } from 'node:http'

import { AdapterConfirmError } from '../../contracts.js'
import { redactSecrets } from '../shared/redactor.js'
import {
  OpencodeRequestError,
  OpencodeStartError,
  SERVER_USERNAME,
  describe,
} from './types.js'

export interface OpencodeHttpResponse {
  status: number
  body: string
}

export class OpencodeHttpClient {
  private _port = 0
  private serverPassword = ''
  private cwd = ''
  private secrets: string[] = []

  get port(): number {
    return this._port
  }

  configure(options: {
    port?: number
    serverPassword?: string
    cwd?: string
    secrets?: string[]
  }): void {
    if (options.port !== undefined) this._port = options.port
    if (options.serverPassword !== undefined) this.serverPassword = options.serverPassword
    if (options.cwd !== undefined) this.cwd = options.cwd
    if (options.secrets !== undefined) this.secrets = options.secrets
  }

  authHeaders(): Record<string, string> {
    const token = Buffer.from(`${SERVER_USERNAME}:${this.serverPassword}`, 'utf8').toString('base64')
    return {
      authorization: `Basic ${token}`,
      'x-opencode-directory': this.cwd,
    }
  }

  request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<OpencodeHttpResponse> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      // 连接建立（或请求写完）之后出错算「可能已送达」，否则算「确定未发出」。
      let sent = false
      let settled = false
      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        if (error instanceof OpencodeRequestError) reject(error)
        else reject(new OpencodeRequestError(describe(error), sent))
      }
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: this._port,
          method,
          path,
          headers: {
            ...this.authHeaders(),
            ...(payload !== undefined
              ? {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }
              : {}),
          },
        },
        response => {
          sent = true
          const chunks: Buffer[] = []
          response.on('data', chunk =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
          )
          response.on('end', () => {
            if (settled) return
            settled = true
            resolve({
              status: response.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            })
          })
          response.on('error', fail)
        },
      )
      request.once('socket', socket => {
        if (socket.connecting) {
          socket.once('connect', () => {
            sent = true
          })
        } else {
          sent = true
        }
      })
      request.once('finish', () => {
        sent = true
      })
      request.setTimeout(30_000, () => request.destroy(new Error('OpenCode 请求超时')))
      request.on('error', fail)
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }

  parseJson(body: string): unknown {
    if (body.length === 0) return null
    try {
      return JSON.parse(body)
    } catch {
      return null
    }
  }

  /** 读取只读目录端点；失败一律返回 undefined（目录缺项不阻断对话）。 */
  async getJson(path: string): Promise<unknown> {
    try {
      const response = await this.request('GET', path)
      if (response.status < 200 || response.status >= 300) return undefined
      return this.parseJson(response.body)
    } catch {
      return undefined
    }
  }

  confirmError(error: unknown): AdapterConfirmError {
    if (error instanceof AdapterConfirmError) return error
    const message = this.redactText(describe(error))
    if (error instanceof OpencodeRequestError && !error.sent) {
      // 连接在发送前就被拒：确定未发出，host 会恢复 pending 供用户重试。
      return new AdapterConfirmError('not-sent', message)
    }
    return new AdapterConfirmError('unknown', message)
  }

  redactText(text: string): string {
    return redactSecrets(text, this.secrets)
  }

  redactError(error: unknown): Error {
    if (error instanceof OpencodeStartError) {
      const message = this.redactText(error.message)
      if (message === error.message) return error
      return new OpencodeStartError(error.kind, message)
    }
    if (error instanceof Error) {
      const message = this.redactText(error.message)
      if (message === error.message) return error
      return new Error(message)
    }
    return new Error(this.redactText(String(error)))
  }
}
