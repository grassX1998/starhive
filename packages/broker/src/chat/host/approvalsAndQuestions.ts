import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve as resolvePath } from 'node:path'

import {
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_CHAT_INTERACTION_EVENT_BYTES,
  MAX_CHAT_TEXT_CHARS,
  MAX_PENDING_APPROVALS,
  chatAnswerBodySchema,
  chatApproveV3BodySchema,
  chatQuestionRequestEventSchema,
  isChatModeFor,
  type ChatApprovalDecision,
  type ChatBlobRef,
  type ChatMode,
  type ChatQuestionRequestEvent,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import {
  fitApprovalRequest,
  nextApprovalRequestId,
  type AdapterApprovalEvent,
} from '../approvals.js'
import {
  AdapterConfirmError,
  type AdapterApprovalPlan,
  type AdapterApprovalProposal,
  type AdapterEvent,
  type AdapterQuestionAnswer,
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
import { nowIso, summarizeQuestionAnswers, validateQuestionAnswers } from './helpers.js'
import {
  CONFIRM_UNKNOWN_NOTE,
  HOST_EXIT_NOTE,
  PROPOSAL_BASE_CHANGED_NOTE,
  type PendingApproval,
  type PendingProposal,
  type PendingQuestion,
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
}

/** 审批、编辑提案、计划审阅与问题卡的单写者状态机。 */
export class HostInteractionController {
  private readonly pending = new Map<string, PendingApproval>()
  private readonly pendingQuestions = new Map<string, PendingQuestion>()
  private approvalCounter = 0

  constructor(private readonly ctx: HostInteractionContext) {}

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
    for (const [requestId] of this.pendingQuestions) {
      entries.push({
        type: 'question_res',
        requestId,
        status: 'expired',
        by: 'host',
        summary: HOST_EXIT_NOTE,
      })
    }
    this.pending.clear()
    this.pendingQuestions.clear()
    return entries
  }

  takePendingIdsForClose(): { approvalIds: string[]; questionIds: string[] } {
    const approvalIds = [...this.pending.keys()]
    const questionIds = [...this.pendingQuestions.keys()]
    this.pending.clear()
    this.pendingQuestions.clear()
    return { approvalIds, questionIds }
  }

  async handleAdapterApproval(approval: AdapterApprovalEvent): Promise<void> {
    if (this.ctx.getState() === null) return
    const requestId = nextApprovalRequestId(this.ctx.getInstance(), ++this.approvalCounter)

    if (approval.kind === 'plan') {
      // V4/V12：无计划文件或归属不明（无 plan 描述或正文为空）时，不出「已审阅该计划」的批准，退回普通权限卡。
      if (approval.plan === undefined || approval.plan.text.trim().length === 0) {
        return this.handleAdapterApproval({ ...approval, kind: 'tool', plan: undefined })
      }
      const built = await this.buildPlanApproval(requestId, approval, approval.plan)
      if (
        built === null ||
        this.pending.size + this.pendingQuestions.size >= MAX_PENDING_APPROVALS ||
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
      this.pending.set(requestId, {
        request: built,
        nativeRef: approval.nativeRef,
      })
      await this.ctx.record(built)
      return
    }

    // chat.v3 第二批：edit 提案。缺提案时无法给出可审阅的卡片，直接按引擎不支持的
    // 路径拒绝原生请求并写 notice，不留下无解 pending。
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
      const built = await this.buildProposalApproval(requestId, approval, approval.proposal)
      if (
        built === null ||
        this.pending.size + this.pendingQuestions.size >= MAX_PENDING_APPROVALS ||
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

    const request = fitApprovalRequest(requestId, approval)
    if (
      this.pending.size + this.pendingQuestions.size >= MAX_PENDING_APPROVALS ||
      Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES
    ) {
      // 超限/超长：仍写 req+res 以保持引用完整，但立即以 host 身份拒绝，pending 有界。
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

  /**
   * 把 adapter 的提案描述转成协议 `approval_req{kind:'edit'}`：
   * 完整 patch 存 blob 填 `patchRef`，preview 截断到事件 8 KiB 预算内；
   * 底稿哈希留 host 内部（客户端只回 proposalId）。
   */
  private async buildProposalApproval(
    requestId: string,
    approval: AdapterApprovalEvent,
    source: AdapterApprovalProposal,
  ): Promise<{ request: ChatApprovalRequestEvent; proposal: PendingProposal } | null> {
    const proposalId = `${requestId}-p`
    const path = source.path.slice(0, 2000)
    const tool = source.tool.slice(0, 128)
    let patchRef: ChatBlobRef | undefined
    if (source.patch !== undefined && source.patch.length > 0) {
      try {
        patchRef = await this.ctx.putBlobToChat(
          Buffer.from(source.patch, 'utf8'),
          'text/x-diff; charset=utf-8',
          { requestId },
        )
      } catch (error) {
        this.ctx.logger.warn(`failed to store proposal patch as blob: ${(error as Error).message}`)
      }
    }
    const baseHash =
      source.baseState === 'present'
        ? (source.baseHash ?? (await this.hashProposalBase(path)))
        : undefined
    const previewLimit = 4000
    let preview = (source.preview ?? source.patch ?? '').slice(0, previewLimit)
    const build = (): ChatApprovalRequestEvent => ({
      type: 'approval_req',
      requestId,
      kind: 'edit',
      tool,
      summary: approval.summary.slice(0, 500) || '修改文件',
      target: path,
      choices: [...approval.choices],
      proposal: {
        proposalId,
        path,
        added: source.added,
        removed: source.removed,
        preview,
        ...(patchRef !== undefined ? { patchRef } : {}),
        baseState: source.baseState,
        editable: source.editable,
      },
    })
    let request = build()
    while (
      Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES &&
      preview.length > 0
    ) {
      preview = preview.slice(0, Math.floor(preview.length / 2))
      request = build()
    }
    if (Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES) {
      return null
    }
    return {
      request,
      proposal: {
        proposalId,
        path,
        tool,
        baseState: source.baseState,
        ...(baseHash !== undefined ? { baseHash } : {}),
        editable: source.editable,
      },
    }
  }

  /**
   * 把 adapter 的计划描述转成协议 `approval_req{kind:'plan'}`（V4/V12）：
   * 完整正文冻结为 blob 填 `plan.ref`，内联 `plan.text` 裁剪到 8 KiB 事件预算内。
   */
  private async buildPlanApproval(
    requestId: string,
    approval: AdapterApprovalEvent,
    source: AdapterApprovalPlan,
  ): Promise<ChatApprovalRequestEvent | null> {
    const tool = approval.tool.slice(0, 128)
    const path =
      source.path !== undefined && source.path.length > 0 ? source.path.slice(0, 2000) : undefined
    let ref: ChatBlobRef | undefined
    if (source.text.length > 0) {
      try {
        ref = await this.ctx.putBlobToChat(
          Buffer.from(source.text, 'utf8'),
          'text/markdown; charset=utf-8',
          { requestId },
        )
      } catch (error) {
        this.ctx.logger.warn(`failed to store plan as blob: ${(error as Error).message}`)
      }
    }
    let preview = source.text.slice(0, 4000)
    const build = (): ChatApprovalRequestEvent => ({
      type: 'approval_req',
      requestId,
      kind: 'plan',
      tool,
      summary: approval.summary.slice(0, 500) || '审阅实现计划',
      ...(path !== undefined ? { target: path } : {}),
      choices: [...approval.choices],
      plan: {
        text: preview,
        ...(ref !== undefined ? { ref } : {}),
        ...(path !== undefined ? { path } : {}),
        editable: source.editable,
      },
    })
    let request = build()
    while (
      Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES &&
      preview.length > 0
    ) {
      preview = preview.slice(0, Math.floor(preview.length / 2))
      request = build()
    }
    if (Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES) {
      return null
    }
    return request
  }

  private proposalPath(path: string): string {
    const cwd = this.ctx.getMeta()?.cwd ?? process.cwd()
    return isAbsolute(path) ? path : resolvePath(cwd, path)
  }

  private async hashProposalBase(path: string): Promise<string | undefined> {
    try {
      const data = await readFile(this.proposalPath(path))
      return createHash('sha256').update(data).digest('hex')
    } catch {
      return undefined
    }
  }

  /**
   * 审批回传前重新比对磁盘底稿（存在性 + sha256）。失败时返回变化说明。
   * `absent` 的提案要求文件仍不存在；`present` 要求文件存在且哈希一致。
   */
  private async proposalBaseChanged(proposal: PendingProposal): Promise<boolean> {
    let exists = true
    let hash: string | undefined
    try {
      const data = await readFile(this.proposalPath(proposal.path))
      hash = createHash('sha256').update(data).digest('hex')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false
      else return true
    }
    if (proposal.baseState === 'absent') return exists
    if (!exists) return true
    if (proposal.baseHash === undefined) return false
    return hash !== proposal.baseHash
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
    const requestId = nextApprovalRequestId(this.ctx.getInstance(), ++this.approvalCounter)
    const request: ChatQuestionRequestEvent = {
      type: 'question_req',
      requestId,
      ownerRef: event.ownerRef,
      questions: event.questions,
    }
    const overLimit =
      this.pending.size + this.pendingQuestions.size >= MAX_PENDING_APPROVALS ||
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

  async expireQuestionByNativeRef(nativeRef: string, note: string): Promise<void> {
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
        // V1 上行约束：v2 窗口不得使用 v3 专属字段。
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
    // V1 上行约束：v2 窗口不能处理 v3 专属的 edit/plan 请求；不消费，留给 v3 窗口。
    if (clientProto === 2 && (entry.request.kind === 'edit' || entry.request.kind === 'plan')) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '该审批需要协商 chat.v3 才能处理')
    }
    if (!entry.request.choices.includes(decision)) {
      // 非法 choice 不消费。
      throw new ChatOpError('BAD_REQUEST', `decision ${decision} is not offered`)
    }

    // 计划审阅（V4/V12）：支持编辑计划后批准（updatedInput.plan）与串行段原子切换 nextMode。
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

    // 单次提案审阅（V4）：proposalId 必须匹配；编辑后接受只在 editable:true 时允许。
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
      // 回传 allow 前重新比对底稿：变了就作废旧请求，尝试重新提案。
      if (decision !== 'reject' && (await this.proposalBaseChanged(entry.proposal))) {
        await this.expireApproval(requestId, entry, PROPOSAL_BASE_CHANGED_NOTE)
        await this.reproposeAfterBaseChange(requestId, entry)
        return
      }
    }

    // 先同步消费，保证并发决定只有第一个生效。
    this.pending.delete(requestId)
    meta.pendingNativeConfirms.push(requestId)
    await this.ctx.persistMetaInBarrier()
    try {
      // 只有原生回传成功后才写 approval_res(decided) 并 ACK。
      await this.answerAdapter(entry.nativeRef, decision, {
        ...(editedText !== undefined ? { editedText } : {}),
        ...(note !== undefined ? { message: note } : {}),
      })
    } catch (error) {
      await this.clearNativeConfirm(requestId)
      // 确定未发出：恢复 pending，用户可重试；可能已送达：记 expired，不自动重发。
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
    // V4：计划批准带 nextMode 时，在串行段内把回传和切换模式一起原子完成。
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

    // 同步消费：并发窗口只有第一个生效。
    this.pendingQuestions.delete(parsed.data.requestId)
    try {
      await adapter.answerQuestion(entry.nativeRef, response)
    } catch (error) {
      if (error instanceof AdapterConfirmError && error.delivery === 'not-sent') {
        this.pendingQuestions.set(parsed.data.requestId, entry)
        await this.recordAnswerFailure(error)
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

  /** 原生回传给引擎；失败必须抛给调用方，由调用方决定是否保留 pending。 */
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

  /**
   * 底稿变化后尝试重新提案（V4）：适配器实现 `repropose` 且返回新提案时，用新
   * requestId / proposalId 重新发起；否则写 notice，明确不自动重发。
   */
  private async reproposeAfterBaseChange(
    previousRequestId: string,
    entry: PendingApproval,
  ): Promise<void> {
    const adapter = this.ctx.getAdapter()
    const state = this.ctx.getState()
    const repropose = adapter?.repropose
    let proposal: AdapterApprovalProposal | null = null
    if (repropose !== undefined) {
      try {
        proposal = await repropose.call(adapter, entry.nativeRef)
      } catch (error) {
        this.ctx.logger.warn(`adapter repropose failed: ${(error as Error).message}`)
      }
    }
    if (state === null || proposal === null) {
      await this.ctx.record({
        type: 'notice',
        level: 'warn',
        code: 'proposal_base_changed',
        message: '文件已变化，原修改提案已失效，请重新发起',
      })
      return
    }
    if (state.pending.size + state.questions.size >= MAX_PENDING_APPROVALS) {
      await this.ctx.record({
        type: 'notice',
        level: 'warn',
        code: 'proposal_base_changed',
        message: '文件已变化且待确认请求过多，请稍后重新发起',
      })
      return
    }
    const requestId = nextApprovalRequestId(this.ctx.getInstance(), ++this.approvalCounter)
    const approval: AdapterApprovalEvent = {
      type: 'approval',
      nativeRef: entry.nativeRef,
      kind: 'edit',
      tool: entry.proposal?.tool ?? entry.request.tool,
      summary: entry.request.summary,
      choices: [...entry.request.choices],
      proposal,
    }
    const built = await this.buildProposalApproval(requestId, approval, proposal)
    if (built === null) {
      await this.ctx.record({
        type: 'notice',
        level: 'warn',
        code: 'proposal_base_changed',
        message: '新提案过大，已取消；请重新发起',
      })
      return
    }
    this.pending.set(requestId, {
      request: built.request,
      nativeRef: entry.nativeRef,
      proposal: built.proposal,
    })
    await this.ctx.record(built.request)
    this.ctx.logger.debug(`reproposed edit approval ${previousRequestId} -> ${requestId}`)
  }
}
