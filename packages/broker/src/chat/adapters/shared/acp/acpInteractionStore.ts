import type { ChatApprovalDecision, ChatMode, ChatQuestion } from '@starhive/protocol'

import {
  AdapterConfirmError,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type SendPayload,
} from '../../../contracts.js'
import { isRecord } from '../parse.js'
import {
  formatAcpQuestionAnswer,
  parseAcpPermissionRequest,
  type AcpPendingQuestion,
  type PendingPermission,
} from './acpProtocol.js'

export interface AcpInteractionHost {
  engineLabel?: string
  getMode(): ChatMode
  getSessionId(): string | undefined
  isActive(): boolean
  hasActiveTurn(): boolean
  toolPathOf(toolCallId: string): string | undefined
  redact(text: string): string
  writeLine(message: unknown): boolean
  writeLineAwait(message: unknown): Promise<void>
  dispatchSend(payload: SendPayload): Promise<void>
  emitEvent(event: AdapterEvent): void
}

/**
 * 共享 ACP 审批（`session/request_permission`、`bypassPermissions` 直通）与提问（`ask_question`）交互状态机。
 * 供 `agy` 与 `dsh` 等所有 ACP 适配器复用。
 */
export class AcpInteractionStore {
  private readonly pendingPermissions = new Map<string, PendingPermission>()
  private readonly pendingQuestions = new Map<string, AcpPendingQuestion>()
  private readonly emittedQuestionIds = new Set<string>()
  private readonly engineLabel: string

  constructor(private readonly host: AcpInteractionHost) {
    this.engineLabel = host.engineLabel ?? 'acp'
  }

  handleServerRequest(id: string | number, method: string, params: unknown): void {
    if (method !== 'session/request_permission' || !isRecord(params)) {
      // fs / terminal 未声明能力，其余服务端请求不支持：显式回错误，避免引擎悬挂。
      this.host.writeLine({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `unsupported request: ${method}` },
      })
      return
    }
    const key = `${typeof id}:${String(id)}`
    const parsed = parseAcpPermissionRequest(
      key,
      params,
      toolCallId => this.host.toolPathOf(toolCallId),
      text => this.host.redact(text),
    )
    // bypassPermissions（适配层模式）：直接选 allow_once，不向用户弹审批；
    // 等价 CLI `--dangerously-skip-permissions`。无 allow_once 时退回正常审批流。
    if (this.host.getMode() === 'bypassPermissions' && parsed.allowOptionId !== undefined) {
      this.host.writeLine({
        jsonrpc: '2.0',
        id,
        result: { outcome: { outcome: 'selected', optionId: parsed.allowOptionId } },
      })
      return
    }
    if (parsed.approval === null) {
      this.host.writeLine({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } })
      return
    }
    this.pendingPermissions.set(key, {
      id,
      allowOptionId: parsed.allowOptionId,
      rejectOptionId: parsed.rejectOptionId,
    })
    this.host.emitEvent(parsed.approval)
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    const pending = this.pendingPermissions.get(nativeRef)
    if (pending === undefined) {
      throw new AdapterConfirmError(
        'not-sent',
        `${this.engineLabel} adapter has no pending approval ${nativeRef}`,
      )
    }
    const optionId =
      decision === 'once'
        ? pending.allowOptionId
        : decision === 'reject'
          ? pending.rejectOptionId
          : undefined
    if (optionId === undefined) {
      throw new AdapterConfirmError('not-sent', `${this.engineLabel} 审批不支持 ${decision}`)
    }
    this.pendingPermissions.delete(nativeRef)
    try {
      await this.host.writeLineAwait({
        jsonrpc: '2.0',
        id: pending.id,
        result: { outcome: { outcome: 'selected', optionId } },
      })
    } catch (error) {
      if (this.host.isActive()) this.pendingPermissions.set(nativeRef, pending)
      throw new AdapterConfirmError('not-sent', `审批回传未发出：${(error as Error).message}`)
    }
  }

  registerQuestion(id: string, questions: ChatQuestion[]): void {
    if (this.emittedQuestionIds.has(id)) return
    this.emittedQuestionIds.add(id)
    this.pendingQuestions.set(id, { toolCallId: id, questions })
    this.host.emitEvent({
      type: 'question',
      nativeRef: id,
      ownerRef: this.host.getSessionId() ?? `${this.engineLabel}-session`,
      questions,
    })
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    const pending = this.pendingQuestions.get(nativeRef)
    if (pending === undefined) {
      throw new AdapterConfirmError('not-sent', '问题已失效或已被回答')
    }
    this.pendingQuestions.delete(nativeRef)
    if (response.status === 'cancelled') return
    const text = formatAcpQuestionAnswer(pending.questions, response.answers ?? {})
    if (text.length === 0) return
    try {
      await this.host.dispatchSend({
        text,
        ...(this.host.hasActiveTurn() ? { delivery: 'queue' as const } : {}),
      })
    } catch (error) {
      if (this.host.isActive()) this.pendingQuestions.set(nativeRef, pending)
      throw new AdapterConfirmError('not-sent', `问题回答未发出：${(error as Error).message}`)
    }
  }

  /** 用户在输入框直接发新消息时，自动撤销尚未回答的 ask_question 卡片。 */
  cancelQuestions(): void {
    for (const key of this.pendingQuestions.keys()) {
      this.pendingQuestions.delete(key)
      this.host.emitEvent({ type: 'question_cancelled', nativeRef: key })
    }
  }

  /** 中断 / 轮次结束时，未答复的原生审批回 cancelled，并通知 host 失效。 */
  cancelPermissions(): void {
    for (const [key, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(key)
      this.host.writeLine({
        jsonrpc: '2.0',
        id: pending.id,
        result: { outcome: { outcome: 'cancelled' } },
      })
      this.host.emitEvent({ type: 'approval_cancelled', nativeRef: key })
    }
  }

  clear(): void {
    this.pendingPermissions.clear()
    this.pendingQuestions.clear()
    this.emittedQuestionIds.clear()
  }
}
