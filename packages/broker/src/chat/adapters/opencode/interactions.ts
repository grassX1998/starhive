import type { ChatApprovalDecision } from '@starhive/protocol'

import {
  AdapterConfirmError,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type QueueEditRequest,
  type SendPayload,
} from '../../contracts.js'
import {
  buildFormAnswer,
  dataArrayOf,
  diffFiles,
  isRecord,
  mapFormQuestions,
  mapPermission,
  previewOf,
  stringField,
  truncate,
  type OpencodeFileDiff,
  type PermissionChoice,
} from './helpers.js'
import type { OpencodeHttpClient, OpencodeHttpResponse } from './httpClient.js'
import type {
  ActiveTurn,
  PendingForm,
  PendingQueueSend,
  QueueDelivery,
  QueueEntry,
} from './types.js'

export interface OpencodeInteractionContext {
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
  emitDiffs: (files: readonly OpencodeFileDiff[]) => void
  emit: (event: AdapterEvent) => void
}

interface PendingApproval {
  sessionID: string
  choice: PermissionChoice
}

/** 权限审批、问题卡（form）与排队项（inbox）的统一状态管理器。 */
export class OpencodeInteractionManager {
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly answeredRefs = new Set<string>()
  /** 「本对话都允许」的规则只存在 adapter 内存里；绝不回原生 `always`（会写进项目）。 */
  private readonly sessionRules = new Set<string>()
  /** 原生表单（问题卡）：nativeRef(formID) → 已映射的问题与所属 session。 */
  private readonly pendingForms = new Map<string, PendingForm>()
  /** 适配器已主动回答/取消的表单；原生回执用来区分「自己做的」和「别处撤销的」。 */
  private readonly answeredForms = new Set<string>()
  /** OpenCode inbox 全量队列（按 inboxID 去重）。 */
  private readonly queueItems = new Map<string, QueueEntry>()
  private readonly clientQueueIds = new Map<string, string>()
  /** 命令端点不返回 inbox id；enqueued 事件按入队顺序补 clientMessageId。 */
  private readonly pendingQueueSends: PendingQueueSend[] = []

  constructor(private readonly ctx: OpencodeInteractionContext) {}

  clear(): void {
    this.pendingApprovals.clear()
    this.answeredRefs.clear()
    this.pendingForms.clear()
    this.answeredForms.clear()
    this.queueItems.clear()
    this.clientQueueIds.clear()
    this.pendingQueueSends.length = 0
    this.sessionRules.clear()
  }

