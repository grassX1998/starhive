import type { ChatApprovalDecision } from '@starhive/protocol'

import {
  AdapterConfirmError,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type QueueEditRequest,
  type SendPayload,
} from '../../contracts.js'
import { isRecord, stringField, truncateText } from '../shared/parse.js'
import type { OpencodeHttpClient, OpencodeHttpResponse } from './httpClient.js'
import { OpencodeInboxQueue } from './inboxQueue.js'
import {
  buildFormAnswer,
  dataArrayOf,
  diffFiles,
  mapFormQuestions,
  mapPermission,
  type OpencodeFileDiff,
  type PermissionChoice,
} from './protocol.js'
import type { ActiveTurn, PendingForm, PendingQueueSend, QueueDelivery } from './types.js'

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
  private readonly inbox: OpencodeInboxQueue

  constructor(private readonly ctx: OpencodeInteractionContext) {
    this.inbox = new OpencodeInboxQueue(ctx)
  }

  clear(): void {
    this.pendingApprovals.clear()
    this.answeredRefs.clear()
    this.pendingForms.clear()
    this.answeredForms.clear()
    this.sessionRules.clear()
    this.inbox.clear()
  }

  // -------------------------------------------------------------------------
  // 权限审批
  // -------------------------------------------------------------------------

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    const rootSessionId = this.ctx.getSessionId()
    if (rootSessionId === null) throw new Error('opencode session is not started')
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
    if (id === undefined || this.pendingApprovals.has(id)) return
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
    if (formID === undefined || sessionID === undefined || this.pendingForms.has(formID)) return
    const mapping = mapFormQuestions(form)
    if ('unsupported' in mapping) {
      this.ctx.emit({
        type: 'notice',
        level: 'warn',
        code: 'question_unsupported',
        message: truncateText(`该问题卡暂不支持：${mapping.unsupported}`, 500),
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
  // 排队（委托 OpencodeInboxQueue）
  // -------------------------------------------------------------------------

  pushPendingQueueSend(pending: PendingQueueSend): void {
    this.inbox.pushPendingQueueSend(pending)
  }

  removePendingQueueSend(pending: PendingQueueSend): void {
    this.inbox.removePendingQueueSend(pending)
  }

  noteQueuedPrompt(body: string, payload: SendPayload, delivery: QueueDelivery): void {
    this.inbox.noteQueuedPrompt(body, payload, delivery)
  }

  queueEdit(req: QueueEditRequest): Promise<void> {
    return this.inbox.queueEdit(req)
  }

  handleInboxEvent(type: string, data: Record<string, unknown>): void {
    this.inbox.handleInboxEvent(type, data)
  }

  reconcileInbox(rawBody: string): void {
    this.inbox.reconcileInbox(rawBody)
  }
}
