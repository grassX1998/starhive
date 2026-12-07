import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'

import { MAX_CHAT_TEXT_CHARS } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import {
  delay,
  isRecord,
  normalizeOpencodeSessionTitle,
  stringField,
} from './helpers.js'
import { extractSessionMessages } from './messages.js'
import type { OpencodeHttpClient } from './httpClient.js'
import type { OpencodeInteractionManager } from './interactions.js'
import { API_PREFIX, BACKGROUND_CHILD_RECONCILE_MS, type ActiveTurn } from './types.js'

const SSE_HANDSHAKE_TIMEOUT_MS = 15_000

export interface OpencodeSseContext {
  http: OpencodeHttpClient
  interactions: OpencodeInteractionManager
  /** 可选：SSE 握手超时毫秒数（测试注入，默认 15s）。 */
  handshakeTimeoutMs?: number
  isClosing: () => boolean
  isChildExited: () => boolean
  getSessionId: () => string | null
  getActiveTurn: () => ActiveTurn | null
  finishTurn: (state: 'completed' | 'interrupted' | 'failed') => void
  failNetwork: (message: string) => void
  onEvent: (raw: unknown) => void
  noteSessionTitle: (title: string) => void
  getActiveBackgroundChildIds: () => string[]
  discoverRunningChildren?: (raw: unknown) => void
  reconcileBackgroundChild: (
    childSessionId: string,
    state: 'idle' | 'error' | 'missing',
    lastText?: string,
  ) => void
  emit: (event: AdapterEvent) => void
}

/** OpenCode `/api/event` SSE 流、断线重连对账与用户消息锚点同步。 */
export class OpencodeSseController {
  private sseReq: ClientRequest | null = null
  private sseRes: IncomingMessage | null = null
  private reconcilingSse = false
  private reconnectingSse = false
  private reconcilingChildren = false
  private bgChildReconcileTimer: NodeJS.Timeout | null = null
  private bufferedSseEvents: unknown[] = []
  private readonly anchoredUserMessageIds = new Set<string>()

  constructor(private readonly ctx: OpencodeSseContext) {}

  async openEventStream(): Promise<void> {
    const timeoutMs = this.ctx.handshakeTimeoutMs ?? SSE_HANDSHAKE_TIMEOUT_MS
    await new Promise<void>((resolve, reject) => {
      if (this.ctx.isClosing()) {
        reject(new Error('OpenCode 事件流已取消'))
        return
      }
      let settled = false
      let handshakeTimer: NodeJS.Timeout | null = null
      const clearHandshakeTimer = (): void => {
        if (handshakeTimer !== null) {
          clearTimeout(handshakeTimer)
          handshakeTimer = null
        }
      }
      const finishResolve = (): void => {
        if (settled) return
        settled = true
        clearHandshakeTimer()
        resolve()
      }
      const finishReject = (error: unknown): void => {
        if (settled) return
        settled = true
        clearHandshakeTimer()
        reject(this.ctx.http.redactError(error))
      }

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
          clearHandshakeTimer()
          if (settled || this.ctx.isClosing()) {
            response.destroy()
            finishReject(new Error('OpenCode 事件流已取消'))
            return
          }
          this.sseRes = response
          if (response.statusCode !== 200) {
            response.resume()
            finishReject(new Error(`OpenCode 事件流连接失败（HTTP ${response.statusCode ?? 0}）`))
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
          finishResolve()
        },
      )
      handshakeTimer = setTimeout(() => {
        const timeoutError = new Error('OpenCode 事件流握手超时')
        request.destroy(timeoutError)
        finishReject(timeoutError)
      }, timeoutMs)
      handshakeTimer.unref?.()
      request.on('error', error => finishReject(error))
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
      this.ctx.http.request('GET', `/api/session/${encoded}/message?order=asc&limit=200`).catch(() => null),
      this.ctx.http.request('GET', `/api/session/${encoded}/permission`).catch(() => null),
      this.ctx.http.request('GET', `/api/session/${encoded}/form`).catch(() => null),
      this.ctx.http.request('GET', `/api/session/${encoded}/inbox`).catch(() => null),
    ])

    if (this.ctx.isClosing() || this.ctx.isChildExited()) return

    // 1. Permission 对账：按 sessionId 作用域对账，避免根会话重连时误撤销子会话的未决审批。
    if (permissionsRes !== null && permissionsRes.status >= 200 && permissionsRes.status < 300) {
      this.ctx.interactions.reconcilePermissions(permissionsRes.body, sessionId)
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
        const title = normalizeOpencodeSessionTitle(info.title)
        if (title !== undefined) this.ctx.noteSessionTitle(title)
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

    // 6. 发现断线期间新启动的子会话并对账所有活跃后台子代理状态。
    const sessionsRes = await this.ctx.http.request('GET', '/api/session').catch(() => null)
    if (
      !this.ctx.isClosing() &&
      !this.ctx.isChildExited() &&
      sessionsRes !== null &&
      sessionsRes.status >= 200 &&
      sessionsRes.status < 300
    ) {
      this.ctx.discoverRunningChildren?.(this.ctx.http.parseJson(sessionsRes.body))
    }
    await this.reconcileBackgroundChildren()
  }

