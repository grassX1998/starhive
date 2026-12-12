import {
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_CHAT_TEXT_CHARS,
  MAX_PENDING_APPROVALS,
  chatApproveV3BodySchema,
  isChatModeFor,
  type ChatApprovalBatchGetResponse,
  type ChatApprovalDecision,
  type ChatApproveBatchResponse,
  type ChatBlobRef,
  type ChatMode,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import type { SafeReadAutoApproveResolution } from '../approvalPolicy.js'
import {
  fitApprovalRequest,
  nextApprovalRequestId,
  type AdapterApprovalEvent,
} from '../approvals.js'
import {
  AdapterConfirmError,
  type AdapterEvent,
  type EngineAdapter,
} from '../contracts.js'
import { ChatOpError } from '../errors.js'
import {
  isApprovalDecision,
  type ChatApprovalRequestEvent,
  type ChatMeta,
  type ReconstructedChat,
} from '../log.js'
import { isRecord, type ChatApproveInput } from '../wire.js'
import { buildHostApprovalBatchResponse, executeHostApproveBatch } from './batchApproval.js'
import {
  buildPlanApproval,
  buildProposalApproval,
  proposalBaseChanged,
  reproposeAfterBaseChange,
  type HostProposalHelperContext,
} from './editProposal.js'
import { nowIso } from './helpers.js'
import { HostQuestionStore } from './questions.js'
import { evaluateSafeReadAutoApprove, evaluateShellPreCheck } from './shellPreCheck.js'
import {
  CONFIRM_UNKNOWN_NOTE,
  HOST_EXIT_NOTE,
  PROPOSAL_BASE_CHANGED_NOTE,
  type PendingApproval,
} from './types.js'

export interface HostInteractionContext {
  logger: Logger
  getInstance: () => string
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getAdapter: () => EngineAdapter | null
  persistMetaInBarrier: () => Promise<void>
  record: (event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)) => Promise<void>
  putBlobToChat: (
    bytes: Uint8Array,
    mime: string,
    source?: { seq?: number; requestId?: string },
  ) => Promise<ChatBlobRef>
  /** 解析当前项目（或全局）的 safe_read 自动放行开关；缺省默认开启。 */
  resolveSafeReadAutoApprove?: (projectPath?: string) => SafeReadAutoApproveResolution
}

/** 审批、编辑提案、计划审阅与问题卡的单写者状态机。 */
export class HostInteractionController {
  private readonly pending = new Map<string, PendingApproval>()
  private readonly questions: HostQuestionStore
  private readonly proposalCtx: HostProposalHelperContext
  private approvalCounter = 0

  constructor(private readonly ctx: HostInteractionContext) {
    this.questions = new HostQuestionStore({
      logger: ctx.logger,
      getMeta: ctx.getMeta,
      getAdapter: ctx.getAdapter,
      getApprovalPendingCount: () => this.pending.size,
      nextRequestId: () => this.nextRequestId(),
      record: ctx.record,
      recordAnswerFailure: error => this.recordAnswerFailure(error),
    })
    this.proposalCtx = {
      logger: ctx.logger,
      getMeta: ctx.getMeta,
      getState: ctx.getState,
      getAdapter: ctx.getAdapter,
      record: ctx.record,
      putBlobToChat: ctx.putBlobToChat,
      nextRequestId: () => this.nextRequestId(),
      registerPending: (requestId, entry) => {
        this.pending.set(requestId, entry)
      },
    }
  }

  private nextRequestId(): string {
    return nextApprovalRequestId(this.ctx.getInstance(), ++this.approvalCounter)
  }

  seedPendingFromState(statePending: ReadonlyMap<string, ChatApprovalRequestEvent>): void {
    for (const [requestId, request] of statePending) {
      this.pending.set(requestId, { request, nativeRef: '' })
    }
  }

