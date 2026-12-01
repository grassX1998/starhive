import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import type {
  ChatCatalogMcp,
  ChatChildHistoryResponse,
  ChatRewindFilesResponse,
  ChatUsageState,
} from '@starhive/protocol'

import type { AdapterEvent, EngineRuntime } from '../../contracts.js'
import type { ClaudeCatalogStore } from './catalog.js'
import {
  controlResponseFrame,
  isNodeError,
  isObject,
  locateSubagentTranscript,
  nonNegativeInt,
  positiveInt,
  readSubagentTranscriptEntries,
  stringArray,
  stringifyTruncated,
  substituteEnv,
} from './helpers.js'
import { paginateChildHistoryEntries } from '../shared/childHistory.js'
import {
  CHILD_HISTORY_PAGE_SIZE,
  CLAUDE_CHILD_REF_RE,
  CONTROL_REQUEST_TIMEOUT_MS,
  type ControlWaiter,
} from './types.js'

export interface ClaudeControlChannelDeps {
  isRunning: () => boolean
  isStopped: () => boolean
  getConfigDir: () => string
  contextUsageTimeoutMs: number
  catalogStore: ClaudeCatalogStore
  writeJson: (frame: unknown) => void
  writeJsonAwait: (frame: unknown) => Promise<void>
  emit: (event: AdapterEvent) => void
  redact: (text: string) => string
}

/** 管理 Claude stdio control_request / control_response 往返、MCP/模型/检查点控制与子会话转录读取。 */
export class ClaudeControlChannel {
  private readonly controlRequests = new Map<string, string>()
  private readonly controlWaiters = new Map<string, ControlWaiter>()
  private mcpStatusRequested = false
  private lastEmittedTitle: string | undefined
  private titleGenerationAttempted = false

  constructor(private readonly deps: ClaudeControlChannelDeps) {}

  noteNativeTitle(raw: unknown): void {
    if (typeof raw !== 'string') return
    const title = raw.trim().slice(0, 200)
    if (title.length === 0 || title === this.lastEmittedTitle) return
    this.lastEmittedTitle = title
    this.deps.emit({ type: 'title', title })
  }

  maybeGenerateFallbackTitle(firstUserPrompt: string | undefined): void {
    if (
      this.lastEmittedTitle !== undefined ||
      this.titleGenerationAttempted ||
      firstUserPrompt === undefined ||
      firstUserPrompt.trim().length === 0
    ) {
      return
    }
    this.titleGenerationAttempted = true
    void this.generateSessionTitle(firstUserPrompt).then(title => {
      if (title !== undefined && !this.deps.isStopped() && this.lastEmittedTitle === undefined) {
        this.noteNativeTitle(title)
      }
    }).catch(() => undefined)
  }

  registerRequest(kind: string, requestId: string): void {
    this.controlRequests.set(requestId, kind)
  }

  writeRequest(request: Record<string, unknown>): string {
    const requestId = randomBytes(8).toString('hex')
    this.deps.writeJson({ type: 'control_request', request_id: requestId, request })
    return requestId
  }

  writeResponse(requestId: string, response: Record<string, unknown>): void {
    this.deps.writeJson(controlResponseFrame(requestId, response))
  }

  writeResponseAwait(requestId: string, response: Record<string, unknown>): Promise<void> {
    return this.deps.writeJsonAwait(controlResponseFrame(requestId, response))
  }