  /** 对账当前跟踪的全部活跃后台子代理（用于 SSE 重连与定时兜底，防止漏终态导致永久运行中）。 */
  async reconcileBackgroundChildren(): Promise<void> {
    if (this.reconcilingChildren || this.ctx.isClosing() || this.ctx.isChildExited()) return
    const childIds = this.ctx.getActiveBackgroundChildIds()
    if (childIds.length === 0) return
    this.reconcilingChildren = true
    try {
      await Promise.all(
        childIds.map(async childId => {
          const encodedChild = encodeURIComponent(childId)
          const childRes = await this.ctx.http
            .request('GET', `/api/session/${encodedChild}`)
            .catch(() => null)
          if (this.ctx.isClosing() || this.ctx.isChildExited() || childRes === null) return
          if (childRes.status === 404) {
            this.ctx.interactions.reconcilePermissions('{"data":[]}', childId)
            this.ctx.reconcileBackgroundChild(childId, 'missing')
            return
          }
          if (childRes.status < 200 || childRes.status >= 300) return
          const parsedChild = this.ctx.http.parseJson(childRes.body)
          const childInfo =
            isRecord(parsedChild) && isRecord(parsedChild.data) ? parsedChild.data : null
          if (childInfo === null) return
          const statusObj = isRecord(childInfo.status) ? childInfo.status : null
          const childStatus =
            stringField(childInfo.status) ??
            (statusObj !== null ? stringField(statusObj.type) : undefined)
          if (childStatus === 'idle') {
            this.ctx.interactions.reconcilePermissions('{"data":[]}', childId)
            let childLastText: string | undefined
            const childMsgsRes = await this.ctx.http
              .request('GET', `/api/session/${encodedChild}/message?order=asc&limit=200`)
              .catch(() => null)
            if (childMsgsRes !== null && childMsgsRes.status >= 200 && childMsgsRes.status < 300) {
              for (const msg of extractSessionMessages(this.ctx.http.parseJson(childMsgsRes.body))) {
                if (msg.role === 'assistant' && msg.text.length > 0) childLastText = msg.text
              }
            }
            this.ctx.reconcileBackgroundChild(childId, 'idle', childLastText)
          } else if (childStatus === 'error' || childStatus === 'failed') {
            this.ctx.interactions.reconcilePermissions('{"data":[]}', childId)
            this.ctx.reconcileBackgroundChild(childId, 'error')
          } else {
            // 子会话仍在运行：顺带对账子会话的未决权限请求，避免断线丢审批导致子代理挂起。
            const childPermRes = await this.ctx.http
              .request('GET', `/api/session/${encodedChild}/permission`)
              .catch(() => null)
            if (
              !this.ctx.isClosing() &&
              !this.ctx.isChildExited() &&
              childPermRes !== null &&
              childPermRes.status >= 200 &&
              childPermRes.status < 300
            ) {
              this.ctx.interactions.reconcilePermissions(childPermRes.body, childId)
            }
          }
        }),
      )
    } finally {
      this.reconcilingChildren = false
    }
  }

  async preloadAnchoredMessages(sessionId: string): Promise<void> {
    const raw = await this.ctx.http.getJson(
      `/api/session/${encodeURIComponent(sessionId)}/message?order=asc&limit=200`,
    )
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
    const raw = await this.ctx.http.getJson(
      `/api/session/${encodeURIComponent(sessionId)}/message?order=asc&limit=200`,
    )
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

  syncBackgroundChildReconcileTimer(): void {
    const hasActive =
      !this.ctx.isClosing() &&
      !this.ctx.isChildExited() &&
      this.ctx.getActiveBackgroundChildIds().length > 0
    if (!hasActive) {
      this.clearBackgroundChildReconcileTimer()
      return
    }
    if (this.bgChildReconcileTimer !== null) return
    this.bgChildReconcileTimer = setInterval(() => {
      if (this.ctx.isClosing() || this.ctx.isChildExited()) {
        this.clearBackgroundChildReconcileTimer()
        return
      }
      void this.reconcileBackgroundChildren()
    }, BACKGROUND_CHILD_RECONCILE_MS)
    this.bgChildReconcileTimer.unref?.()
  }

  clearBackgroundChildReconcileTimer(): void {
    if (this.bgChildReconcileTimer !== null) {
      clearInterval(this.bgChildReconcileTimer)
      this.bgChildReconcileTimer = null
    }
  }

  destroyEventStream(): void {
    this.clearBackgroundChildReconcileTimer()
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
