import type { ChatMode } from '@starhive/protocol'

import type {
  AdapterEvent,
  EngineStartOptions,
  QueueEditRequest,
  SendPayload,
  SetModelRequest,
} from '../../contracts.js'
import { isRecord } from '../shared/parse.js'
import { resolveTaskAppendPrompt } from '../shared/prompt.js'
import type { AdapterPendingQueue } from '../shared/pendingQueue.js'
import { CLIENT_INFO, modeSettings, type CodexSkillEntry } from './helpers.js'
import type { CodexCatalogManager } from './interactions.js'
import { buildUserInput, parseCodexReviewTarget } from './protocol.js'
import type { CodexTitleGenerator } from './title.js'

export interface CodexSessionOpsHost {
  isClosed(): boolean
  isExitEmitted(): boolean
  getThreadId(): string | undefined
  setThreadId(threadId: string): void
  getCwd(): string
  setCwd(cwd: string): void
  getMode(): ChatMode
  getModel(): string | undefined
  setModelLocal(model: string): void
  getEffort(): string | undefined
  setEffortLocal(effort: string): void
  getActiveTurnId(): string | undefined
  setActiveTurnId(turnId: string): void
  hasFinishedTurn(turnId: string): boolean
  markTurnStarted(turnId: string): void
  resetTurnBuffers(): void
  setInterruptingForSend(value: boolean): void
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  notify(method: string, params: unknown): void
  emitEvent(event: AdapterEvent): void
  emitQueue(): void
  compact(): Promise<void>
  close(): Promise<void>
  readonly catalogManager: CodexCatalogManager
  readonly titles: CodexTitleGenerator
  readonly pendingQueue: AdapterPendingQueue
}

export async function initializeCodexSession(
  host: CodexSessionOpsHost,
  options: EngineStartOptions,
): Promise<void> {
  try {
    await host.request('initialize', {
      clientInfo: CLIENT_INFO,
      capabilities: { experimentalApi: true },
    })
    host.notify('initialized', {})

    const settings = modeSettings(host.getMode())
    const params: Record<string, unknown> = {
      cwd: options.cwd,
      approvalPolicy: settings.approvalPolicy,
      approvalsReviewer: 'user',
      sandbox: settings.sandbox,
    }
    const model = host.getModel()
    if (model !== undefined) params.model = model
    const taskAppendPrompt = resolveTaskAppendPrompt(options.runtime)
    if (taskAppendPrompt !== undefined) params.developerInstructions = taskAppendPrompt

    const result =
      options.resumeId !== undefined
        ? await host.request('thread/resume', { ...params, threadId: options.resumeId })
        : await host.request('thread/start', params)
    const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null
    if (thread === null || typeof thread.id !== 'string' || thread.id.length === 0) {
      throw new Error('codex thread response missing id')
    }
    host.setCwd(options.cwd)
    host.setThreadId(thread.id)
    host.emitEvent({ type: 'engine_session', resumeId: thread.id })
    if (typeof thread.name === 'string' && thread.name.trim().length > 0) {
      host.titles.noteNativeTitle(thread.name)
    }
    host.catalogManager.emitSnapshot()
    void host.catalogManager.refreshSkills()
    void host.catalogManager.refreshMcpStatus()
  } catch (error) {
    // 启动失败时回收子进程，避免 host 放弃 adapter 后遗留孤儿。
    await host.close().catch(() => undefined)
    throw error
  }
}