  // -------------------------------------------------------------------------
  // 权限审批
  // -------------------------------------------------------------------------

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    const rootSessionId = this.ctx.getSessionId()
    if (rootSessionId === null) throw new Error('opencode session is not started')
    // 原生的 `always` 会持久写进项目（影响其他对话），本对话允许只回 `once` 并记在内存里。
    const reply = decision === 'session' ? 'once' : decision
    const pending = this.pendingApprovals.get(nativeRef)
    const targetSessionId = pending?.sessionID ?? rootSessionId
    const isRootApproval = targetSessionId === rootSessionId
    this.answeredRefs.add(nativeRef)
    const activeTurn = this.ctx.getActiveTurn()
    if (decision === 'reject' && isRootApproval && activeTurn !== null) activeTurn.rejected = true
    let response: OpencodeHttpResponse
    try {
      response = await this.ctx.http.request(
        'POST',
        `/api/session/${encodeURIComponent(targetSessionId)}/permission/${encodeURIComponent(nativeRef)}/reply`,
        { decision: reply },
      )
    } catch (error) {
      this.answeredRefs.delete(nativeRef)
      const currentTurn = this.ctx.getActiveTurn()
      if (decision === 'reject' && isRootApproval && currentTurn !== null) {
        currentTurn.rejected = false
      }
      throw this.ctx.http.confirmError(error)
    }
    if (response.status < 200 || response.status >= 300) {
      this.answeredRefs.delete(nativeRef)
      const currentTurn = this.ctx.getActiveTurn()
      if (decision === 'reject' && isRootApproval && currentTurn !== null) {
        currentTurn.rejected = false
      }
      // 服务端明确拒绝：确定未生效，允许用户重试。
      throw new AdapterConfirmError(
        'not-sent',
        `opencode permission reply failed with HTTP ${response.status}`,
      )
    }
    if (decision === 'session' && pending !== undefined) {
      this.sessionRules.add(pending.choice.ruleKey)
    }
    this.pendingApprovals.delete(nativeRef)
  }

  handlePermissionAsked(data: Record<string, unknown>): void {
    const id = stringField(data.id)
    if (id === undefined) return
    if (this.pendingApprovals.has(id)) return
    const sessionID = stringField(data.sessionID) ?? this.ctx.getSessionId()
    if (sessionID === null) return
    const action = stringField(data.action) ?? 'tool'
    const resources = Array.isArray(data.resources)
      ? data.resources.filter((item): item is string => typeof item === 'string')
      : []
    const files = diffFiles(data.metadata)
    if (files.length > 0) this.ctx.emitDiffs(files)
    const choice = mapPermission(action, resources, files)
    if (this.sessionRules.has(choice.ruleKey)) {
      // 本对话已允许过同一规则：直接回 once；不打扰用户，也不回原生 always。
      void this.autoAnswerPermission(id, sessionID, choice)
      return
    }
    this.pendingApprovals.set(id, { sessionID, choice })
    this.emitApproval(id, choice)
  }

  private emitApproval(id: string, choice: PermissionChoice): void {
    this.ctx.emit({
      type: 'approval',
      nativeRef: id,
      kind: choice.kind,
      tool: choice.tool,
      summary: choice.summary,
      ...(choice.target !== undefined ? { target: choice.target } : {}),
      ...(choice.command !== undefined ? { command: choice.command } : {}),
      choices: ['once', 'session', 'reject'],
    })
  }

  private async autoAnswerPermission(
    id: string,
    sessionID: string,
    choice: PermissionChoice,
  ): Promise<void> {
    this.answeredRefs.add(id)
    try {
      const response = await this.ctx.http.request(
        'POST',
        `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(id)}/reply`,
        { decision: 'once' },
      )
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`opencode permission reply failed with HTTP ${response.status}`)
      }
    } catch {
      // 自动回传失败：退回人工确认，避免引擎侧请求一直挂着。
      this.answeredRefs.delete(id)
      this.pendingApprovals.set(id, { sessionID, choice })
      this.emitApproval(id, choice)
    }
  }

  handlePermissionReplied(data: Record<string, unknown>): void {
    const requestID = stringField(data.requestID)
    if (requestID === undefined) return
    this.pendingApprovals.delete(requestID)
    if (this.answeredRefs.delete(requestID)) return
    this.ctx.emit({ type: 'approval_cancelled', nativeRef: requestID })
  }

  reconcilePermissions(rawBody: string, sessionId?: string): void {
    const scopeSessionId = sessionId ?? this.ctx.getSessionId()
    const list = dataArrayOf(this.ctx.http.parseJson(rawBody))
    const activeIds = new Set<string>()
    for (const item of list) {
      if (!isRecord(item)) continue
      const id = stringField(item.id)
      if (id === undefined) continue
      activeIds.add(id)
      if (!this.pendingApprovals.has(id) && !this.answeredRefs.has(id)) {
        this.handlePermissionAsked(
          scopeSessionId !== null && stringField(item.sessionID) === undefined
            ? { ...item, sessionID: scopeSessionId }
            : item,
        )
      }
    }
    for (const [existingId, pending] of [...this.pendingApprovals.entries()]) {
      if (scopeSessionId !== null && pending.sessionID !== scopeSessionId) continue
      if (!activeIds.has(existingId)) {
        this.pendingApprovals.delete(existingId)
        this.ctx.emit({ type: 'approval_cancelled', nativeRef: existingId })
      }
    }
  }

  // -------------------------------------------------------------------------
  // 问题卡（OpenCode form）
  // -------------------------------------------------------------------------

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    const pending = this.pendingForms.get(nativeRef)
    if (pending === undefined) {
      throw new AdapterConfirmError('not-sent', '问题已失效或已被回答')
    }
    if (response.status === 'answered' && response.answers === undefined) {
      throw new AdapterConfirmError('not-sent', '问题回答缺少答案')
    }
    this.answeredForms.add(nativeRef)
    const path = `/api/session/${encodeURIComponent(pending.sessionID)}/form/${encodeURIComponent(pending.formID)}`
    let result: OpencodeHttpResponse
    try {
      if (response.status === 'cancelled') {
        result = await this.ctx.http.request('DELETE', path, { message: '用户取消' })
      } else {
        const answer = buildFormAnswer(pending.questions, response.answers ?? {})
        result = await this.ctx.http.request('POST', `${path}/reply`, { answer })
      }
    } catch (error) {
      this.answeredForms.delete(nativeRef)
      const confirm = this.ctx.http.confirmError(error)
      // 结果未知时 host 会记 expired、不再重试；丢掉本地 pending，避免原生回执再发一次撤销。
      if (confirm.delivery === 'unknown') this.pendingForms.delete(nativeRef)
      throw confirm
    }
    if (result.status < 200 || result.status >= 300) {
      this.answeredForms.delete(nativeRef)
      throw new AdapterConfirmError(
        'not-sent',
        `opencode form reply failed with HTTP ${result.status}`,
      )
    }
    this.pendingForms.delete(nativeRef)
  }

  handleFormCreated(data: Record<string, unknown>): void {
    const form = isRecord(data.form) ? data.form : null
    if (form === null) return
    const formID = stringField(form.id)
    const sessionID = stringField(form.sessionID)
    if (formID === undefined || sessionID === undefined) return
    if (this.pendingForms.has(formID)) return
    const mapping = mapFormQuestions(form)
    if ('unsupported' in mapping) {
      this.ctx.emit({
        type: 'notice',
        level: 'warn',
        code: 'question_unsupported',
        message: truncate(`该问题卡暂不支持：${mapping.unsupported}`, 500),
      })
      void this.cancelForm(sessionID, formID)
      return
    }
    this.pendingForms.set(formID, { formID, sessionID, questions: mapping.questions })
    this.ctx.emit({
      type: 'question',
      nativeRef: formID,
      ownerRef: sessionID,
      questions: mapping.questions,
    })
  }

  handleFormReplied(data: Record<string, unknown>): void {
    const formID = stringField(data.id)
    if (formID === undefined) return
    if (this.answeredForms.delete(formID)) {
      this.pendingForms.delete(formID)
      return
    }
    if (this.pendingForms.delete(formID)) {
      this.ctx.emit({ type: 'question_cancelled', nativeRef: formID })
    }
  }

  handleFormCancelled(data: Record<string, unknown>): void {
    const formID = stringField(data.id)
    if (formID === undefined) return
    if (this.answeredForms.delete(formID)) {
      this.pendingForms.delete(formID)
      return
    }
    if (this.pendingForms.delete(formID)) {
      this.ctx.emit({ type: 'question_cancelled', nativeRef: formID })
    }
  }

  private async cancelForm(sessionID: string, formID: string): Promise<void> {
    try {
      await this.ctx.http.request(
        'DELETE',
        `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`,
        { message: '该问题卡暂不支持' },
      )
    } catch {
      // 原生表单取消是尽力而为；失败时不打断对话。
    }
  }

  reconcileForms(rawBody: string, sessionId: string): void {
    const list = dataArrayOf(this.ctx.http.parseJson(rawBody))
    const activeFormIds = new Set<string>()
    for (const item of list) {
      if (!isRecord(item)) continue
      const form = isRecord(item.form) ? item.form : item
      const id = stringField(form.id)
      if (id === undefined) continue
      activeFormIds.add(id)
      if (!this.pendingForms.has(id) && !this.answeredForms.has(id)) {
        this.handleFormCreated({
          form: {
            ...form,
            sessionID: stringField(form.sessionID) ?? sessionId,
          },
        })
      }
    }
    for (const existingId of [...this.pendingForms.keys()]) {
      if (!activeFormIds.has(existingId)) {
        this.pendingForms.delete(existingId)
        this.ctx.emit({ type: 'question_cancelled', nativeRef: existingId })
      }
    }
  }

  // -------------------------------------------------------------------------
  // 排队（OpenCode inbox）
  // -------------------------------------------------------------------------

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
      // 排队项开始执行时若没有本地 turn，补一个以接收后续文本/工具事件。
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
