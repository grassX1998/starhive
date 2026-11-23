import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'

import { MAX_CHAT_TEXT_CHARS } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { delay, extractSessionMessages, isRecord, stringField } from './helpers.js'
import type { OpencodeHttpClient } from './httpClient.js'
import type { OpencodeInteractionManager } from './interactions.js'
import { API_PREFIX, type ActiveTurn } from './types.js'

export interface OpencodeSseContext {
  http: OpencodeHttpClient
  interactions: OpencodeInteractionManager
  isClosing: () => boolean
  isChildExited: () => boolean
  getSessionId: () => string | null
  getActiveTurn: () => ActiveTurn | null
  finishTurn: (state: 'completed' | 'interrupted' | 'failed') => void
  failNetwork: (message: string) => void
  onEvent: (raw: unknown) => void
  emit: (event: AdapterEvent) => void
}

/** OpenCode `/api/event` SSE 流、断线重连对账与用户消息锚点同步。 */
export class OpencodeSseController {
  private sseReq: ClientRequest | null = null
  private sseRes: IncomingMessage | null = null
  private reconcilingSse = false
  private reconnectingSse = false
  private bufferedSseEvents: unknown[] = []
  private readonly anchoredUserMessageIds = new Set<string>()

  constructor(private readonly ctx: OpencodeSseContext) {}

