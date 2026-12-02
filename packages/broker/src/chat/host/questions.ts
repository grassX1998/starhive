import {
  MAX_CHAT_INTERACTION_EVENT_BYTES,
  MAX_PENDING_APPROVALS,
  chatAnswerBodySchema,
  chatQuestionRequestEventSchema,
  type ChatQuestionRequestEvent,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import {
  AdapterConfirmError,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type EngineAdapter,
} from '../contracts.js'
import { ChatOpError } from '../errors.js'
import type { ChatMeta } from '../log.js'
import { isRecord } from '../wire.js'
import { summarizeQuestionAnswers, validateQuestionAnswers } from './helpers.js'
import { CONFIRM_UNKNOWN_NOTE, HOST_EXIT_NOTE, type PendingQuestion } from './types.js'

export interface HostQuestionStoreContext {
  logger: Logger
  getMeta: () => ChatMeta | null
  getAdapter: () => EngineAdapter | null
  getApprovalPendingCount: () => number
  nextRequestId: () => string
  record: (event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)) => Promise<void>
  recordAnswerFailure: (error: unknown) => Promise<void>
}

/** 问题卡（`question_req` / `question_res`）单写者状态机。 */
export class HostQuestionStore {
  private readonly pendingQuestions = new Map<string, PendingQuestion>()

  constructor(private readonly ctx: HostQuestionStoreContext) {}

  get size(): number {
    return this.pendingQuestions.size
  }

  takeForEngineExit(): ChatStreamEvent[] {
    const entries: ChatStreamEvent[] = []
    for (const [requestId] of this.pendingQuestions) {
      entries.push({
        type: 'question_res',
        requestId,
        status: 'expired',
        by: 'host',
        summary: HOST_EXIT_NOTE,
      })
    }
    this.pendingQuestions.clear()
    return entries
  }

  takeIdsForClose(): string[] {
    const ids = [...this.pendingQuestions.keys()]
    this.pendingQuestions.clear()
    return ids
  }

  /** 超过 8 KiB / pending 上限的问题请求：取消原生请求并写有界 notice，不留无解 pending。 */
  async handleAdapterQuestion(
    event: Extract<AdapterEvent, { type: 'question' }>,
  ): Promise<void> {
    if (this.ctx.getAdapter()?.answerQuestion === undefined) {
      await this.ctx.record({
        type: 'notice',
        level: 'warn',
        code: 'question_unsupported',
        message: '该引擎版本不支持问题卡，已取消该请求',
      })
      return
    }
    const requestId = this.ctx.nextRequestId()
    const request: ChatQuestionRequestEvent = {
      type: 'question_req',
      requestId,
      ownerRef: event.ownerRef,
      questions: event.questions,
    }
    const overLimit =
      this.ctx.getApprovalPendingCount() + this.pendingQuestions.size >= MAX_PENDING_APPROVALS ||
      Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_CHAT_INTERACTION_EVENT_BYTES ||
      !chatQuestionRequestEventSchema.safeParse(request).success
    if (overLimit) {
      await this.cancelNativeQuestion(event.nativeRef)
      await this.ctx.record({
        type: 'notice',
        level: 'warn',
        code: 'question_rejected',
        message: '问题请求过大或过多，已取消原生请求',
      })
      return
    }
    this.pendingQuestions.set(requestId, { request, nativeRef: event.nativeRef })
    await this.ctx.record(request)
  }

  async expireByNativeRef(nativeRef: string, note: string): Promise<void> {
    for (const [requestId, entry] of this.pendingQuestions) {
      if (entry.nativeRef !== nativeRef) continue
      this.pendingQuestions.delete(requestId)
      await this.ctx.record({
        type: 'question_res',
        requestId,
        status: 'expired',
        by: 'host',
        summary: note,
      })
      return
    }
  }

  /** V4：问题卡回答（严格互斥联合）；单写者消费，第二窗口 APPROVAL_STALE。 */
  async opAnswer(body: unknown): Promise<void> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.answer body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatAnswerBodySchema.safeParse({ chatId: meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.answer body')
    const entry = this.pendingQuestions.get(parsed.data.requestId)
    if (entry === undefined) {
      throw new ChatOpError('APPROVAL_STALE', '问题已失效或已被回答')
    }
    const adapter = this.ctx.getAdapter()
    if (adapter === null || adapter.answerQuestion === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持回答问题')
    }

    let response: AdapterQuestionAnswer
    let summary: string | undefined
    if ('cancel' in parsed.data) {
      response = { status: 'cancelled' }
    } else {
      const answers = validateQuestionAnswers(entry.request.questions, parsed.data.answers)
      response = { status: 'answered', answers }
      summary = summarizeQuestionAnswers(entry.request.questions, answers)
    }

    this.pendingQuestions.delete(parsed.data.requestId)
    try {
      await adapter.answerQuestion(entry.nativeRef, response)
    } catch (error) {
      if (error instanceof AdapterConfirmError && error.delivery === 'not-sent') {
        this.pendingQuestions.set(parsed.data.requestId, entry)
        await this.ctx.recordAnswerFailure(error)
        throw new ChatOpError('INTERNAL', `问题回答失败：${(error as Error).message}`)
      }
      await this.ctx.record({
        type: 'question_res',
        requestId: parsed.data.requestId,
        status: 'expired',
        by: 'host',
        summary: CONFIRM_UNKNOWN_NOTE,
      })
      return
    }
    await this.ctx.record({
      type: 'question_res',
      requestId: parsed.data.requestId,
      status: response.status === 'answered' ? 'answered' : 'cancelled',
      by: 'user',
      ...(summary !== undefined ? { summary } : {}),
    })
  }

  private async cancelNativeQuestion(nativeRef: string): Promise<void> {
    const adapter = this.ctx.getAdapter()
    const answerQuestion = adapter?.answerQuestion
    if (answerQuestion === undefined) return
    try {
      await answerQuestion.call(adapter, nativeRef, { status: 'cancelled' })
    } catch (error) {
      this.ctx.logger.warn(`failed to cancel native question: ${(error as Error).message}`)
    }
  }
}
