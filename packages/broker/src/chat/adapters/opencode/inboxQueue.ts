import type { AdapterEvent, QueueEditRequest, SendPayload } from '../../contracts.js'
import { isRecord, stringField } from '../shared/parse.js'
import { dataArrayOf, previewOf } from './helpers.js'
import type { OpencodeHttpClient, OpencodeHttpResponse } from './httpClient.js'
import type { ActiveTurn, PendingQueueSend, QueueDelivery, QueueEntry } from './types.js'

export interface OpencodeInboxContext {
  http: OpencodeHttpClient
  isClosing: () => boolean
  getSessionId: () => string | null
  getActiveTurn: () => ActiveTurn | null
  beginTurn: () => ActiveTurn
  postPrompt: (
    sessionId: string,
    payload: SendPayload,
    delivery?: QueueDelivery,
  ) => Promise<OpencodeHttpResponse>
  syncLatestUserAnchor: (sessionId: string, clientMessageId?: string) => Promise<void>
  emit: (event: AdapterEvent) => void
}

/** OpenCode inbox 全量排队状态机（支持入队/送达/替换/取消/转 steer 与重连对账）。 */
export class OpencodeInboxQueue {
  private readonly queueItems = new Map<string, QueueEntry>()
  private readonly clientQueueIds = new Map<string, string>()
  /** 命令端点不返回 inbox id；enqueued 事件按入队顺序补 clientMessageId。 */
  private readonly pendingQueueSends: PendingQueueSend[] = []

  constructor(private readonly ctx: OpencodeInboxContext) {}

  clear(): void {
    this.queueItems.clear()
    this.clientQueueIds.clear()
    this.pendingQueueSends.length = 0
  }

  pushPendingQueueSend(pending: PendingQueueSend): void {
    this.pendingQueueSends.push(pending)
    if (this.pendingQueueSends.length > 64) this.pendingQueueSends.shift()
  }

  removePendingQueueSend(pending: PendingQueueSend): void {
    const index = this.pendingQueueSends.indexOf(pending)
    if (index >= 0) this.pendingQueueSends.splice(index, 1)
  }

