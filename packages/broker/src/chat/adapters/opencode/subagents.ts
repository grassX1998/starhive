import { MAX_CHAT_TEXT_CHARS, type ChatToolStatus } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import {
  dataArrayOf,
  hasTerminalSubagentMetadataStatus,
  isBackgroundSubagentLaunch,
  isRecord,
  isSubagentTool,
  normalizeOpencodeSessionTitle,
  setBounded,
  stringField,
  summariseTool,
  toolPresentation,
  truncate,
} from './helpers.js'
import type { OpencodeHttpClient } from './httpClient.js'
import { CHILD_PROGRESS_THROTTLE_MS } from './types.js'

export interface OpencodeSubagentTrackerContext {
  http: OpencodeHttpClient
  getSessionId: () => string | null
  getToolMeta: (toolId: string) => { name?: string; input: unknown; startedAt?: number }
  setToolMeta: (toolId: string, name: string, input: unknown, startedAt: number) => void
  deleteToolMeta: (toolId: string) => void
  clearChildToolsOfParent: (parentId: string) => void
  hasPendingUnboundSubagentTool: (childRefFor: (toolId: string) => string | undefined) => boolean
  onBackgroundSubagentsChanged?: () => void
  onChildFinished?: (childSessionId: string) => void
  emit: (event: AdapterEvent) => void
}

interface BackgroundSubagentRecord {
  toolId: string
  childSessionId: string
  name: string
  input: unknown
  startedAt: number
  lastProgressAt: number
  launchOutput?: string
  lastText?: string
  done: boolean
  adopted?: boolean
}

export interface ChildSessionMeta {
  parentID?: string
  agent?: string
  title?: string
}

interface ChildSessionRunState {
  state: 'running' | 'succeeded' | 'failed' | 'interrupted'
  error?: string
  lastText?: string
  at: number
}

/** 跟踪 OpenCode 子代理/子会话的绑定、后台生命周期、二次唤醒、自动收养与进度更新。 */
export class OpencodeSubagentTracker {
  /** 子会话 ID → 父工具调用 ID（OpenCode subagent 的 metadata.sessionID）。 */
  private readonly childParents = new Map<string, string>()
  /** 正在后台运行的子代理（按父工具调用 ID 索引，跨主轮次保留）。 */
  private readonly backgroundSubagents = new Map<string, BackgroundSubagentRecord>()
  /** 子会话 ID → 当前后台运行中的父工具调用 ID。 */
  private readonly bgSubagentByChild = new Map<string, string>()
  /** 子会话 ID → 最近一次子代理记录（用于同任务多轮唤醒、revive、fallback 或孙子代理回报）。 */
  private readonly lastBackgroundByChild = new Map<string, BackgroundSubagentRecord>()
  /** 非根子会话最近观测到的执行状态（防止子会话在父工具 success 之前就已结束的竞态）。 */
  private readonly childSessionStates = new Map<string, ChildSessionRunState>()
  /** 非根子会话元数据（来自 session.created / subagent.session.created / GET /api/session）。 */
  private readonly childSessionMeta = new Map<string, ChildSessionMeta>()
  /** 正在异步探测归属关系的未知子会话 ID，避免重复请求。 */
  private readonly probingChildren = new Set<string>()
  /** 已确认不属于当前根会话的其他会话 ID，避免反复探测。 */
  private readonly nonOwnedChildren = new Set<string>()

  constructor(private readonly ctx: OpencodeSubagentTrackerContext) {}

  clear(): void {
    this.childParents.clear()
    this.backgroundSubagents.clear()
    this.bgSubagentByChild.clear()
    this.lastBackgroundByChild.clear()
    this.childSessionStates.clear()
    this.childSessionMeta.clear()
    this.probingChildren.clear()
    this.nonOwnedChildren.clear()
    this.ctx.onBackgroundSubagentsChanged?.()
  }

  activeBackgroundParentIds(): Iterable<string> {
    return this.backgroundSubagents.keys()
  }

  hasBackgroundParent(parentId: string): boolean {
    return this.backgroundSubagents.has(parentId)
  }