  async openEventStream(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: this.ctx.http.port,
          method: 'GET',
          path: `${API_PREFIX}/event`,
          headers: {
            ...this.ctx.http.authHeaders(),
            accept: 'text/event-stream',
          },
        },
        response => {
          this.sseRes = response
          if (response.statusCode !== 200) {
            response.resume()
            reject(new Error(`OpenCode 事件流连接失败（HTTP ${response.statusCode ?? 0}）`))
            return
          }
          response.setEncoding('utf8')
          let buffer = ''
          response.on('data', chunk => {
            buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
            let index = buffer.indexOf('\n')
            while (index !== -1) {
              const line = buffer.slice(0, index).replace(/\r$/, '')
              buffer = buffer.slice(index + 1)
              if (line.startsWith('data:')) {
                const payload = line.slice(5).trim()
                if (payload.length > 0) {
                  try {
                    const parsed: unknown = JSON.parse(payload)
                    if (this.reconcilingSse) {
                      this.bufferedSseEvents.push(parsed)
                    } else {
                      this.ctx.onEvent(parsed)
                    }
                  } catch {
                    // 非 JSON 帧忽略。
                  }
                }
              }
              index = buffer.indexOf('\n')
            }
          })
          response.on('error', () => {
            if (!this.ctx.isClosing() && !this.ctx.isChildExited()) {
              void this.recoverEventStream('OpenCode 事件流异常中断')
            }
          })
          response.on('end', () => {
            if (!this.ctx.isClosing() && !this.ctx.isChildExited()) {
              void this.recoverEventStream('OpenCode 事件流已断开')
            }
          })
          resolve()
        },
      )
      request.on('error', error => reject(this.ctx.http.redactError(error)))
      request.end()
      this.sseReq = request
    })
  }

  /**
   * V8 SSE 断线重连与状态恢复：
   * 1. 重建 `/api/event` 连接，重连期间到达的新 SSE 帧先入缓冲队列；
   * 2. 并行拉取 session / message / permission / form / inbox 权威快照；
   * 3. 权威快照中已消失的未决 permission/form 发 cancelled（由 host 置 expired），
   *    新出现的按 ID + 状态/版本去重补齐；
   * 4. 放行缓冲的 SSE 帧。
   */
  private async recoverEventStream(fallbackMessage: string): Promise<void> {
    if (this.ctx.isClosing() || this.ctx.isChildExited() || this.reconnectingSse) return
    this.reconnectingSse = true
    this.reconcilingSse = true
    this.bufferedSseEvents = []
    this.destroyEventStream()

    let reconnected = false
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (this.ctx.isClosing() || this.ctx.isChildExited()) break
      await delay(50 * (attempt + 1))
      if (this.ctx.isClosing() || this.ctx.isChildExited()) break
      try {
        await this.openEventStream()
        reconnected = true
        break
      } catch {
        // 继续重试。
      }
    }

    if (!reconnected) {
      this.reconcilingSse = false
      this.reconnectingSse = false
      this.bufferedSseEvents = []
      if (!this.ctx.isClosing() && !this.ctx.isChildExited()) {
        this.ctx.failNetwork(fallbackMessage)
      }
      return
    }

    try {
      await this.reconcileAfterSseReconnect()
    } finally {
      this.reconcilingSse = false
      this.reconnectingSse = false
      const pending = this.bufferedSseEvents
      this.bufferedSseEvents = []
      for (const frame of pending) {
        if (this.ctx.isClosing() || this.ctx.isChildExited()) break
        this.ctx.onEvent(frame)
      }
    }
  }

  private async reconcileAfterSseReconnect(): Promise<void> {
    const sessionId = this.ctx.getSessionId()
    if (sessionId === null || this.ctx.isClosing() || this.ctx.isChildExited()) return
    const encoded = encodeURIComponent(sessionId)
    const [sessionRes, messagesRes, permissionsRes, formsRes, inboxRes] = await Promise.all([
      this.ctx.http.request('GET', `/api/session/${encoded}`).catch(() => null),
      this.ctx.http.request('GET', `/api/session/${encoded}/message`).catch(() => null),
      this.ctx.http.request('GET', `/api/session/${encoded}/permission`).catch(() => null),
      this.ctx.http.request('GET', `/api/session/${encoded}/form`).catch(() => null),
      this.ctx.http.request('GET', `/api/session/${encoded}/inbox`).catch(() => null),
    ])

    if (this.ctx.isClosing() || this.ctx.isChildExited()) return

    // 1. Permission 对账：已消失的未决审批置 cancelled（host 转 expired），新增的按 id 去重。
    if (permissionsRes !== null && permissionsRes.status >= 200 && permissionsRes.status < 300) {
      this.ctx.interactions.reconcilePermissions(permissionsRes.body)
    }

    // 2. Form（问题卡）对账：已消失的未决问题置 cancelled（host 转 expired），新增的按 id 去重。
    if (formsRes !== null && formsRes.status >= 200 && formsRes.status < 300) {
      this.ctx.interactions.reconcileForms(formsRes.body, sessionId)
    }

    // 3. Inbox（排队项）对账：按 inboxID + state/delivery 去重更新。
    if (inboxRes !== null && inboxRes.status >= 200 && inboxRes.status < 300) {
      this.ctx.interactions.reconcileInbox(inboxRes.body)
    }

    // 4. Message 对账：补齐断线期间新增的用户消息锚点，并在轮次已结束时恢复最新助手回复。
    let latestAssistantText: string | undefined
    if (messagesRes !== null && messagesRes.status >= 200 && messagesRes.status < 300) {
      const messages = extractSessionMessages(this.ctx.http.parseJson(messagesRes.body))
      for (const msg of messages) {
        if (msg.role === 'user' && !this.anchoredUserMessageIds.has(msg.id)) {
          this.anchoredUserMessageIds.add(msg.id)
          this.ctx.emit({
            type: 'message_anchor',
            role: 'user',
            nativeSession: sessionId,
            opencode: { messageId: msg.id },
          })
        }
        if (msg.role === 'assistant' && msg.text.length > 0) {
          latestAssistantText = msg.text
        }
      }
    }

    // 5. Session 状态对账：若断线期间轮次已完成（idle），补齐缺失文本并结束本地 turn。
    if (sessionRes !== null && sessionRes.status >= 200 && sessionRes.status < 300) {
      const parsed = this.ctx.http.parseJson(sessionRes.body)
      const info = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null
      if (info !== null) {
        const statusObj = isRecord(info.status) ? info.status : null
        const status =
          stringField(info.status) ?? (statusObj !== null ? stringField(statusObj.type) : undefined)
        const activeTurn = this.ctx.getActiveTurn()
        if (status === 'idle' && activeTurn !== null) {
          if (activeTurn.text.length === 0 && latestAssistantText !== undefined) {
            activeTurn.text = latestAssistantText.slice(0, MAX_CHAT_TEXT_CHARS)
          }
          this.ctx.finishTurn('completed')
        }
      }
    }
  }

  async preloadAnchoredMessages(sessionId: string): Promise<void> {
    const raw = await this.ctx.http.getJson(`/api/session/${encodeURIComponent(sessionId)}/message`)
    for (const msg of extractSessionMessages(raw)) {
      if (msg.role === 'user') this.anchoredUserMessageIds.add(msg.id)
    }
  }

  async syncLatestUserAnchor(
    sessionId: string,
    clientMessageId?: string,
    responseBody?: string,
  ): Promise<void> {
    let messageId: string | undefined
    const raw = await this.ctx.http.getJson(`/api/session/${encodeURIComponent(sessionId)}/message`)
    const messages = extractSessionMessages(raw)
    for (const msg of messages) {
      if (msg.role === 'user' && !this.anchoredUserMessageIds.has(msg.id)) {
        messageId = msg.id
      }
    }
    if (messageId === undefined && responseBody !== undefined) {
      const parsed = this.ctx.http.parseJson(responseBody)
      const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null
      const directId =
        data !== null
          ? (stringField(data.id) ??
            (isRecord(data.message) ? stringField(data.message.id) : undefined))
          : undefined
      if (directId !== undefined && !this.anchoredUserMessageIds.has(directId)) {
        messageId = directId
      }
    }
    if (messageId === undefined) return
    this.anchoredUserMessageIds.add(messageId)
    this.ctx.emit({
      type: 'message_anchor',
      role: 'user',
      ...(clientMessageId !== undefined ? { clientMessageId } : {}),
      nativeSession: sessionId,
      opencode: { messageId },
    })
  }

  destroyEventStream(): void {
    const response = this.sseRes
    this.sseRes = null
    if (response !== null) {
      response.removeAllListeners('data')
      response.removeAllListeners('end')
      response.removeAllListeners('error')
      response.destroy()
    }
    this.sseReq?.destroy()
    this.sseReq = null
  }
}