  takePendingForEngineExit(): ChatStreamEvent[] {
    const entries: ChatStreamEvent[] = []
    for (const [requestId] of this.pending) {
      entries.push({
        type: 'approval_res',
        requestId,
        status: 'expired',
        by: 'host',
        note: HOST_EXIT_NOTE,
      })
    }
    this.pending.clear()
    entries.push(...this.questions.takeForEngineExit())
    return entries
  }

  takePendingIdsForClose(): { approvalIds: string[]; questionIds: string[] } {
    const approvalIds = [...this.pending.keys()]
    this.pending.clear()
    const questionIds = this.questions.takeIdsForClose()
    return { approvalIds, questionIds }
  }

  async handleAdapterApproval(approval: AdapterApprovalEvent): Promise<void> {
    if (this.ctx.getState() === null) return
    const requestId = this.nextRequestId()

    if (approval.kind === 'plan') {
      if (approval.plan === undefined || approval.plan.text.trim().length === 0) {
        return this.handleAdapterApproval({ ...approval, kind: 'tool', plan: undefined })
      }
      const built = await buildPlanApproval(this.proposalCtx, requestId, approval, approval.plan)
      if (
        built === null ||
        this.pending.size + this.questions.size >= MAX_PENDING_APPROVALS ||
        Buffer.byteLength(JSON.stringify(built), 'utf8') > MAX_APPROVAL_REQUEST_BYTES
      ) {
        await this.answerAdapter(approval.nativeRef, 'reject').catch(error =>
          this.recordAnswerFailure(error),
        )
        await this.ctx.record({
          type: 'notice',
          level: 'warn',
          code: 'plan_rejected',
          message: '计划审阅请求过大或待确认请求过多，已取消',
        })
        return
      }
      this.pending.set(requestId, { request: built, nativeRef: approval.nativeRef })
      await this.ctx.record(built)
      return
    }

    if (approval.kind === 'edit') {
      if (approval.proposal === undefined) {
        await this.answerAdapter(approval.nativeRef, 'reject').catch(error =>
          this.recordAnswerFailure(error),
        )
        await this.ctx.record({
          type: 'notice',
          level: 'warn',
          code: 'proposal_missing',
          message: '编辑提案缺少底稿描述，已取消该请求',
        })
        return
      }
      const built = await buildProposalApproval(
        this.proposalCtx,
        requestId,
        approval,
        approval.proposal,
      )
      if (
        built === null ||
        this.pending.size + this.questions.size >= MAX_PENDING_APPROVALS ||
        Buffer.byteLength(JSON.stringify(built.request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES
      ) {
        await this.answerAdapter(approval.nativeRef, 'reject').catch(error =>
          this.recordAnswerFailure(error),
        )
        await this.ctx.record({
          type: 'notice',
          level: 'warn',
          code: 'proposal_rejected',
          message: '编辑提案过大或待确认请求过多，已取消',
        })
        return
      }
      this.pending.set(requestId, {
        request: built.request,
        nativeRef: approval.nativeRef,
        proposal: built.proposal,
      })
      await this.ctx.record(built.request)
      return
    }

    const commandText = approval.command?.trim()
    const preCheck =
      commandText !== undefined && commandText.length > 0
        ? evaluateShellPreCheck(commandText, {
            workspaceCwd: this.ctx.getMeta()?.cwd,
            commandCwd: approval.target,
          })
        : null

    if (preCheck !== null && preCheck.blocked) {
      const blockedRequest = fitApprovalRequest(requestId, approval, {
        reason: preCheck.summary,
        defaultToNo: true,
      })
      this.ctx.logger.warn(
        `shell pre-check blocked approval ${requestId} (${approval.tool}): ${preCheck.hits.map(hit => hit.ruleId).join(',')}`,
      )
      await this.ctx.record(blockedRequest)
      await this.ctx.record({
        type: 'approval_res',
        requestId,
        status: 'decided',
        decision: 'reject',
        by: 'host',
        note: preCheck.summary.slice(0, MAX_CHAT_TEXT_CHARS),
      })
      await this.ctx.record({
        type: 'notice',
        level: 'warn',
        code: 'shell_guard_blocked',
        message: preCheck.summary.slice(0, MAX_CHAT_TEXT_CHARS),
      })
      await this.answerAdapter(approval.nativeRef, 'reject', {
        message: preCheck.summary,
      }).catch(error => this.recordAnswerFailure(error))
      return
    }

    if (
      commandText !== undefined &&
      commandText.length > 0 &&
      approval.choices.includes('once') &&
      preCheck !== null &&
      preCheck.category === 'safe_read'
    ) {
      const safeReadVerdict = evaluateSafeReadAutoApprove(commandText, {
        workspaceCwd: this.ctx.getMeta()?.cwd,
        commandCwd: approval.target,
      })
      if (safeReadVerdict.allowed) {
        const meta = this.ctx.getMeta()
        const projectPath = meta?.projectPath ?? meta?.cwd
        const policy = this.ctx.resolveSafeReadAutoApprove?.(projectPath) ?? {
          enabled: true,
          source: 'global' as const,
        }
        const cmdPreview = commandText.replace(/\s+/g, ' ').slice(0, 160)
        if (policy.enabled) {
          try {
            await this.answerAdapter(approval.nativeRef, 'once')
            const autoNote = 'safe_read 自动放行（封闭只读白名单）'
            const autoRequest = fitApprovalRequest(requestId, approval, { reason: autoNote })
            this.ctx.logger.info(
              `safe_read auto-approved approval ${requestId} (chat=${meta?.chatId ?? 'unknown'}, tool=${approval.tool}, source=${policy.source}): ${cmdPreview}`,
            )
            await this.ctx.record(autoRequest)
            await this.ctx.record({
              type: 'approval_res',
              requestId,
              status: 'decided',
              decision: 'once',
              by: 'host',
              note: autoNote,
            })
            return
          } catch (error) {
            this.ctx.logger.warn(
              `safe_read auto-approve fallback to manual for ${requestId}: ${(error as Error).message}`,
            )
          }
        } else {
          this.ctx.logger.info(
            `safe_read auto-approve skipped (disabled by ${policy.source} policy) for ${requestId} (${approval.tool}): ${cmdPreview}`,
          )
        }
      }
    }

    const effectiveApproval: AdapterApprovalEvent =
      preCheck !== null && preCheck.category === 'high_risk'
        ? {
            ...approval,
            summary: approval.summary.startsWith('[高风险]')
              ? approval.summary
              : `[高风险] ${approval.summary}`,
            // 高风险命令移除「本会话都允许」，避免误授会话级放行
            choices: approval.choices.includes('once')
              ? approval.choices.filter(choice => choice !== 'session')
              : approval.choices,
          }
        : approval

    const request = fitApprovalRequest(
      requestId,
      effectiveApproval,
      preCheck !== null && preCheck.category === 'high_risk'
        ? { reason: preCheck.summary, defaultToNo: true }
        : undefined,
    )
    if (
      this.pending.size + this.questions.size >= MAX_PENDING_APPROVALS ||
      Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES
    ) {
      await this.ctx.record(request)
      await this.ctx.record({
        type: 'approval_res',
        requestId,
        status: 'decided',
        decision: 'reject',
        by: 'host',
        note: '待确认请求过多',
      })
      await this.answerAdapter(approval.nativeRef, 'reject').catch(error =>
        this.recordAnswerFailure(error),
      )
      return
    }
    this.pending.set(requestId, { request, nativeRef: approval.nativeRef })
    await this.ctx.record(request)
  }

  handleAdapterQuestion(event: Extract<AdapterEvent, { type: 'question' }>): Promise<void> {
    return this.questions.handleAdapterQuestion(event)
  }

  expireQuestionByNativeRef(nativeRef: string, note: string): Promise<void> {
    return this.questions.expireByNativeRef(nativeRef, note)
  }

  async expireByNativeRef(nativeRef: string, note: string): Promise<void> {
    for (const [requestId, entry] of this.pending) {
      if (entry.nativeRef !== nativeRef) continue
      this.pending.delete(requestId)
      await this.ctx.record({
        type: 'approval_res',
        requestId,
        status: 'expired',
        by: 'host',
        note,
      })
      return
    }
  }

  async opApprove(body: unknown): Promise<void> {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
    const clientProto = body.clientProto === 3 ? 3 : 2

    let requestId: string
    let decision: ChatApprovalDecision
    let note: string | undefined
    let proposalId: string | undefined
    let editedText: string | undefined
    let nextMode: ChatMode | undefined
    const v3Shape =
      clientProto === 3 ||
      'message' in body ||
      'edited' in body ||
      'proposalId' in body ||
      'nextMode' in body
    if (v3Shape) {
      const parsed = chatApproveV3BodySchema.safeParse({ chatId: meta.chatId, ...body })
      if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
      if (clientProto === 2) {
        throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
      }
      requestId = parsed.data.requestId
      decision = parsed.data.decision
      proposalId = parsed.data.proposalId
      editedText = parsed.data.edited?.text
      nextMode = parsed.data.nextMode
      if (parsed.data.message !== undefined) note = parsed.data.message.slice(0, MAX_CHAT_TEXT_CHARS)
    } else {
      const input = body as unknown as ChatApproveInput
      if (typeof input.requestId !== 'string' || !isApprovalDecision(input.decision)) {
        throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
      }
      requestId = input.requestId
      decision = input.decision
    }

    const entry = this.pending.get(requestId)
    if (entry === undefined) {
      throw new ChatOpError('APPROVAL_STALE', '审批已失效或已被处理')
    }
    if (clientProto === 2 && (entry.request.kind === 'edit' || entry.request.kind === 'plan')) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '该审批需要协商 chat.v3 才能处理')
    }
    if (!entry.request.choices.includes(decision)) {
      throw new ChatOpError('BAD_REQUEST', `decision ${decision} is not offered`)
    }

    if (entry.request.kind === 'plan') {
      if (editedText !== undefined) {
        if (entry.request.plan?.editable !== true) {
          throw new ChatOpError('BAD_REQUEST', '该计划不允许编辑后批准')
        }
        if (decision === 'reject') {
          throw new ChatOpError('BAD_REQUEST', '拒绝时不能携带编辑内容')
        }
      }
      if (nextMode !== undefined) {
        if (decision === 'reject') {
          throw new ChatOpError('BAD_REQUEST', '拒绝计划时不能指定 nextMode')
        }
        const allowedPlanModes = meta.engine === 'claude' ? ['default', 'acceptEdits'] : []
        if (
          !isChatModeFor(meta.engine, nextMode) ||
          (allowedPlanModes.length > 0 && !allowedPlanModes.includes(nextMode))
        ) {
          throw new ChatOpError('BAD_REQUEST', `计划批准不支持切换到模式 ${nextMode}`)
        }
      }
    } else if (nextMode !== undefined) {
      throw new ChatOpError('BAD_REQUEST', 'nextMode 仅适用于计划审阅批准')
    }

    if (entry.proposal !== undefined) {
      if (proposalId === undefined || proposalId !== entry.proposal.proposalId) {
        throw new ChatOpError('APPROVAL_STALE', '提案已变化，请刷新后重试')
      }
      if (editedText !== undefined) {
        if (!entry.proposal.editable) {
          throw new ChatOpError('BAD_REQUEST', '该提案不允许编辑后接受')
        }
        if (decision === 'reject') {
          throw new ChatOpError('BAD_REQUEST', '拒绝时不能携带编辑内容')
        }
      }
      if (decision !== 'reject' && (await proposalBaseChanged(meta.cwd, entry.proposal))) {
        await this.expireApproval(requestId, entry, PROPOSAL_BASE_CHANGED_NOTE)
        await reproposeAfterBaseChange(this.proposalCtx, requestId, entry)
        return
      }
    }

    this.pending.delete(requestId)
    meta.pendingNativeConfirms.push(requestId)
    await this.ctx.persistMetaInBarrier()
    try {
      await this.answerAdapter(entry.nativeRef, decision, {
        ...(editedText !== undefined ? { editedText } : {}),
        ...(note !== undefined ? { message: note } : {}),
      })
    } catch (error) {
      await this.clearNativeConfirm(requestId)
      if (error instanceof AdapterConfirmError && error.delivery === 'not-sent') {
        this.pending.set(requestId, entry)
        await this.recordAnswerFailure(error)
        throw new ChatOpError('INTERNAL', `审批回传失败：${(error as Error).message}`)
      }
      await this.ctx.record({
        type: 'approval_res',
        requestId,
        status: 'expired',
        by: 'host',
        note: CONFIRM_UNKNOWN_NOTE,
        ...this.requestKindField(entry.request),
      })
      return
    }
    await this.ctx.record({
      type: 'approval_res',
      requestId,
      status: 'decided',
      decision,
      by: 'user',
      ...(note !== undefined && decision === 'reject' ? { note } : {}),
      ...this.requestKindField(entry.request),
    })
    await this.clearNativeConfirm(requestId)
    const adapter = this.ctx.getAdapter()
    const state = this.ctx.getState()
    if (
      entry.request.kind === 'plan' &&
      decision !== 'reject' &&
      nextMode !== undefined &&
      adapter !== null
    ) {
      await adapter.setMode(nextMode)
      meta.mode = nextMode
      meta.updatedAt = nowIso()
      if (state !== null) state.mode = nextMode
      await this.ctx.persistMetaInBarrier()
      await this.ctx.record({ type: 'mode_changed', mode: nextMode })
    }
  }