  childParentFor(sessionID: string): string | undefined {
    return this.childParents.get(sessionID)
  }

  childRefFor(toolId: string): string | undefined {
    for (const [childSession, parentId] of this.childParents) {
      if (parentId === toolId) return childSession
    }
    return undefined
  }

  activeBackgroundChildIds(): string[] {
    const ids: string[] = []
    for (const [childSessionId, toolId] of this.bgSubagentByChild) {
      const record = this.backgroundSubagents.get(toolId)
      if (record !== undefined && !record.done) ids.push(childSessionId)
    }
    return ids
  }

  /** 按 toolId 或 childRef 定位仍在后台运行的子会话 ID。 */
  findActiveChildSession(toolId: string, childRef?: string): string | undefined {
    const direct = this.backgroundSubagents.get(toolId)
    if (direct !== undefined && !direct.done) return direct.childSessionId
    if (childRef !== undefined) {
      const mappedToolId = this.bgSubagentByChild.get(childRef)
      if (mappedToolId !== undefined) {
        const record = this.backgroundSubagents.get(mappedToolId)
        if (record !== undefined && !record.done) return childRef
      }
      if (this.childParents.has(childRef) || this.isDescendantOfRoot(childRef)) {
        const state = this.childSessionStates.get(childRef)
        if (state === undefined || state.state === 'running') return childRef
      }
    }
    const bound = this.childRefFor(toolId)
    if (bound !== undefined) {
      const state = this.childSessionStates.get(bound)
      if (state === undefined || state.state === 'running') return bound
    }
    return undefined
  }

  /** 返回目标子会话及其所有活跃后代子会话（含自身，去重）。 */
  activeDescendantChildIds(rootChildId: string): string[] {
    const result: string[] = [rootChildId]
    const seen = new Set<string>([rootChildId])
    const queue = [rootChildId]
    while (queue.length > 0) {
      const parentId = queue.shift()!
      for (const [childId, meta] of this.childSessionMeta) {
        if (meta.parentID !== parentId || seen.has(childId)) continue
        const state = this.childSessionStates.get(childId)
        const isActive =
          this.bgSubagentByChild.has(childId) || state === undefined || state.state === 'running'
        if (!isActive) continue
        seen.add(childId)
        result.push(childId)
        queue.push(childId)
      }
    }
    return result
  }