  awaitResponse(
    requestId: string,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | undefined> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.controlWaiters.delete(requestId)
        resolve(undefined)
      }, timeoutMs)
      timer.unref?.()
      this.controlWaiters.set(requestId, { resolve, timer })
    })
  }

  resolveAllWaiters(): void {
    for (const waiter of this.controlWaiters.values()) {
      clearTimeout(waiter.timer)
      waiter.resolve(undefined)
    }
    this.controlWaiters.clear()
  }

  handleResponse(response: unknown): void {
    if (!isObject(response)) return
    const requestId = response['request_id']
    if (typeof requestId !== 'string') return
    const kind = this.controlRequests.get(requestId)
    this.controlRequests.delete(requestId)
    const waiter = this.controlWaiters.get(requestId)
    if (waiter !== undefined) {
      this.controlWaiters.delete(requestId)
      clearTimeout(waiter.timer)
      waiter.resolve(
        response['subtype'] === 'error'
          ? undefined
          : isObject(response['response'])
            ? response['response']
            : {},
      )
    }
    if (response['subtype'] === 'error') {
      const error = response['error']
      const message = typeof error === 'string' ? error : stringifyTruncated(error)
      if (kind === 'initialize') {
        this.deps.emit({
          type: 'error',
          kind: 'unsupported',
          message: this.deps.redact(message.length > 0 ? message : '引擎不支持 initialize 控制请求'),
        })
      }
      return
    }
    const payload = isObject(response['response']) ? response['response'] : {}
    if (kind === 'initialize') {
      const commands = payload['commands']
      if (Array.isArray(commands)) this.deps.catalogStore.setRichCommands(commands)
      const agents = payload['agents']
      if (Array.isArray(agents)) this.deps.catalogStore.mergeAgentObjects(agents)
      this.deps.catalogStore.emitCatalog()
      this.requestMcpStatus()
      return
    }
    if (kind === 'mcp_status') {
      if (this.deps.catalogStore.applyMcpStatus(payload)) this.deps.catalogStore.emitCatalog()
    }
  }

  requestMcpStatus(): void {
    if (this.mcpStatusRequested || !this.deps.isRunning()) return
    this.mcpStatusRequested = true
    try {
      this.registerRequest('mcp_status', this.writeRequest({ subtype: 'mcp_status' }))
    } catch {
      // 进程已退出。
    }
  }

  async fetchContextUsage(): Promise<ChatUsageState['context'] | undefined> {
    if (this.deps.isStopped() || !this.deps.isRunning()) return undefined
    let requestId: string
    try {
      requestId = this.writeRequest({ subtype: 'get_context_usage', detail: 'summary' })
    } catch {
      return undefined
    }
    this.controlRequests.set(requestId, 'get_context_usage')
    const payload = await this.awaitResponse(requestId, this.deps.contextUsageTimeoutMs)
    if (payload === undefined) return undefined
    this.deps.catalogStore.applyModel(payload['model'])
    this.deps.catalogStore.enrichSkills(payload['skills'])
    const usedTokens = nonNegativeInt(payload['totalTokens'])
    if (usedTokens === undefined) return undefined
    const limitTokens = positiveInt(payload['maxTokens'])
    return {
      usedTokens,
      ...(limitTokens !== undefined ? { limitTokens } : {}),
    }
  }

  async generateSessionTitle(description: string): Promise<string | undefined> {
    if (this.deps.isStopped() || !this.deps.isRunning()) return undefined
    const trimmed = description.trim().slice(0, 1_000)
    if (trimmed.length === 0) return undefined
    let requestId: string
    try {
      requestId = this.writeRequest({
        subtype: 'generate_session_title',
        description: trimmed,
        persist: true,
      })
    } catch {
      return undefined
    }
    this.controlRequests.set(requestId, 'generate_session_title')
    const payload = await this.awaitResponse(requestId, CONTROL_REQUEST_TIMEOUT_MS)
    if (payload === undefined) return undefined
    const rawTitle = payload['title']
    if (typeof rawTitle !== 'string') return undefined
    const title = rawTitle.trim().slice(0, 200)
    return title.length > 0 ? title : undefined
  }

  async setModel(modelName: string): Promise<void> {
    if (!this.deps.isRunning()) throw new Error('claude adapter is not started')
    const requestId = this.writeRequest({ subtype: 'set_model', model: modelName })
    this.controlRequests.set(requestId, 'set_model')
    const payload = await this.awaitResponse(requestId, CONTROL_REQUEST_TIMEOUT_MS)
    if (payload === undefined) throw new Error(`切换模型失败：${modelName}`)
    const model =
      typeof payload['model'] === 'string' && payload['model'].length > 0
        ? payload['model']
        : modelName
    if (model !== this.deps.catalogStore.currentModel) {
      this.deps.catalogStore.currentModel = model.slice(0, 200)
      this.deps.catalogStore.emitCatalog()
    }
  }

  async cancelQueuedMessage(messageUuid: string, clientMessageId: string): Promise<void> {
    const requestId = this.writeRequest({
      subtype: 'cancel_async_message',
      message_uuid: messageUuid,
    })
    this.controlRequests.set(requestId, 'cancel_async_message')
    const payload = await this.awaitResponse(requestId, CONTROL_REQUEST_TIMEOUT_MS)
    if (payload === undefined || payload['cancelled'] !== true) {
      throw new Error(`取消排队项失败：${clientMessageId}`)
    }
  }

  async stopTask(taskId: string, timeoutMs = CONTROL_REQUEST_TIMEOUT_MS): Promise<boolean> {
    if (!this.deps.isRunning()) return false
    let requestId: string
    try {
      requestId = this.writeRequest({
        subtype: 'stop_task',
        task_id: taskId,
      })
    } catch {
      return false
    }
    this.controlRequests.set(requestId, 'stop_task')
    const payload = await this.awaitResponse(requestId, timeoutMs)
    return payload !== undefined
  }

  async rewindFiles(userUuid: string): Promise<ChatRewindFilesResponse> {
    if (!this.deps.isRunning()) throw new Error('claude adapter is not started')
    const dryId = this.writeRequest({
      subtype: 'rewind_files',
      user_message_id: userUuid,
      dry_run: true,
    })
    this.controlRequests.set(dryId, 'rewind_files')
    const dryPayload = await this.awaitResponse(dryId, CONTROL_REQUEST_TIMEOUT_MS)
    if (dryPayload === undefined) return { status: 'failed', error: '文件检查点预检失败' }
    if (dryPayload['canRewind'] === false) {
      const errText =
        typeof dryPayload['error'] === 'string' && dryPayload['error'].length > 0
          ? dryPayload['error']
          : '无法回退到该消息的文件检查点'
      return { status: 'failed', error: this.deps.redact(errText) }
    }
    const filesChanged = stringArray(dryPayload['filesChanged']).slice(0, 1024)
    if (filesChanged.length === 0) return { status: 'skipped', filesChanged: [] }

    const execId = this.writeRequest({
      subtype: 'rewind_files',
      user_message_id: userUuid,
      dry_run: false,
    })
    this.controlRequests.set(execId, 'rewind_files')
    const execPayload = await this.awaitResponse(execId, CONTROL_REQUEST_TIMEOUT_MS)
    if (execPayload === undefined || execPayload['canRewind'] === false) {
      const errText =
        execPayload !== undefined && typeof execPayload['error'] === 'string'
          ? execPayload['error']
          : '文件回退执行失败'
      return { status: 'failed', filesChanged, error: this.deps.redact(errText) }
    }
    const failed = stringArray(execPayload['failed']).slice(0, 1024)
    if (failed.length > 0) {
      return {
        status: 'partial',
        filesChanged,
        failed,
        ...(typeof execPayload['error'] === 'string'
          ? { error: this.deps.redact(execPayload['error']) }
          : {}),
      }
    }
    return { status: 'ok', filesChanged }
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (!this.deps.isRunning()) throw new Error('claude adapter is not started')
    if (req.op === 'toggle' && req.name !== undefined && req.enabled !== undefined) {
      const toggleId = this.writeRequest({
        subtype: 'mcp_toggle',
        serverName: req.name,
        name: req.name,
        enabled: req.enabled,
      })
      this.controlRequests.set(toggleId, 'mcp_toggle')
      const payload = await this.awaitResponse(toggleId, CONTROL_REQUEST_TIMEOUT_MS)
      if (payload !== undefined && !this.deps.catalogStore.applyMcpStatus(payload)) {
        this.deps.catalogStore.mcpServers = this.deps.catalogStore.mcpServers.map(item =>
          item.name === req.name
            ? { ...item, state: req.enabled ? 'connected' : 'disabled' }
            : item,
        )
      }
    } else if (req.op === 'reconnect' && req.name !== undefined) {
      const reconnectId = this.writeRequest({
        subtype: 'mcp_reconnect',
        serverName: req.name,
        name: req.name,
      })
      this.controlRequests.set(reconnectId, 'mcp_reconnect')
      const payload = await this.awaitResponse(reconnectId, CONTROL_REQUEST_TIMEOUT_MS)
      if (payload !== undefined && !this.deps.catalogStore.applyMcpStatus(payload)) {
        this.deps.catalogStore.mcpServers = this.deps.catalogStore.mcpServers.map(item =>
          item.name === req.name ? { ...item, state: 'connected' } : item,
        )
      }
    }

    const statusId = this.writeRequest({ subtype: 'mcp_status' })
    this.controlRequests.set(statusId, 'mcp_status')
    const statusPayload = await this.awaitResponse(statusId, CONTROL_REQUEST_TIMEOUT_MS)
    if (statusPayload !== undefined) this.deps.catalogStore.applyMcpStatus(statusPayload)
    this.deps.catalogStore.emitCatalog()
    return [...this.deps.catalogStore.mcpServers]
  }

  async childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<ChatChildHistoryResponse> {
    const match = CLAUDE_CHILD_REF_RE.exec(req.childRef)
    if (match === null) throw new Error('无效的子会话引用')
    const configDir = this.deps.getConfigDir()
    if (configDir.length === 0) throw new Error('claude adapter is not started')
    const [, sessionId, agentId] = match as unknown as [string, string, string]
    const file = await locateSubagentTranscript(configDir, sessionId, agentId)
    if (file === undefined) throw new Error('子会话记录不存在')
    const all = await readSubagentTranscriptEntries(file, sessionId)
    return paginateChildHistoryEntries(all, req.cursor, { pageSize: CHILD_HISTORY_PAGE_SIZE })
  }
}

export async function loadClaudeMcpServers(
  runtime: EngineRuntime,
): Promise<Record<string, unknown> | undefined> {
  let raw: string
  try {
    raw = await readFile(join(runtime.configDir, 'mcp.json'), 'utf8')
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isObject(parsed) || !isObject(parsed['mcpServers'])) return undefined
  const expanded = substituteEnv(parsed['mcpServers'], runtime.env)
  return isObject(expanded) && Object.keys(expanded).length > 0 ? expanded : undefined
}