export async function dispatchCodexImmediateSend(
  host: CodexSessionOpsHost,
  payload: SendPayload,
): Promise<void> {
  if (host.isClosed()) throw new Error('codex adapter is closed')
  const threadId = host.getThreadId()
  if (threadId === undefined) throw new Error('codex adapter is not started')
  if (host.getActiveTurnId() !== undefined) throw new Error('codex adapter already has an active turn')

  const attachments = payload.attachments ?? []
  host.resetTurnBuffers()

  if (payload.shell !== undefined) {
    const result = await host.request('thread/shellCommand', {
      threadId,
      command: payload.shell.command,
    })
    if (payload.delivery !== undefined && payload.clientMessageId !== undefined) {
      host.emitEvent({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    const turn = isRecord(result) && isRecord(result.turn) ? result.turn : null
    if (turn !== null && typeof turn.id === 'string' && turn.id.length > 0) {
      if (!host.hasFinishedTurn(turn.id)) host.setActiveTurnId(turn.id)
      host.markTurnStarted(turn.id)
    }
    return
  }

  if (payload.command !== undefined) {
    const cmdName = payload.command.name.trim().replace(/^\/+/, '')
    const cmdArgs = payload.command.args?.trim() ?? ''
    if (cmdName === 'compact') {
      await host.compact()
      return
    }
    if (cmdName === 'review') {
      const result = await host.request('review/start', {
        threadId,
        target: parseCodexReviewTarget(cmdArgs),
        delivery: 'inline',
      })
      if (payload.delivery !== undefined && payload.clientMessageId !== undefined) {
        host.emitEvent({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
      }
      const turn = isRecord(result) && isRecord(result.turn) ? result.turn : null
      if (turn !== null && typeof turn.id === 'string' && turn.id.length > 0) {
        if (!host.hasFinishedTurn(turn.id)) host.setActiveTurnId(turn.id)
        host.markTurnStarted(turn.id)
      }
      return
    }
    const skill: CodexSkillEntry | undefined = host.catalogManager.skillMap.get(cmdName)
    const input =
      skill !== undefined
        ? buildUserInput(cmdArgs, attachments, host.catalogManager.skillMap, skill, payload.mentions)
        : buildUserInput(
            `/${cmdName}${cmdArgs.length > 0 ? ` ${cmdArgs}` : ''}`,
            attachments,
            host.catalogManager.skillMap,
            undefined,
            payload.mentions,
          )
    await startCodexTurnWithInput(host, input, payload)
    return
  }

  await startCodexTurnWithInput(
    host,
    buildUserInput(payload.text, attachments, host.catalogManager.skillMap, undefined, payload.mentions),
    payload,
  )
}

async function startCodexTurnWithInput(
  host: CodexSessionOpsHost,
  input: unknown[],
  payload?: SendPayload,
): Promise<void> {
  const threadId = host.getThreadId()
  const settings = modeSettings(host.getMode())
  const model = host.getModel()
  const effort = host.getEffort()
  const result = await host.request('turn/start', {
    threadId,
    input,
    approvalPolicy: settings.approvalPolicy,
    sandboxPolicy: settings.sandboxPolicy,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  })
  if (payload?.delivery !== undefined && payload.clientMessageId !== undefined) {
    host.emitEvent({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
  }
  const turn = isRecord(result) && isRecord(result.turn) ? result.turn : null
  if (turn === null || typeof turn.id !== 'string' || turn.id.length === 0) {
    throw new Error('codex turn/start response missing turn id')
  }
  if (threadId !== undefined && payload?.command === undefined && payload?.shell === undefined) {
    host.emitEvent({
      type: 'message_anchor',
      role: 'user',
      ...(payload?.clientMessageId !== undefined
        ? { clientMessageId: payload.clientMessageId }
        : {}),
      nativeSession: threadId,
      codex: { turnId: turn.id },
    })
  }
  // 本轮的 turn/completed 可能早于 turn/start 响应到达；已结束就不再标记为进行中。
  if (!host.hasFinishedTurn(turn.id)) host.setActiveTurnId(turn.id)
  host.markTurnStarted(turn.id)
}

export async function forkCodexThread(
  host: CodexSessionOpsHost,
  req: { nativeSession: string; codex?: { turnId: string } },
): Promise<{ resumeId: string }> {
  if (host.isClosed()) throw new Error('codex adapter is closed')
  const turnId = req.codex?.turnId
  if (turnId === undefined || turnId.length === 0) {
    throw new Error('codex fork requires turnId')
  }
  const settings = modeSettings(host.getMode())
  const model = host.getModel()
  const result = await host.request('thread/fork', {
    threadId: req.nativeSession,
    beforeTurnId: turnId,
    cwd: host.getCwd() || process.cwd(),
    approvalPolicy: settings.approvalPolicy,
    approvalsReviewer: 'user',
    sandbox: settings.sandbox,
    ...(model !== undefined ? { model } : {}),
  })
  const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null
  if (thread === null || typeof thread.id !== 'string' || thread.id.length === 0) {
    throw new Error('codex thread/fork response missing thread id')
  }
  return { resumeId: thread.id }
}

export async function updateCodexModel(
  host: CodexSessionOpsHost,
  req: SetModelRequest,
): Promise<void> {
  if (host.isClosed()) throw new Error('codex adapter is closed')
  const threadId = host.getThreadId()
  if (threadId === undefined) throw new Error('codex adapter is not started')
  const targetModel = req.model.trim()
  if (targetModel.length === 0) throw new Error('codex model is empty')
  try {
    await host.request(
      'thread/settings/update',
      {
        threadId,
        model: targetModel,
        ...(req.effort !== undefined ? { reasoningEffort: req.effort } : {}),
      },
      2_000,
    )
  } catch {
    // 某些旧版 app-server 不支持 thread/settings/update 时，保留在本地并于下一轮 turn/start 覆盖生效。
  }
  host.setModelLocal(targetModel)
  if (req.effort !== undefined) host.setEffortLocal(req.effort)
  host.emitEvent({
    type: 'model_changed',
    model: targetModel,
    ...(req.effort !== undefined ? { effort: req.effort } : {}),
    ...(req.variant !== undefined ? { variant: req.variant } : {}),
  })
  host.catalogManager.emitSnapshot()
}

export async function editCodexQueue(
  host: CodexSessionOpsHost,
  req: QueueEditRequest,
): Promise<void> {
  if (host.isClosed()) throw new Error('codex adapter is closed')
  if (req.op === 'cancel') {
    host.pendingQueue.cancel(req.clientMessageId)
    if (!host.pendingQueue.hasInterrupt()) host.setInterruptingForSend(false)
    host.emitQueue()
    return
  }
  if (req.op === 'replace') {
    host.pendingQueue.replace(req.clientMessageId, req.text ?? '')
    host.emitQueue()
    return
  }
  const activeTurnId = host.getActiveTurnId()
  const threadId = host.getThreadId()
  if (req.op === 'steer' && activeTurnId !== undefined && threadId !== undefined) {
    const { item } = host.pendingQueue.requireQueued(req.clientMessageId)
    if (item.payload.shell !== undefined || item.payload.command !== undefined) {
      throw new Error('codex adapter cannot steer shell or command message')
    }
    host.pendingQueue.markSending(item)
    host.emitQueue()
    const input = buildUserInput(
      item.payload.text,
      item.payload.attachments ?? [],
      host.catalogManager.skillMap,
      undefined,
      item.payload.mentions,
    )
    try {
      await host.request('turn/steer', {
        threadId,
        expectedTurnId: activeTurnId,
        input,
      })
    } catch (error) {
      if (!host.isClosed() && !host.isExitEmitted() && host.pendingQueue.restoreQueued(item)) {
        host.emitQueue()
      }
      throw error
    }
    host.pendingQueue.remove(item)
    if (!host.pendingQueue.hasInterrupt()) host.setInterruptingForSend(false)
    host.emitQueue()
    host.emitEvent({ type: 'user_message_delivered', clientMessageId: item.clientMessageId })
    return
  }
  throw new Error(`codex adapter does not support queueEdit ${req.op}`)
}
