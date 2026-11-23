import { readFile } from 'node:fs/promises'

import type { ChatApprovalDecision } from '@starhive/protocol'

import {
  AdapterConfirmError,
  type AdapterApprovalPlan,
  type AdapterApprovalProposal,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type AnswerExtra,
} from '../../contracts.js'
import { buildUnifiedDiff } from '../shared/diff.js'
import {
  TOOL_DETAIL_TEXT_LIMIT,
  approvalKey,
  buildClaudeQuestions,
  describeApproval,
  errorMessage,
  isNodeError,
  isObject,
  isPlanFileInConfig,
  resolveUserPath,
  sha256Hex,
  stringField,
} from './helpers.js'
import type { PendingApproval, PendingQuestion } from './types.js'

export interface ClaudeApprovalManagerDeps {
  getCwd: () => string
  getConfigDir: () => string
  getSessionId: () => string | undefined
  getChatId: () => string
  getTurnWrittenPlanPath: () => string | undefined
  isRunning: () => boolean
  emit: (event: AdapterEvent) => void
  redact: (text: string) => string
  writeControlResponse: (requestId: string, response: Record<string, unknown>) => void
  writeControlResponseAwait: (requestId: string, response: Record<string, unknown>) => Promise<void>
}

/** 处理 Claude `can_use_tool` 审批、Edit/Write 提案重算、ExitPlanMode 计划审阅与 AskUserQuestion。 */
export class ClaudeApprovalManager {
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly pendingQuestions = new Map<string, PendingQuestion>()
  private readonly sessionAllowed = new Set<string>()

  constructor(private readonly deps: ClaudeApprovalManagerDeps) {}

  clear(): void {
    this.pendingApprovals.clear()
    this.pendingQuestions.clear()
  }

  cancel(requestId: string): void {
    if (this.pendingApprovals.delete(requestId)) {
      this.deps.emit({ type: 'approval_cancelled', nativeRef: requestId })
    } else if (this.pendingQuestions.delete(requestId)) {
      this.deps.emit({ type: 'question_cancelled', nativeRef: requestId })
    }
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision, extra?: AnswerExtra): Promise<void> {
    const pending = this.pendingApprovals.get(nativeRef)
    if (pending === undefined) {
      throw new Error(`claude adapter has no pending approval ${nativeRef}`)
    }

    let response: Record<string, unknown>
    let rememberSession = false
    if (decision === 'reject') {
      const message =
        extra?.message !== undefined && extra.message.trim().length > 0
          ? extra.message.slice(0, TOOL_DETAIL_TEXT_LIMIT)
          : '用户已拒绝该操作'
      response = { behavior: 'deny', message }
    } else {
      let updatedInput = pending.input
      if (extra?.editedText !== undefined) {
        if (pending.tool === 'Edit') {
          updatedInput = { ...pending.input, new_string: extra.editedText }
        } else if (pending.tool === 'Write') {
          updatedInput = { ...pending.input, content: extra.editedText }
        } else if (pending.tool === 'ExitPlanMode') {
          updatedInput = { ...pending.input, plan: extra.editedText }
        }
      }
      response = { behavior: 'allow', updatedInput }
      if (decision === 'session' && !pending.suppressAlwaysAllow) {
        const sessionSuggestions = pending.suggestions.filter(
          suggestion => isObject(suggestion) && suggestion['destination'] === 'session',
        )
        if (sessionSuggestions.length > 0) {
          response.updatedPermissions = sessionSuggestions
        } else {
          rememberSession = true
        }
      }
    }
    if (pending.toolUseID !== undefined) response.toolUseID = pending.toolUseID

    try {
      await this.deps.writeControlResponseAwait(nativeRef, response)
    } catch (error) {
      if (this.deps.isRunning()) {
        this.pendingApprovals.set(nativeRef, pending)
      }
      throw new AdapterConfirmError('not-sent', `审批回传未发出：${errorMessage(error)}`)
    }
    this.pendingApprovals.delete(nativeRef)
    if (rememberSession) this.sessionAllowed.add(approvalKey(pending.tool, pending.input))
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    const pending = this.pendingQuestions.get(nativeRef)
    if (pending === undefined) {
      throw new Error(`claude adapter has no pending question ${nativeRef}`)
    }

    let native: Record<string, unknown>
    if (response.status === 'cancelled') {
      native = { behavior: 'deny', message: '用户已取消该问题' }
    } else {
      const answers: Record<string, string> = {}
      for (const entry of pending.questionEntries) {
        const values = response.answers?.[entry.key]
        if (values === undefined || values.length === 0) continue
        answers[entry.text] = values.join(', ')
      }
      native = {
        behavior: 'allow',
        updatedInput: { questions: pending.input['questions'], answers },
      }
    }
    if (pending.toolUseID !== undefined) native.toolUseID = pending.toolUseID

    try {
      await this.deps.writeControlResponseAwait(nativeRef, native)
    } catch (error) {
      if (this.deps.isRunning()) {
        this.pendingQuestions.set(nativeRef, pending)
      }
      throw new AdapterConfirmError('not-sent', `问题回答未发出：${errorMessage(error)}`)
    }
    this.pendingQuestions.delete(nativeRef)
  }

