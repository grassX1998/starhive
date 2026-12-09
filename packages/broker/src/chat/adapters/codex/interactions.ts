import type { ChatApprovalDecision, ChatCatalogMcp, ChatMode } from '@starhive/protocol'

import {
  AdapterConfirmError,
  type AdapterCatalog,
  type AdapterEvent,
  type AdapterQuestionAnswer,
} from '../../contracts.js'
import { isRecord } from '../shared/parse.js'
import {
  SKILLS_TIMEOUT_MS,
  USER_INPUT_REQUEST,
  type CodexPendingQuestion,
  type CodexSkillEntry,
} from './helpers.js'
import {
  approvalResult,
  buildCodexApproval,
  buildCodexCatalog,
  buildCodexQuestions,
  formatCodexQuestionResponse,
  parseCodexMcpServerStatusList,
  parseCodexSkillsList,
} from './protocol.js'

interface PendingApproval {
  id: string | number
  method: string
}

export interface CodexInteractionHost {
  getThreadId(): string | undefined
  isActive(): boolean
  writeLine(message: unknown): boolean
  emitEvent(event: AdapterEvent): void
}

/** 管理 Codex 审批请求与用户提问卡的待处理状态及应答。 */
export class CodexInteractionStore {
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly pendingQuestions = new Map<string, CodexPendingQuestion>()

  constructor(private readonly host: CodexInteractionHost) {}

  clear(): void {
    this.pendingApprovals.clear()
    this.pendingQuestions.clear()
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    const entry = this.pendingApprovals.get(nativeRef)
    if (entry === undefined) {
      throw new Error(`codex adapter has no pending approval ${nativeRef}`)
    }
    this.pendingApprovals.delete(nativeRef)
    if (!this.host.writeLine({ id: entry.id, result: approvalResult(entry.method, decision) })) {
      if (this.host.isActive()) this.pendingApprovals.set(nativeRef, entry)
      throw new AdapterConfirmError('not-sent', 'failed to answer codex approval')
    }
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    const entry = this.pendingQuestions.get(nativeRef)
    if (entry === undefined) {
      throw new AdapterConfirmError('not-sent', `codex adapter has no pending question ${nativeRef}`)
    }
    this.pendingQuestions.delete(nativeRef)
    if (!this.host.writeLine({ id: entry.id, result: formatCodexQuestionResponse(entry, response) })) {
      if (this.host.isActive()) this.pendingQuestions.set(nativeRef, entry)
      throw new AdapterConfirmError('not-sent', 'failed to answer codex question')
    }
  }

  handleServerRequest(id: string | number, method: string, params: unknown): void {
    const record = isRecord(params) ? params : {}
    const key = String(id)
    if (method === USER_INPUT_REQUEST) {
      const built = buildCodexQuestions(record)
      if (built === null) {
        this.host.writeLine({ id, result: { answers: {} } })
        return
      }
      this.pendingQuestions.set(key, { id, ...built })
      this.host.emitEvent({
        type: 'question',
        nativeRef: key,
        ownerRef: this.host.getThreadId() ?? 'codex-thread',
        questions: built.questions,
      })
      return
    }
    const approval = buildCodexApproval(key, method, record)
    if (approval === null) {
      this.host.writeLine({
        id,
        error: { code: -32601, message: `unsupported server request: ${method}` },
      })
      return
    }
    this.pendingApprovals.set(key, { id, method })
    this.host.emitEvent(approval)
  }

  onServerRequestResolved(params: Record<string, unknown>): void {
    const requestId = params.requestId
    if (typeof requestId !== 'string' && typeof requestId !== 'number') return
    const key = String(requestId)
    if (this.pendingApprovals.delete(key)) {
      this.host.emitEvent({ type: 'approval_cancelled', nativeRef: key })
      return
    }
    if (this.pendingQuestions.delete(key)) {
      this.host.emitEvent({ type: 'question_cancelled', nativeRef: key })
    }
  }
}

export interface CodexCatalogHost {
  getCwd(): string
  getModel(): string | undefined
  getMode(): ChatMode
  isActive(): boolean
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  emitEvent(event: AdapterEvent): void
}

/** 管理 Codex Skills 与 MCP 状态发现及 catalog 构建。 */
export class CodexCatalogManager {
  private skillsList: CodexSkillEntry[] = []
  readonly skillMap = new Map<string, CodexSkillEntry>()
  private skillsLoaded = false
  private skillsRefreshPromise: Promise<void> | null = null
  private mcpServers: ChatCatalogMcp[] = []

  constructor(private readonly host: CodexCatalogHost) {}

  snapshot(): AdapterCatalog {
    return buildCodexCatalog(
      this.skillsList,
      this.host.getModel(),
      this.host.getMode(),
      this.mcpServers,
    )
  }

  emitSnapshot(): void {
    this.host.emitEvent({ type: 'catalog', catalog: this.snapshot() })
  }

  async catalog(): Promise<AdapterCatalog> {
    if (!this.skillsLoaded && this.skillsRefreshPromise !== null) {
      await this.skillsRefreshPromise.catch(() => undefined)
    }
    return this.snapshot()
  }

  refreshSkills(): Promise<void> {
    if (this.skillsRefreshPromise !== null) return this.skillsRefreshPromise
    const cwd = this.host.getCwd()
    const promise = this.host
      .request('skills/list', cwd.length > 0 ? { cwds: [cwd] } : {}, SKILLS_TIMEOUT_MS)
      .then(result => {
        if (!this.host.isActive()) return
        const next = parseCodexSkillsList(result)
        this.skillsLoaded = true
        const prevJson = JSON.stringify(this.skillsList)
        this.skillsList = next
        this.skillMap.clear()
        for (const skill of next) this.skillMap.set(skill.name, skill)
        if (JSON.stringify(next) !== prevJson) this.emitSnapshot()
      })
      .catch(() => {
        this.skillsLoaded = true
      })
      .finally(() => {
        if (this.skillsRefreshPromise === promise) this.skillsRefreshPromise = null
      })
    this.skillsRefreshPromise = promise
    return promise
  }

  async refreshMcpStatus(): Promise<void> {
    try {
      const result = await this.host.request('mcpServerStatus/list', {}, SKILLS_TIMEOUT_MS)
      if (!this.host.isActive()) return
      const next = parseCodexMcpServerStatusList(result)
      if (JSON.stringify(next) === JSON.stringify(this.mcpServers)) return
      this.mcpServers = next
      this.emitSnapshot()
    } catch {
      // 某些旧版 app-server 或无 MCP 配置时静默降级。
    }
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (req.op === 'toggle') {
      throw new Error('codex adapter does not support mcp toggle')
    }
    if (req.op === 'reconnect') {
      await this.host.request('config/mcpServer/reload', {})
    }
    const result = await this.host.request('mcpServerStatus/list', {}, SKILLS_TIMEOUT_MS)
    this.mcpServers = parseCodexMcpServerStatusList(result)
    this.emitSnapshot()
    return this.mcpServers.map(item => ({ ...item }))
  }
}