  noteQueuedPrompt(body: string, payload: SendPayload, delivery: QueueDelivery): void {
    const parsed = this.ctx.http.parseJson(body)
    const inboxID =
      isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
    if (inboxID === undefined) return
    const clientMessageId = payload.clientMessageId ?? inboxID
    const preview = previewOf(payload.text)
    const existing = this.queueItems.get(inboxID)
    if (existing !== undefined) {
      existing.clientMessageId = clientMessageId
      existing.preview = preview
      existing.delivery = delivery
      this.clientQueueIds.set(clientMessageId, inboxID)
    } else {
      this.queueItems.set(inboxID, {
        inboxID,
        clientMessageId,
        preview,
        delivery,
        state: 'queued',
        version: 1,
      })
      this.clientQueueIds.set(clientMessageId, inboxID)
    }
    this.emitQueue()
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (this.ctx.isClosing()) throw new Error('opencode adapter is closed')
    const sessionId = this.ctx.getSessionId()
    if (sessionId === null) throw new Error('opencode session is not started')
    if (req.op === 'replace' && (req.text === undefined || req.text.trim().length === 0)) {
      throw new Error('替换排队项缺少文本')
    }
    const entry = this.queueEntryFor(req.clientMessageId)
    if (entry === undefined) throw new Error('排队项已失效')
    if (entry.state === 'delivered' || entry.state === 'cancelled' || entry.state === 'failed') {
      throw new Error('排队项已结束')
    }
    const path = `/api/session/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(entry.inboxID)}`
    if (req.op === 'replace') {
      const nextText = req.text as string
      // V5：先删除原排队项，确认 2xx 后才补发新项，保证绝不会「原项与新项双送达」。
      const delRes = await this.ctx.http.request('DELETE', path).catch(error => {
        throw this.ctx.http.redactError(error)
      })
      if (delRes.status < 200 || delRes.status >= 300) {
        throw new Error(`原排队项已送达或无法取消，替换已中止（HTTP ${delRes.status}）`)
      }
      const oldInboxID = entry.inboxID
      const nextVersion = entry.version + 1
      const delivery = entry.delivery
      this.queueItems.delete(oldInboxID)
      const postRes = await this.ctx
        .postPrompt(
          sessionId,
          { text: nextText, delivery, clientMessageId: req.clientMessageId },
          delivery,
        )
        .catch(error => {
          this.clientQueueIds.delete(req.clientMessageId)
          this.emitQueue()
          throw this.ctx.http.redactError(error)
        })
      if (postRes.status < 200 || postRes.status >= 300) {
        this.clientQueueIds.delete(req.clientMessageId)
        this.emitQueue()
        throw new Error(`替换 OpenCode 排队项失败（HTTP ${postRes.status}）`)
      }
      const parsed = this.ctx.http.parseJson(postRes.body)
      const newInboxID =
        (isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined) ??
        `${oldInboxID}-r${nextVersion}`
      this.queueItems.set(newInboxID, {
        inboxID: newInboxID,
        clientMessageId: req.clientMessageId,
        preview: previewOf(nextText),
        delivery,
        state: 'queued',
        version: nextVersion,
      })
      this.clientQueueIds.set(req.clientMessageId, newInboxID)
      this.emitQueue()
      return
    }
    const response =
      req.op === 'cancel'
        ? await this.ctx.http.request('DELETE', path).catch(error => {
            throw this.ctx.http.redactError(error)
          })
        : await this.ctx.http.request('PATCH', path, { delivery: 'steer' }).catch(error => {
            throw this.ctx.http.redactError(error)
          })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`编辑 OpenCode 排队项失败（HTTP ${response.status}）`)
    }
    if (req.op === 'cancel') {
      entry.state = 'cancelled'
      entry.version += 1
    } else {
      entry.delivery = 'steer'
      entry.version += 1
    }
    this.emitQueue()
  }

  handleInboxEvent(type: string, data: Record<string, unknown>): void {
    const inboxID = stringField(data.inboxID)
    if (inboxID === undefined) return
    if (type === 'session.inbox.enqueued') {
      const item = isRecord(data.item) ? data.item : {}
      const itemType = stringField(item.type)
      // OpenCode 2.4+ 后台子代理回调会通过 synthetic 项入队（<background-result>），不属于用户排队消息。
      if (itemType !== undefined && itemType !== 'user') return
      const payload = isRecord(item.payload) ? item.payload : {}
      const metadata = isRecord(payload.metadata) ? payload.metadata : {}
      const text = stringField(payload.text) ?? ''
      let delivery: QueueDelivery = stringField(item.delivery) === 'steer' ? 'steer' : 'queue'
      let preview = previewOf(text)
      let clientMessageId =
        stringField(metadata.clientMessageId) ?? this.clientQueueIds.get(inboxID)
      if (clientMessageId === undefined) {
        // 命令端点没有 metadata：按入队顺序认领 clientMessageId。
        const index = this.pendingQueueSends.findIndex(pending => pending.preview === preview)
        const pending =
          index >= 0
            ? this.pendingQueueSends.splice(index, 1)[0]
            : this.pendingQueueSends.shift()
        if (pending !== undefined) {
          clientMessageId = pending.clientMessageId
          delivery = pending.delivery
          preview = pending.preview
        }
      }
      const resolvedId = clientMessageId ?? inboxID
      const entry = this.queueItems.get(inboxID)
      if (entry === undefined) {
        this.queueItems.set(inboxID, {
          inboxID,
          clientMessageId: resolvedId,
          preview,
          delivery,
          state: 'queued',
          version: 1,
        })
      } else {
        entry.clientMessageId = resolvedId
        entry.preview = preview
        entry.delivery = delivery
        if (entry.state === 'delivered' || entry.state === 'cancelled') {
          entry.state = 'queued'
          entry.version += 1
        }
      }
      this.clientQueueIds.set(resolvedId, inboxID)
      this.trimQueue()
      this.emitQueue()
      return
    }
    const entry = this.queueItems.get(inboxID)
    if (entry === undefined) return
    if (type === 'session.inbox.delivered') {
      this.ctx.emit({ type: 'user_message_delivered', clientMessageId: entry.clientMessageId })
      if (entry.state !== 'delivered') {
        entry.state = 'delivered'
        entry.version += 1
        this.emitQueue()
      }
      const sessionId = this.ctx.getSessionId()
      if (sessionId !== null) {
        void this.ctx.syncLatestUserAnchor(sessionId, entry.clientMessageId)
      }
      if (this.ctx.getActiveTurn() === null) this.ctx.beginTurn()
      return
    }
    if (type === 'session.inbox.cancelled') {
      if (entry.state !== 'cancelled') {
        entry.state = 'cancelled'
        entry.version += 1
        this.emitQueue()
      }
      return
    }
    const nextDelivery = stringField(data.delivery) === 'steer' ? 'steer' : 'queue'
    if (entry.delivery !== nextDelivery) {
      entry.delivery = nextDelivery
      entry.version += 1
      this.emitQueue()
    }
  }

  reconcileInbox(rawBody: string): void {
    const list = dataArrayOf(this.ctx.http.parseJson(rawBody))
    const activeInboxIds = new Set<string>()
    let changed = false
    for (const item of list) {
      if (!isRecord(item)) continue
      const itemType = stringField(item.type)
      if (itemType !== undefined && itemType !== 'user') continue
      const inboxID = stringField(item.id) ?? stringField(item.inboxID)
      if (inboxID === undefined) continue
      activeInboxIds.add(inboxID)
      const payload = isRecord(item.payload) ? item.payload : item
      const metadata = isRecord(payload.metadata) ? payload.metadata : {}
      const text = stringField(payload.text) ?? ''
      const delivery: QueueDelivery = stringField(item.delivery) === 'steer' ? 'steer' : 'queue'
      const rawState = stringField(item.state) ?? stringField(item.status)
      const state: QueueEntry['state'] =
        rawState === 'sending' ||
        rawState === 'delivered' ||
        rawState === 'cancelled' ||
        rawState === 'failed'
          ? rawState
          : 'queued'
      const existing = this.queueItems.get(inboxID)
      if (existing === undefined) {
        const clientMessageId = stringField(metadata.clientMessageId) ?? inboxID
        this.queueItems.set(inboxID, {
          inboxID,
          clientMessageId,
          preview: previewOf(text),
          delivery,
          state,
          version: 1,
        })
        this.clientQueueIds.set(clientMessageId, inboxID)
        changed = true
      } else if (existing.state !== state || existing.delivery !== delivery) {
        if (state === 'delivered' && existing.state !== 'delivered') {
          this.ctx.emit({ type: 'user_message_delivered', clientMessageId: existing.clientMessageId })
        }
        existing.state = state
        existing.delivery = delivery
        existing.version += 1
        changed = true
      }
    }
    for (const [inboxID, entry] of this.queueItems) {
      if (!activeInboxIds.has(inboxID) && entry.state === 'queued') {
        this.ctx.emit({ type: 'user_message_delivered', clientMessageId: entry.clientMessageId })
        entry.state = 'delivered'
        entry.version += 1
        changed = true
      }
    }
    if (changed) this.emitQueue()
  }

  private queueEntryFor(clientMessageId: string): QueueEntry | undefined {
    const inboxID = this.clientQueueIds.get(clientMessageId)
    return inboxID !== undefined ? this.queueItems.get(inboxID) : undefined
  }

  private trimQueue(): void {
    while (this.queueItems.size > 64) {
      let victim: QueueEntry | undefined
      for (const entry of this.queueItems.values()) {
        if (entry.state !== 'queued' && entry.state !== 'sending') {
          victim = entry
          break
        }
      }
      if (victim === undefined) {
        const first = this.queueItems.values().next()
        if (first.done) return
        victim = first.value
      }
      this.queueItems.delete(victim.inboxID)
      if (this.clientQueueIds.get(victim.clientMessageId) === victim.inboxID) {
        this.clientQueueIds.delete(victim.clientMessageId)
      }
    }
  }

  private emitQueue(): void {
    const items = [...this.queueItems.values()].slice(-64).map(entry => {
      const actions: Array<'cancel' | 'steer' | 'replace'> =
        entry.state !== 'queued'
          ? []
          : entry.delivery === 'steer'
            ? ['cancel', 'replace']
            : ['cancel', 'steer', 'replace']
      return {
        clientMessageId: entry.clientMessageId.slice(0, 128),
        preview: entry.preview,
        delivery: entry.delivery,
        state: entry.state,
        version: entry.version,
        actions,
      }
    })
    this.ctx.emit({ type: 'queue', items })
  }
}