  async repropose(nativeRef: string): Promise<AdapterApprovalProposal | null> {
    const pending = this.pendingApprovals.get(nativeRef)
    if (pending === undefined) return null
    if (pending.tool !== 'Edit' && pending.tool !== 'Write') return null
    return this.buildApprovalProposal(pending.tool, pending.input, true)
  }

  handleControlRequest(frame: Record<string, unknown>): void {
    const requestId = frame['request_id']
    const request = frame['request']
    if (typeof requestId !== 'string' || !isObject(request)) return
    if (request['subtype'] !== 'can_use_tool') return

    const tool = typeof request['tool_name'] === 'string' ? request['tool_name'] : 'unknown'
    const input = isObject(request['input']) ? request['input'] : {}
    const suggestions = Array.isArray(request['permission_suggestions'])
      ? request['permission_suggestions']
      : []
    const toolUseId = typeof request['tool_use_id'] === 'string' ? request['tool_use_id'] : undefined
    const suppressAlwaysAllow = request['suppress_always_allow_rule'] === true

    if (this.sessionAllowed.has(approvalKey(tool, input))) {
      this.deps.writeControlResponse(requestId, {
        behavior: 'allow',
        updatedInput: input,
        ...(toolUseId !== undefined ? { toolUseID: toolUseId } : {}),
      })
      return
    }

    if (tool === 'AskUserQuestion') {
      this.handleAskUserQuestion(requestId, input, toolUseId)
      return
    }

    const pending: PendingApproval = {
      requestId,
      tool,
      input,
      suggestions,
      toolUseID: toolUseId,
      suppressAlwaysAllow,
    }
    if (tool === 'ExitPlanMode') {
      this.pendingApprovals.set(requestId, pending)
      const plan = this.buildPlanApproval(input)
      if (plan !== null) {
        this.deps.emit({
          type: 'approval',
          nativeRef: requestId,
          kind: 'plan',
          tool,
          summary: '审阅实现计划',
          ...(plan.path !== undefined ? { target: plan.path } : {}),
          choices: ['once', 'reject'],
          plan,
        })
        return
      }
      this.emitApproval(pending)
      return
    }

    if (tool === 'Edit' || tool === 'Write') {
      this.pendingApprovals.set(requestId, pending)
      void this.handleEditApproval(pending).catch(error => {
        this.deps.emit({
          type: 'error',
          kind: 'internal',
          message: this.deps.redact(errorMessage(error)),
        })
      })
      return
    }

    this.pendingApprovals.set(requestId, pending)
    this.emitApproval(pending)
  }

  private emitApproval(pending: PendingApproval, proposal?: AdapterApprovalProposal): void {
    const description = describeApproval(pending.tool, pending.input)
    this.deps.emit({
      type: 'approval',
      nativeRef: pending.requestId,
      kind: proposal !== undefined ? 'edit' : description.kind,
      tool: pending.tool,
      summary: description.summary,
      ...(description.target !== undefined ? { target: description.target } : {}),
      ...(description.command !== undefined ? { command: description.command } : {}),
      choices: pending.suppressAlwaysAllow ? ['once', 'reject'] : ['once', 'session', 'reject'],
      ...(proposal !== undefined ? { proposal } : {}),
    })
  }

