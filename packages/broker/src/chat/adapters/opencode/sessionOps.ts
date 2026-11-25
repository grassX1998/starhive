import type {
  ChatCatalogAgent,
  ChatCatalogCommand,
  ChatCatalogCurrent,
  ChatCatalogMcp,
  ChatCatalogSkill,
  ChatMessage,
  ChatMode,
  ChatRevertState,
} from '@starhive/protocol'

import type { AdapterCatalog, AdapterEvent } from '../../contracts.js'
import {
  dataArrayOf,
  diffFiles,
  fetchSessionMessagesAsc,
  isGitWorktree,
  isRecord,
  mcpStateOf,
  modelRefOf,
  normalizeOpencodeSessionTitle,
  stringField,
  type OpencodeModelRef,
} from './helpers.js'
import {
  paginateChildHistoryMessages,
  sanitizeChildHistoryMessage,
} from '../shared/childHistory.js'
import type { OpencodeHttpClient } from './httpClient.js'
import { OPENCODE_CATALOG_FEATURES, OPENCODE_CHAT_MODES } from './types.js'

const CHILD_HISTORY_CACHE_TTL_MS = 10_000
const CHILD_HISTORY_CACHE_MAX = 8

export interface OpencodeSessionOpsContext {
  http: OpencodeHttpClient
  isClosing: () => boolean
  getSessionId: () => string | null
  getCwd: () => string
  getMode: () => ChatMode
  getCurrentModel: () => OpencodeModelRef | null
  getCurrentAgent: () => string | null
  getPendingAgent: () => string | null
  getRuntimeModel: () => string | undefined
  noteCurrentModel: (model: OpencodeModelRef, emit: boolean) => void
  setCurrentAgent: (agent: string) => void
  scheduleCatalogRefresh: () => void
  emit: (event: AdapterEvent) => void
}

/** 会话级操作：fork / revert / compact / mcp / export / diff / childHistory / catalog。 */
export class OpencodeSessionOps {
  private revertVersion = 0
  private readonly childHistoryCache = new Map<
    string,
    { messages: ChatMessage[]; fetchedAt: number }
  >()

  constructor(private readonly ctx: OpencodeSessionOpsContext) {}