  /** 启动/恢复或 SSE 重连后扫描 `/api/session` 列表，收养当前仍在运行的子会话并收尾已结束项。 */
  discoverRunningChildren(raw: unknown): void {
    const rootSessionId = this.ctx.getSessionId()
    if (rootSessionId === null) return
    const items = dataArrayOf(raw).filter(isRecord)
    for (const item of items) {
      const id = stringField(item.id)
      if (id === undefined || id === rootSessionId) continue
      const parentID = stringField(item.parentID) ?? stringField(item.parentId)
      const agent = stringField(item.agent)
      const title = normalizeOpencodeSessionTitle(item.title)
      this.noteChildSessionMeta(id, {
        ...(parentID !== undefined ? { parentID } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(title !== undefined ? { title } : {}),
      })
    }
    for (const item of items) {
      const id = stringField(item.id)
      if (id === undefined || id === rootSessionId) continue
      if (!this.isDescendantOfRoot(id)) continue
      const statusObj = isRecord(item.status) ? item.status : null
      const status =
        stringField(item.status) ?? (statusObj !== null ? stringField(statusObj.type) : undefined)
      if (status === 'busy' || status === 'running' || status === 'retry') {
        this.handleChildRunning(id)
      } else if (status === 'idle' && this.bgSubagentByChild.has(id)) {
        this.finishChildSession(id, 'succeeded')
      } else if ((status === 'error' || status === 'failed') && this.bgSubagentByChild.has(id)) {
        this.finishChildSession(id, 'failed', '子代理执行失败')
      }
    }
  }

  /** SSE 重连或定时对账：根据 `/api/session/:childId` 快照收尾断线期间已结束的后台子代理。 */
  reconcileBackgroundChild(
    childSessionId: string,
    state: 'idle' | 'error' | 'missing',
    lastText?: string,
  ): void {
    if (lastText !== undefined && lastText.length > 0) {
      this.noteChildText(childSessionId, lastText)
    }
    if (state === 'idle') {
      this.finishChildSession(childSessionId, 'succeeded')
      return
    }
    this.finishChildSession(
      childSessionId,
      'failed',
      state === 'missing' ? '子会话已不存在' : '子代理执行失败',
    )
  }

  handleSessionCreated(data: Record<string, unknown>): void {
    const rootSessionId = this.ctx.getSessionId()
    const info = isRecord(data.info) ? data.info : data
    const createdId =
      stringField(info.id) ?? stringField(data.sessionID) ?? stringField(data.sessionId)
    if (createdId === undefined || createdId === rootSessionId) return
    const parentID =
      stringField(info.parentID) ??
      stringField(info.parentId) ??
      stringField(data.parentSessionID) ??
      stringField(data.parentSessionId) ??
      stringField(data.parentID)
    const agent =
      stringField(info.agent) ?? stringField(data.agentName) ?? stringField(data.agent)
    const title = normalizeOpencodeSessionTitle(info.title ?? data.title)
    this.noteChildSessionMeta(createdId, {
      ...(parentID !== undefined ? { parentID } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(title !== undefined ? { title } : {}),
    })
  }

  handleChildRenamed(sessionID: string, title: string): void {
    this.noteChildSessionMeta(sessionID, { title })
    const toolId = this.bgSubagentByChild.get(sessionID)
    if (toolId === undefined) return
    const record = this.backgroundSubagents.get(toolId)
    if (record === undefined || record.done || !record.adopted) return
    const prevInput = isRecord(record.input) ? record.input : {}
    if (stringField(prevInput.description) === title) return
    record.input = { ...prevInput, description: title }
    this.ctx.setToolMeta(record.toolId, record.name, record.input, record.startedAt)
    this.emitRunningSubagentCard(
      record.toolId,
      record.name,
      record.input,
      sessionID,
      record.startedAt,
    )
  }

  /** 把子会话绑定到父工具调用，并在父卡上补发一次带 childRef 的更新。返回是否新发了更新。 */
  bindChild(parentId: string, childSession: string): boolean {
    const rootSessionId = this.ctx.getSessionId()
    if (rootSessionId === null || childSession === rootSessionId) return false
    const existing = this.childParents.get(childSession)
    this.childParents.set(childSession, parentId)
    if (existing === parentId) return false
    const meta = this.ctx.getToolMeta(parentId)
    this.emitRunningSubagentCard(
      parentId,
      meta.name ?? 'subagent',
      meta.input,
      childSession,
      meta.startedAt,
    )
    return true
  }

  /**
   * 处理根会话 subagent/task 工具的 `session.tool.success`：
   * 若属于后台异步启动，返回 `true`（由本 tracker 接管后续生命周期与终态发帧）；
   * 若同步结束，仍缓存记录以支持后续二次唤醒并返回 `false`。
   */
  handleRootSubagentFinished(params: {
    id: string
    name: string
    input: unknown
    metadata: unknown
    output: string | undefined
    status: ChatToolStatus
    startedAt: number | undefined
    childRef: string | undefined
    boundNow: boolean
  }): boolean {
    const { id, name, input, metadata, output, status, startedAt, childRef, boundNow } = params
    if (!isSubagentTool(name) || childRef === undefined) return false

    const observed = this.childSessionStates.get(childRef)
    const stillRunningInBackground =
      status === 'succeeded' &&
      (isBackgroundSubagentLaunch(metadata, output, input) ||
        (!hasTerminalSubagentMetadataStatus(metadata) && observed?.state === 'running'))

    if (!stillRunningInBackground) {
      this.lastBackgroundByChild.set(childRef, {
        toolId: id,
        childSessionId: childRef,
        name,
        input,
        startedAt: startedAt ?? Date.now(),
        lastProgressAt: 0,
        ...(output !== undefined ? { launchOutput: output } : {}),
        done: true,
      })
      return false
    }

    const effectiveStartedAt = startedAt ?? Date.now()
    const presentation = toolPresentation(name, input, metadata)
    if (observed !== undefined && observed.at >= effectiveStartedAt && observed.state !== 'running') {
      this.ctx.deleteToolMeta(id)
      const finalStatus: ChatToolStatus = observed.state === 'succeeded' ? 'succeeded' : 'failed'
      const finalOutput =
        observed.state === 'succeeded'
          ? (observed.lastText ?? output)
          : (observed.error ??
            (observed.state === 'interrupted' ? '子代理已停止' : '子代理执行失败'))
      this.lastBackgroundByChild.set(childRef, {
        toolId: id,
        childSessionId: childRef,
        name,
        input,
        startedAt: effectiveStartedAt,
        lastProgressAt: 0,
        ...(output !== undefined ? { launchOutput: output } : {}),
        ...(observed.lastText !== undefined ? { lastText: observed.lastText } : {}),
        done: true,
      })
      this.ctx.emit({
        type: 'tool_call',
        id,
        name,
        status: finalStatus,
        summary: summariseTool(name, input),
        ...(finalOutput !== undefined ? { output: finalOutput } : {}),
        ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
        ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
        durationMs: Math.max(0, Math.floor(Date.now() - effectiveStartedAt)),
        childRef,
      })
      return true
    }

    const record: BackgroundSubagentRecord = {
      toolId: id,
      childSessionId: childRef,
      name,
      input,
      startedAt: effectiveStartedAt,
      lastProgressAt: 0,
      ...(output !== undefined ? { launchOutput: output } : {}),
      ...(observed?.lastText !== undefined && observed.at >= effectiveStartedAt
        ? { lastText: observed.lastText }
        : {}),
      done: false,
    }
    this.backgroundSubagents.set(id, record)
    this.bgSubagentByChild.set(childRef, id)
    this.lastBackgroundByChild.set(childRef, record)
    this.ctx.onBackgroundSubagentsChanged?.()
    if (!boundNow) this.emitRunningSubagentCard(id, name, input, childRef, effectiveStartedAt)
    return true
  }

  noteChildText(childSessionId: string, text: string): void {
    const trimmed = truncate(text, MAX_CHAT_TEXT_CHARS)
    const prev = this.childSessionStates.get(childSessionId)
    this.childSessionStates.set(childSessionId, {
      state: prev?.state ?? 'running',
      ...(prev?.error !== undefined ? { error: prev.error } : {}),
      lastText: trimmed,
      at: Date.now(),
    })
    const bgToolId = this.bgSubagentByChild.get(childSessionId)
    if (bgToolId !== undefined) {
      const record = this.backgroundSubagents.get(bgToolId)
      if (record !== undefined && !record.done) record.lastText = trimmed
    }
  }

  noteChildToolActivity(childSessionId: string): void {
    const toolId = this.bgSubagentByChild.get(childSessionId)
    if (toolId === undefined) return
    const record = this.backgroundSubagents.get(toolId)
    if (record === undefined || record.done) return
    const now = Date.now()
    if (now - record.lastProgressAt < CHILD_PROGRESS_THROTTLE_MS) return
    record.lastProgressAt = now
    this.emitRunningSubagentCard(
      record.toolId,
      record.name,
      record.input,
      childSessionId,
      record.startedAt,
    )
  }

  handleChildRunning(childSessionId: string): void {
    this.childSessionStates.set(childSessionId, { state: 'running', at: Date.now() })
    const activeToolId = this.bgSubagentByChild.get(childSessionId)
    if (activeToolId !== undefined && this.backgroundSubagents.has(activeToolId)) return
    const previous = this.lastBackgroundByChild.get(childSessionId)
    if (previous !== undefined) {
      const now = Date.now()
      previous.done = false
      previous.lastText = undefined
      previous.startedAt = now
      previous.lastProgressAt = now
      this.childParents.set(childSessionId, previous.toolId)
      this.ctx.setToolMeta(previous.toolId, previous.name, previous.input, now)
      this.backgroundSubagents.set(previous.toolId, previous)
      this.bgSubagentByChild.set(childSessionId, previous.toolId)
      this.ctx.onBackgroundSubagentsChanged?.()
      this.emitRunningSubagentCard(previous.toolId, previous.name, previous.input, childSessionId, now)
      return
    }
    this.tryAdoptChildSession(childSessionId)
  }

  handleChildIdle(childSessionId: string): void {
    const prev = this.childSessionStates.get(childSessionId)
    // OpenCode 在 failed/interrupted 之后也会补发 session.idle / session.status(idle)，不得覆盖终态。
    if (prev !== undefined && (prev.state === 'failed' || prev.state === 'interrupted')) {
      return
    }
    this.finishChildSession(childSessionId, 'succeeded')
  }

  finishChildSession(
    childSessionId: string,
    outcome: 'succeeded' | 'failed' | 'interrupted',
    error?: string,
  ): void {
    const prev = this.childSessionStates.get(childSessionId)
    this.ctx.onChildFinished?.(childSessionId)
    this.childSessionStates.set(childSessionId, {
      state: outcome,
      ...(error !== undefined ? { error } : {}),
      ...(prev?.lastText !== undefined ? { lastText: prev.lastText } : {}),
      at: Date.now(),
    })
    const toolId = this.bgSubagentByChild.get(childSessionId)
    if (toolId === undefined) return
    const record = this.backgroundSubagents.get(toolId)
    if (record === undefined || record.done) return
    record.done = true
    this.backgroundSubagents.delete(toolId)
    this.bgSubagentByChild.delete(childSessionId)
    this.ctx.onBackgroundSubagentsChanged?.()
    this.ctx.deleteToolMeta(toolId)
    this.ctx.clearChildToolsOfParent(toolId)
    const presentation = toolPresentation(record.name, record.input)
    const status: ChatToolStatus = outcome === 'succeeded' ? 'succeeded' : 'failed'
    const output =
      outcome === 'succeeded'
        ? (record.lastText ?? prev?.lastText ?? record.launchOutput)
        : (error ?? (outcome === 'interrupted' ? '子代理已停止' : '子代理执行失败'))
    this.ctx.emit({
      type: 'tool_call',
      id: record.toolId,
      name: record.name,
      status,
      summary: summariseTool(record.name, record.input),
      ...(output !== undefined ? { output } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
      durationMs: Math.max(0, Math.floor(Date.now() - record.startedAt)),
      childRef: childSessionId,
    })
  }

  private emitRunningSubagentCard(
    toolId: string,
    name: string,
    input: unknown,
    childRef: string,
    startedAt?: number,
  ): void {
    const presentation = toolPresentation(name, input)
    const durationMs =
      startedAt !== undefined ? Math.max(0, Math.floor(Date.now() - startedAt)) : undefined
    this.ctx.emit({
      type: 'tool_call',
      id: toolId,
      name,
      status: 'running',
      summary: summariseTool(name, input),
      ...(input !== undefined ? { input: truncate(JSON.stringify(input), MAX_CHAT_TEXT_CHARS) } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      childRef,
    })
  }

  private noteChildSessionMeta(sessionID: string, patch: ChildSessionMeta): void {
    const prev = this.childSessionMeta.get(sessionID)
    const next: ChildSessionMeta = {
      ...(prev ?? {}),
      ...(patch.parentID !== undefined ? { parentID: patch.parentID } : {}),
      ...(patch.agent !== undefined ? { agent: patch.agent } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
    }
    setBounded(this.childSessionMeta, sessionID, next)
    if (patch.parentID !== undefined && this.isDescendantOfRoot(sessionID)) {
      this.nonOwnedChildren.delete(sessionID)
    }
  }

  private isDescendantOfRoot(sessionID: string): boolean {
    const rootSessionId = this.ctx.getSessionId()
    if (rootSessionId === null || sessionID === rootSessionId) return false
    let cursor: string | undefined = sessionID
    const seen = new Set<string>()
    for (let depth = 0; depth < 8 && cursor !== undefined; depth += 1) {
      if (seen.has(cursor)) return false
      seen.add(cursor)
      const parentID: string | undefined = this.childSessionMeta.get(cursor)?.parentID
      if (parentID === undefined) return false
      if (parentID === rootSessionId) return true
      cursor = parentID
    }
    return false
  }

  private adoptChildSession(childSessionId: string, meta?: ChildSessionMeta): void {
    const rootSessionId = this.ctx.getSessionId()
    if (rootSessionId === null || childSessionId === rootSessionId) return
    if (this.bgSubagentByChild.has(childSessionId)) return
    const mergedMeta = { ...(this.childSessionMeta.get(childSessionId) ?? {}), ...(meta ?? {}) }
    const toolId = `subagent-${childSessionId}`.slice(0, 128)
    const description = mergedMeta.title ?? '后台子代理任务'
    const input: Record<string, unknown> = {
      ...(mergedMeta.agent !== undefined ? { agent: mergedMeta.agent } : {}),
      description,
      sessionID: childSessionId,
      background: true,
    }
    const now = Date.now()
    const record: BackgroundSubagentRecord = {
      toolId,
      childSessionId,
      name: 'subagent',
      input,
      startedAt: now,
      lastProgressAt: now,
      done: false,
      adopted: true,
    }
    this.childParents.set(childSessionId, toolId)
    this.ctx.setToolMeta(toolId, record.name, record.input, now)
    this.backgroundSubagents.set(toolId, record)
    this.bgSubagentByChild.set(childSessionId, toolId)
    this.lastBackgroundByChild.set(childSessionId, record)
    this.ctx.onBackgroundSubagentsChanged?.()
    this.emitRunningSubagentCard(toolId, record.name, record.input, childSessionId, now)
  }

  private tryAdoptChildSession(childSessionId: string): void {
    if (this.childParents.has(childSessionId) || this.nonOwnedChildren.has(childSessionId)) return
    if (this.ctx.hasPendingUnboundSubagentTool(toolId => this.childRefFor(toolId))) return
    if (this.isDescendantOfRoot(childSessionId)) {
      this.adoptChildSession(childSessionId)
      return
    }
    if (this.probingChildren.has(childSessionId)) return
    if (typeof this.ctx.http?.request !== 'function') return
    this.probingChildren.add(childSessionId)
    void this.ctx.http
      .request('GET', `/api/session/${encodeURIComponent(childSessionId)}`)
      .then(response => {
        if (response.status < 200 || response.status >= 300) return
        const parsed = this.ctx.http.parseJson(response.body)
        const info = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null
        if (info === null) return
        const parentID = stringField(info.parentID) ?? stringField(info.parentId)
        const agent = stringField(info.agent)
        const title = normalizeOpencodeSessionTitle(info.title)
        this.noteChildSessionMeta(childSessionId, {
          ...(parentID !== undefined ? { parentID } : {}),
          ...(agent !== undefined ? { agent } : {}),
          ...(title !== undefined ? { title } : {}),
        })
        if (!this.isDescendantOfRoot(childSessionId)) {
          if (this.nonOwnedChildren.size >= 256) {
            const oldest = this.nonOwnedChildren.values().next().value
            if (oldest !== undefined) this.nonOwnedChildren.delete(oldest)
          }
          this.nonOwnedChildren.add(childSessionId)
          return
        }
        const observed = this.childSessionStates.get(childSessionId)
        if (observed !== undefined && observed.state !== 'running') return
        const statusObj = isRecord(info.status) ? info.status : null
        const status =
          stringField(info.status) ??
          (statusObj !== null ? stringField(statusObj.type) : undefined)
        if (status === 'idle' || status === 'error' || status === 'failed') return
        this.adoptChildSession(childSessionId, {
          ...(parentID !== undefined ? { parentID } : {}),
          ...(agent !== undefined ? { agent } : {}),
          ...(title !== undefined ? { title } : {}),
        })
      })
      .catch(() => undefined)
      .finally(() => {
        this.probingChildren.delete(childSessionId)
      })
  }
}