  opAnswer(body: unknown): Promise<void> {
    return this.questions.opAnswer(body)
  }

  getApprovalBatch(): ChatApprovalBatchGetResponse {
    const meta = this.ctx.getMeta()
    if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    return buildHostApprovalBatchResponse(meta.chatId, this.pending)
  }

  opApproveBatch(body: unknown): Promise<ChatApproveBatchResponse> {
    return executeHostApproveBatch(
      {
        logger: this.ctx.logger,
        getMeta: this.ctx.getMeta,
        pending: this.pending,
        applySingle: input => this.opApprove(input),
      },
      body,
    )
  }

  private async answerAdapter(
    nativeRef: string,
    decision: ChatApprovalDecision,
    extra?: { editedText?: string; message?: string },
  ): Promise<void> {
    const adapter = this.ctx.getAdapter()
    if (adapter === null) throw new Error('引擎运行时不可用')
    await adapter.answer(nativeRef, decision, extra)
  }

  private async recordAnswerFailure(error: unknown): Promise<void> {
    await this.ctx.record({
      type: 'error',
      kind: 'engine',
      message: `审批回传失败：${(error as Error).message}`,
    })
  }

  private requestKindField(request: ChatApprovalRequestEvent): { requestKind?: 'edit' | 'plan' } {
    return request.kind === 'edit' || request.kind === 'plan'
      ? { requestKind: request.kind }
      : {}
  }

  private async clearNativeConfirm(requestId: string): Promise<void> {
    const meta = this.ctx.getMeta()
    if (meta === null) return
    meta.pendingNativeConfirms = meta.pendingNativeConfirms.filter(item => item !== requestId)
    await this.ctx.persistMetaInBarrier()
  }

  private async expireApproval(
    requestId: string,
    entry: PendingApproval,
    note: string,
  ): Promise<void> {
    this.pending.delete(requestId)
    await this.ctx.record({
      type: 'approval_res',
      requestId,
      status: 'expired',
      by: 'host',
      note,
      ...this.requestKindField(entry.request),
    })
  }
}