  private async handleEditApproval(pending: PendingApproval): Promise<void> {
    let proposal: AdapterApprovalProposal | null = null
    try {
      proposal = await this.buildApprovalProposal(pending.tool, pending.input, false)
    } catch {
      proposal = null
    }
    if (!this.pendingApprovals.has(pending.requestId)) return
    this.emitApproval(pending, proposal ?? undefined)
  }

  private handleAskUserQuestion(
    nativeRef: string,
    input: Record<string, unknown>,
    toolUseId: string | undefined,
  ): void {
    const built = buildClaudeQuestions(input['questions'])
    if ('error' in built) {
      try {
        this.deps.writeControlResponse(nativeRef, {
          behavior: 'deny',
          message: `问题格式无法安全编码：${built.error}`,
          ...(toolUseId !== undefined ? { toolUseID: toolUseId } : {}),
        })
      } catch {
        // 进程已退出：由 exited 路径收尾。
      }
      this.deps.emit({
        type: 'notice',
        level: 'warn',
        code: 'question_unsupported',
        message: `问题格式无法安全编码，已拒绝工具：${built.error}`,
      })
      return
    }
    this.pendingQuestions.set(nativeRef, {
      requestId: nativeRef,
      input,
      toolUseID: toolUseId,
      questions: built.questions,
      questionEntries: built.questionEntries,
    })
    this.deps.emit({
      type: 'question',
      nativeRef,
      ownerRef: this.deps.getSessionId() ?? this.deps.getChatId() ?? 'claude-session',
      questions: built.questions,
    })
  }

  private buildPlanApproval(input: Record<string, unknown>): AdapterApprovalPlan | null {
    const text = stringField(input, 'plan')
    if (text === undefined || text.trim().length === 0) return null
    const rawPath = stringField(input, 'planFilePath') ?? stringField(input, 'file_path')
    const writtenPath = this.deps.getTurnWrittenPlanPath()
    if (rawPath !== undefined) {
      const underConfigPlans = isPlanFileInConfig(rawPath, this.deps.getConfigDir())
      const matchesTurnWrite =
        writtenPath !== undefined &&
        resolveUserPath(rawPath, this.deps.getCwd()) ===
          resolveUserPath(writtenPath, this.deps.getCwd())
      if (!underConfigPlans && !matchesTurnWrite) {
        return null
      }
    }
    const path = rawPath ?? writtenPath
    return {
      text,
      ...(path !== undefined ? { path } : {}),
      editable: true,
    }
  }

  private async buildApprovalProposal(
    tool: string,
    input: Record<string, unknown>,
    strict: boolean,
  ): Promise<AdapterApprovalProposal | null> {
    if (tool !== 'Edit' && tool !== 'Write') return null
    const rawPath = stringField(input, 'file_path')
    if (rawPath === undefined) return null
    let oldText: string
    let newText: string
    if (tool === 'Edit') {
      if (typeof input['old_string'] !== 'string' || typeof input['new_string'] !== 'string') {
        return null
      }
      oldText = input['old_string']
      newText = input['new_string']
    } else {
      if (typeof input['content'] !== 'string') return null
      newText = input['content']
      oldText = ''
    }

    const resolvedPath = resolveUserPath(rawPath, this.deps.getCwd())
    let baseBytes: Buffer | undefined
    try {
      baseBytes = await readFile(resolvedPath)
    } catch (error) {
      if (!(isNodeError(error) && error.code === 'ENOENT')) return null
      baseBytes = undefined
    }
    if (tool === 'Edit' && baseBytes === undefined) return null
    const baseText = baseBytes?.toString('utf8') ?? ''
    if (tool === 'Write') oldText = baseText
    if (strict && tool === 'Edit' && !baseText.includes(oldText)) return null

    const diff = buildUnifiedDiff(rawPath, baseBytes === undefined ? null : oldText, newText, {
      maxPatchChars: 256 * 1024,
      oldIsNewFile: false,
    })
    const { added, removed, patch } = diff
    return {
      path: rawPath,
      tool,
      added,
      removed,
      patch,
      preview: patch.slice(0, TOOL_DETAIL_TEXT_LIMIT),
      baseState: baseBytes !== undefined ? 'present' : 'absent',
      ...(baseBytes !== undefined ? { baseHash: sha256Hex(baseBytes) } : {}),
      editable: true,
    }
  }
}