  async fork(req: {
    nativeSession: string
    userUuid?: string
    prevUuid?: string
    messageId?: string
    familyDir?: string
  }): Promise<{
    resumeId: string
    restoredInput?: string
    initialMessages?: Array<{
      role: 'user' | 'assistant'
      text: string
      at?: string
      opencode?: { messageId: string }
    }>
  }> {
    if (this.ctx.isClosing()) throw new Error('opencode adapter is closed')
    const messageId = req.messageId
    if (messageId === undefined || messageId.length === 0) {
      throw new Error('缺少 OpenCode 分叉消息锚点')
    }
    const parentRes = await fetchSessionMessagesAsc(this.ctx.http, req.nativeSession).catch(
      () => ({ ok: false as const, status: 0 }),
    )
    const parentMessages = parentRes.ok ? parentRes.messages : []
    const targetMessage = parentMessages.find(item => item.id === messageId)
    const restoredInput =
      targetMessage !== undefined && targetMessage.text.length > 0 ? targetMessage.text : undefined

    const response = await this.ctx.http
      .request('POST', `/api/session/${encodeURIComponent(req.nativeSession)}/fork`, {
        before: messageId,
      })
      .catch(error => {
        throw this.ctx.http.redactError(error)
      })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`分叉 OpenCode 会话失败（HTTP ${response.status}）`)
    }
    const parsed = this.ctx.http.parseJson(response.body)
    const forkedId =
      isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
    if (forkedId === undefined) {
      throw new Error('分叉 OpenCode 会话失败：响应缺少会话 ID')
    }

    const childRes = await fetchSessionMessagesAsc(this.ctx.http, forkedId).catch(() => ({
      ok: false as const,
      status: 0,
    }))
    const childMessages = childRes.ok ? childRes.messages : []
    const initialMessages = childMessages.map(item => ({
      role: item.role,
      text: item.text,
      ...(item.createdAt !== undefined ? { at: item.createdAt } : {}),
      ...(item.role === 'user' ? { opencode: { messageId: item.id } } : {}),
    }))

    return {
      resumeId: forkedId,
      ...(restoredInput !== undefined ? { restoredInput } : {}),
      initialMessages,
    }
  }

  async revert(req: {
    op: 'stage' | 'clear' | 'commit'
    messageId?: string
  }): Promise<ChatRevertState> {
    if (this.ctx.isClosing()) throw new Error('opencode adapter is closed')
    const sessionId = this.ctx.getSessionId()
    if (sessionId === null) throw new Error('opencode session is not started')
    if (req.op === 'stage') {
      if (req.messageId === undefined || req.messageId.length === 0) {
        throw new Error('暂存回退缺少消息锚点')
      }
      const inGit = await isGitWorktree(this.ctx.getCwd())
      const response = await this.ctx.http
        .request('POST', `/api/session/${encodeURIComponent(sessionId)}/revert/stage`, {
          messageID: req.messageId,
          files: true,
        })
        .catch(error => {
          throw this.ctx.http.redactError(error)
        })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`暂存 OpenCode 回退失败（HTTP ${response.status}）`)
      }
      const parsed = this.ctx.http.parseJson(response.body)
      const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : parsed
      const files = diffFiles(data).map(item => item.file)
      if (!inGit) {
        this.ctx.emit({
          type: 'notice',
          level: 'warn',
          code: 'revert_files_unsupported',
          message: '非 git 目录不支持回退代码文件，仅回退对话历史',
        })
      }
      this.revertVersion += 1
      return {
        staged: true,
        version: this.revertVersion,
        messageId: req.messageId,
        ...(files.length > 0 ? { files } : {}),
      }
    }
    if (req.op === 'clear') {
      const response = await this.ctx.http
        .request('DELETE', `/api/session/${encodeURIComponent(sessionId)}/revert`)
        .catch(error => {
          throw this.ctx.http.redactError(error)
        })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`撤销 OpenCode 回退失败（HTTP ${response.status}）`)
      }
      this.revertVersion += 1
      return { staged: false, version: this.revertVersion }
    }
    const response = await this.ctx.http
      .request('POST', `/api/session/${encodeURIComponent(sessionId)}/revert/commit`, {})
      .catch(error => {
        throw this.ctx.http.redactError(error)
      })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`提交 OpenCode 回退失败（HTTP ${response.status}）`)
    }
    this.revertVersion += 1
    return { staged: false, version: this.revertVersion }
  }

  async compact(): Promise<void> {
    if (this.ctx.isClosing()) throw new Error('opencode adapter is closed')
    const sessionId = this.ctx.getSessionId()
    if (sessionId === null) throw new Error('opencode session is not started')
    const response = await this.ctx.http
      .request('POST', `/api/session/${encodeURIComponent(sessionId)}/compact`, {})
      .catch(error => {
        throw this.ctx.http.redactError(error)
      })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`触发 OpenCode 压缩失败（HTTP ${response.status}）`)
    }
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (this.ctx.isClosing()) throw new Error('opencode adapter is closed')
    if (req.op === 'toggle') {
      if (req.name === undefined || req.name.length === 0 || typeof req.enabled !== 'boolean') {
        throw new Error('MCP 启停缺少名称或目标状态')
      }
      const action = req.enabled ? 'connect' : 'disconnect'
      const response = await this.ctx.http
        .request('POST', `/api/mcp/${encodeURIComponent(req.name)}/${action}`, {})
        .catch(error => {
          throw this.ctx.http.redactError(error)
        })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`切换 OpenCode MCP 失败（HTTP ${response.status}）`)
      }
    } else if (req.op === 'reconnect') {
      if (req.name === undefined || req.name.length === 0) {
        throw new Error('MCP 重连缺少名称')
      }
      const response = await this.ctx.http
        .request('POST', `/api/mcp/${encodeURIComponent(req.name)}/reconnect`, {})
        .catch(error => {
          throw this.ctx.http.redactError(error)
        })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`重连 OpenCode MCP 失败（HTTP ${response.status}）`)
      }
    }
    const mcpRaw = await this.ctx.http.getJson('/api/mcp')
    const list: ChatCatalogMcp[] = []
    for (const item of dataArrayOf(mcpRaw)) {
      if (!isRecord(item)) continue
      const state = mcpStateOf(item)
      if (state === undefined) continue
      list.push(state)
      if (list.length >= 256) break
    }
    this.ctx.scheduleCatalogRefresh()
    return list
  }

  async export(req: { format: 'markdown' | 'json' }): Promise<{ content: string; mime: string }> {
    if (this.ctx.isClosing()) throw new Error('opencode adapter is closed')
    const sessionId = this.ctx.getSessionId()
    if (sessionId === null) throw new Error('opencode session is not started')
    const [sessionRaw, messagesRes] = await Promise.all([
      this.ctx.http.getJson(`/api/session/${encodeURIComponent(sessionId)}`),
      fetchSessionMessagesAsc(this.ctx.http, sessionId).catch(() => ({
        ok: false as const,
        status: 0,
      })),
    ])
    const sessionData =
      isRecord(sessionRaw) && isRecord(sessionRaw.data) ? sessionRaw.data : sessionRaw
    const messages = messagesRes.ok ? messagesRes.messages : []
    if (req.format === 'json') {
      return {
        content: JSON.stringify(
          {
            session: sessionData ?? { id: sessionId },
            messages,
          },
          null,
          2,
        ),
        mime: 'application/json',
      }
    }
    const title =
      (isRecord(sessionData) ? normalizeOpencodeSessionTitle(sessionData.title) : undefined) ??
      `对话 ${sessionId}`
    const lines: string[] = [`# ${title}`, '']
    for (const msg of messages) {
      lines.push(`## ${msg.role === 'user' ? '用户' : '助手'}`)
      lines.push('')
      lines.push(msg.text)
      lines.push('')
    }
    return {
      content: lines.join('\n'),
      mime: 'text/markdown',
    }
  }

  async diff(req: {
    scope: 'turn' | 'chat'
    messageId?: string
    opencode?: { messageId?: string; nextMessageId?: string }
  }): Promise<{ patch: string; added: number; removed: number; truncated?: boolean }> {
    if (this.ctx.isClosing()) throw new Error('opencode adapter is closed')
    const sessionId = this.ctx.getSessionId()
    if (sessionId === null) throw new Error('opencode session is not started')
    const params = new URLSearchParams()
    if (req.scope === 'turn' && req.opencode?.messageId !== undefined) {
      params.set('from', req.opencode.messageId)
      if (req.opencode.nextMessageId !== undefined) {
        params.set('to', req.opencode.nextMessageId)
      }
    }
    const query = params.size > 0 ? `?${params.toString()}` : ''
    const response = await this.ctx.http
      .request('GET', `/api/session/${encodeURIComponent(sessionId)}/diff${query}`)
      .catch(error => {
        throw this.ctx.http.redactError(error)
      })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`读取 OpenCode diff 失败（HTTP ${response.status}）`)
    }
    const parsed = this.ctx.http.parseJson(response.body)
    const files = diffFiles(isRecord(parsed) && parsed.data !== undefined ? parsed.data : parsed)
    let added = 0
    let removed = 0
    const patches: string[] = []
    for (const file of files) {
      added += file.additions ?? 0
      removed += file.deletions ?? 0
      if (file.patch !== undefined && file.patch.length > 0) {
        patches.push(file.patch)
      } else {
        patches.push(`--- a/${file.file}\n+++ b/${file.file}`)
      }
    }
    return {
      patch: patches.join('\n'),
      added,
      removed,
    }
  }

  async childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<{ messages: ChatMessage[]; nextCursor?: string }> {
    if (this.ctx.isClosing()) throw new Error('opencode adapter is closed')
    const nowMs = Date.now()
    const cached =
      req.cursor !== undefined ? this.childHistoryCache.get(req.childRef) : undefined
    let all: ChatMessage[]
    if (cached !== undefined && nowMs - cached.fetchedAt <= CHILD_HISTORY_CACHE_TTL_MS) {
      all = cached.messages
    } else {
      const fetched = await fetchSessionMessagesAsc(this.ctx.http, req.childRef, undefined, {
        includeToolSummary: true,
        skipEmpty: true,
      }).catch(error => {
        throw this.ctx.http.redactError(error)
      })
      if (!fetched.ok) {
        throw new Error(`读取子会话历史失败（HTTP ${fetched.status}）`)
      }
      const fallbackIso = new Date(nowMs).toISOString()
      all = fetched.messages.map((item, index) =>
        sanitizeChildHistoryMessage(
          {
            id: item.id,
            role: item.role,
            text: item.text,
            ...(item.createdAt !== undefined ? { at: item.createdAt } : {}),
          },
          index,
          fallbackIso,
        ),
      )
      this.childHistoryCache.delete(req.childRef)
      this.childHistoryCache.set(req.childRef, { messages: all, fetchedAt: nowMs })
      if (this.childHistoryCache.size > CHILD_HISTORY_CACHE_MAX) {
        const oldest = this.childHistoryCache.keys().next().value
        if (oldest !== undefined) this.childHistoryCache.delete(oldest)
      }
    }
    return paginateChildHistoryMessages(all, req.cursor)
  }

  async catalog(): Promise<AdapterCatalog> {
    const sessionId = this.ctx.getSessionId()
    const [commandsRaw, agentsRaw, skillsRaw, mcpRaw, sessionRaw] = await Promise.all([
      this.ctx.http.getJson('/api/command'),
      this.ctx.http.getJson('/api/agent'),
      this.ctx.http.getJson('/api/skill'),
      this.ctx.http.getJson('/api/mcp'),
      sessionId === null
        ? Promise.resolve(undefined)
        : this.ctx.http.getJson(`/api/session/${encodeURIComponent(sessionId)}`),
    ])

    const commands: ChatCatalogCommand[] = []
    for (const item of dataArrayOf(commandsRaw)) {
      if (!isRecord(item)) continue
      const name = stringField(item.name)
      if (name === undefined) continue
      const description = stringField(item.description)
      commands.push({
        name: name.slice(0, 128),
        ...(description !== undefined ? { description: description.slice(0, 2000) } : {}),
      })
      if (commands.length >= 256) break
    }

    const agents: ChatCatalogAgent[] = []
    for (const item of dataArrayOf(agentsRaw)) {
      if (!isRecord(item)) continue
      if (item.hidden === true) continue
      if (item.mode === 'subagent') continue
      const id = stringField(item.id)
      const name = stringField(item.name) ?? id
      if (id === undefined || name === undefined) continue
      const description = stringField(item.description)
      agents.push({
        name: name.slice(0, 128),
        ...(description !== undefined ? { description: description.slice(0, 2000) } : {}),
        // 自定义 primary agent 不带 mode；协议已公布的可切换主代理（orchestrator / build / plan）公布同名 mode。
        ...(OPENCODE_CHAT_MODES.has(id) ? { mode: id } : {}),
      })
      if (agents.length >= 256) break
    }

    const skills: ChatCatalogSkill[] = []
    for (const item of dataArrayOf(skillsRaw)) {
      if (!isRecord(item)) continue
      const id = stringField(item.id)
      const name = stringField(item.name) ?? id
      if (name === undefined) continue
      const description = stringField(item.description)
      skills.push({
        name: name.slice(0, 128),
        ...(description !== undefined ? { description: description.slice(0, 2000) } : {}),
      })
      if (skills.length >= 256) break
    }

    const mcp: ChatCatalogMcp[] = []
    for (const item of dataArrayOf(mcpRaw)) {
      if (!isRecord(item)) continue
      const state = mcpStateOf(item)
      if (state === undefined) continue
      mcp.push(state)
      if (mcp.length >= 256) break
    }

    const sessionInfo = isRecord(sessionRaw) && isRecord(sessionRaw.data) ? sessionRaw.data : null
    const sessionModel = sessionInfo !== null ? modelRefOf(sessionInfo.model) : undefined
    const sessionAgent = sessionInfo !== null ? stringField(sessionInfo.agent) : undefined
    if (sessionModel !== undefined) this.ctx.noteCurrentModel(sessionModel, false)
    // 运行中切换的目标 agent 还没落到原生；先展示目标，下一轮发送前再落盘。
    if (sessionAgent !== undefined && this.ctx.getPendingAgent() === null) {
      this.ctx.setCurrentAgent(sessionAgent)
    }

    const model = sessionModel ?? this.ctx.getCurrentModel()
    const currentAgent = this.ctx.getCurrentAgent()
    const current: ChatCatalogCurrent = {
      model: (model?.id ?? this.ctx.getRuntimeModel() ?? 'default').slice(0, 200),
      ...(model?.variant !== undefined ? { variant: model.variant.slice(0, 64) } : {}),
      ...(currentAgent !== null ? { agent: currentAgent.slice(0, 128) } : {}),
      mode: this.ctx.getMode(),
    }
    return {
      features: [...OPENCODE_CATALOG_FEATURES],
      commands,
      current,
      agents,
      skills,
      mcp,
    }
  }
}
