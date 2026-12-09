import { randomUUID } from 'node:crypto'

import type { ChatSendDelivery } from '@starhive/protocol'

import type { AdapterEvent, EngineStartOptions, SendPayload } from '../../contracts.js'
import { applyProviderProxyEnv } from '../../../shared/providerProxy.js'
import { buildPlanEnv } from '../../shared/planEnv.js'
import { classifyAdapterError } from '../shared/errors.js'
import { stringArray } from '../shared/parse.js'
import { composeUserText, readImageBlocks } from '../shared/prompt.js'
import { applyExtraPathDirs } from '../shared/redactor.js'
import type { ClaudeControlChannel } from './control.js'
import { buildSendText } from './protocol.js'
import type { ClaudeDeliveryQueue } from './queue.js'
import type { ClaudeStreamTracker } from './stream.js'
import type { ActiveTurn, CommandRecord } from './types.js'

export interface ClaudeSessionOpsHost {
  isClosed(): boolean
  hasChild(): boolean
  getSessionId(): string | undefined
  getResumeId(): string | undefined
  getActiveTurn(): ActiveTurn | null
  setActiveTurn(turn: ActiveTurn | null): void
  nextTurnId(): string
  getLastMessageUuid(): string | undefined
  setLastMessageUuid(uuid: string): void
  consumePreparedUserUuid(): string | undefined
  getFirstUserPrompt(): string | undefined
  setFirstUserPrompt(prompt: string): void
  setManualCompactionPending(value: boolean): void
  resetTurnWrittenPlanPath(): void
  isInterruptRequested(): boolean
  setInterruptRequested(value: boolean): void
  clearInterruptTimer(): void
  hasReceivedInit(): boolean
  hasUsedResumeFallback(): boolean
  hasForkFrom(): boolean
  markStartupResumeError(): void
  writeJson(frame: unknown): void
  emit(event: AdapterEvent): void
  emitQueue(): void
  finishTurn(
    turn: ActiveTurn,
    state: 'completed' | 'interrupted' | 'failed',
    reason?: 'user_interrupt',
  ): void
  redact(text: string): string
  readonly deliveryQueue: ClaudeDeliveryQueue
  readonly control: ClaudeControlChannel
  readonly stream: ClaudeStreamTracker
}

export function buildClaudeSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: EngineStartOptions,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_') || key.startsWith('CLAUDE_AGENT_SDK')) {
      delete env[key]
    }
  }
  env.CLAUDE_CONFIG_DIR = options.runtime.configDir
  env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = '1'
  Object.assign(env, options.runtime.env, buildPlanEnv(options.chatId, options.planDir))
  applyExtraPathDirs(env, options.runtime.extraPathDirs)
  applyProviderProxyEnv(env, options.runtime)
  if (options.runtime.authMode === 'subscription') {
    delete env.ANTHROPIC_BASE_URL
    delete env.ANTHROPIC_AUTH_TOKEN
    delete env.ANTHROPIC_API_KEY
  }
  return env
}

export async function sendClaudeMessage(
  host: ClaudeSessionOpsHost,
  payload: SendPayload,
): Promise<void> {
  if (host.isClosed()) throw new Error('claude adapter is closed')
  if (!host.hasChild()) throw new Error('claude adapter is not started')
  if (payload.shell !== undefined) {
    throw new Error('claude adapter does not support shell input')
  }
  if (payload.delivery === 'steer' || payload.delivery === 'next') {
    throw new Error(`claude adapter does not support delivery ${payload.delivery}`)
  }

  const running = host.getActiveTurn() !== null
  if (running && payload.delivery === undefined) {
    throw new Error('claude adapter already has an active turn')
  }
  const queued = running && payload.delivery !== undefined

  const text = buildSendText(payload)
  if (text.trim().toLowerCase().startsWith('/compact')) host.setManualCompactionPending(true)
  if (
    host.getResumeId() === undefined &&
    host.getFirstUserPrompt() === undefined &&
    payload.command === undefined &&
    payload.shell === undefined
  ) {
    const trimmedPrompt = payload.text.trim()
    if (trimmedPrompt.length > 0) host.setFirstUserPrompt(trimmedPrompt.slice(0, 1_000))
  }

  const attachments = payload.attachments ?? []
  const images = await readImageBlocks(attachments, 'anthropic')
  if (host.isClosed()) throw new Error('claude adapter is closed')
  if (!queued && host.getActiveTurn() !== null) {
    throw new Error('claude adapter already has an active turn')
  }

  const preparedUuid = host.consumePreparedUserUuid()
  const wasPrepared = preparedUuid !== undefined
  const uuid = preparedUuid ?? payload.clientMessageId ?? randomUUID()
  const composed = composeUserText(text, attachments)
  const content: unknown[] = [...images]
  if (composed.length > 0) content.push({ type: 'text', text: composed })
  const priority =
    payload.delivery === 'queue' ? 'later' : payload.delivery === 'interrupt' ? 'now' : undefined
  const frame = {
    type: 'user',
    ...(priority !== undefined ? { priority } : {}),
    uuid,
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: host.getSessionId() ?? '',
  }

  let record: CommandRecord | undefined
  if (queued) {
    record = host.deliveryQueue.add({
      uuid,
      clientMessageId: payload.clientMessageId ?? uuid,
      text,
      delivery: payload.delivery as ChatSendDelivery,
    })
    host.emitQueue()
  }
  try {
    host.writeJson(frame)
  } catch (error) {
    if (record !== undefined) {
      host.deliveryQueue.remove(uuid)
      host.emitQueue()
    }
    throw error
  }
  if (!queued) {
    if (payload.delivery !== undefined && payload.clientMessageId !== undefined) {
      host.emit({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    if (!wasPrepared) {
      const prevUuid = host.getLastMessageUuid()
      host.setLastMessageUuid(uuid)
      host.emit({
        type: 'message_anchor',
        role: 'user',
        ...(payload.clientMessageId !== undefined
          ? { clientMessageId: payload.clientMessageId }
          : {}),
        nativeSession: host.getSessionId() ?? host.getResumeId() ?? '',
        claude: {
          userUuid: uuid,
          ...(prevUuid !== undefined ? { prevUuid } : {}),
        },
      })
    }
    const turnId = host.nextTurnId()
    host.setActiveTurn({ id: turnId, commandUuid: uuid })
    host.resetTurnWrittenPlanPath()
    host.setInterruptRequested(false)
    host.emit({ type: 'turn_started', turnId })
  }
}

export function handleClaudeCommandLifecycle(
  host: ClaudeSessionOpsHost,
  frame: Record<string, unknown>,
): void {
  const uuid = frame['command_uuid']
  const state = frame['state']
  if (typeof uuid !== 'string' || typeof state !== 'string') return
  const record = host.deliveryQueue.get(uuid)
  if (record === undefined) return

  if (state === 'queued') {
    if (record.state !== 'queued') {
      record.state = 'queued'
      host.emitQueue()
    }
    return
  }
  if (state === 'started') {
    if (record.turnId === undefined) {
      const active = host.getActiveTurn()
      if (active !== null) {
        host.finishTurn(active, 'interrupted', 'user_interrupt')
      }
      host.emit({ type: 'user_message_delivered', clientMessageId: record.clientMessageId })
      if (record.state !== 'delivered') {
        record.state = 'delivered'
        host.emitQueue()
      }
      const prevUuid = host.getLastMessageUuid()
      host.setLastMessageUuid(uuid)
      host.emit({
        type: 'message_anchor',
        role: 'user',
        clientMessageId: record.clientMessageId,
        nativeSession: host.getSessionId() ?? host.getResumeId() ?? '',
        claude: {
          userUuid: uuid,
          ...(prevUuid !== undefined ? { prevUuid } : {}),
        },
      })
      const turnId = host.nextTurnId()
      record.turnId = turnId
      host.setActiveTurn({ id: turnId, commandUuid: uuid })
      host.resetTurnWrittenPlanPath()
      host.setInterruptRequested(false)
      host.emit({ type: 'turn_started', turnId })
    } else if (record.state !== 'delivered') {
      record.state = 'delivered'
      host.emitQueue()
    }
    return
  }
  if (state === 'completed') {
    if (record.turnId !== undefined && !record.finished) {
      host.finishTurn({ id: record.turnId, commandUuid: uuid }, 'completed')
    }
    host.deliveryQueue.remove(uuid)
    host.emitQueue()
    return
  }
  if (state === 'cancelled') {
    if (record.turnId !== undefined && !record.finished) {
      host.finishTurn({ id: record.turnId, commandUuid: uuid }, 'interrupted', 'user_interrupt')
    }
    record.finished = true
    if (record.state !== 'cancelled') {
      record.state = 'cancelled'
      host.emitQueue()
    }
    return
  }
  if (state === 'discarded' || state === 'refused') {
    if (record.turnId !== undefined && !record.finished) {
      host.finishTurn({ id: record.turnId, commandUuid: uuid }, 'failed')
    }
    record.finished = true
    if (record.state !== 'failed') {
      record.state = 'failed'
      host.emitQueue()
    }
  }
}

export async function handleClaudeResultFrame(
  host: ClaudeSessionOpsHost,
  frame: Record<string, unknown>,
): Promise<void> {
  const isError = frame['is_error'] === true
  const rawText = typeof frame['result'] === 'string' ? frame['result'] : undefined
  const errors = stringArray(frame['errors'])
  const errorText = rawText ?? errors.join('\n')
  const interruptedBeforeResult = host.isInterruptRequested()
  if (
    isError &&
    !interruptedBeforeResult &&
    !host.hasReceivedInit() &&
    !host.hasUsedResumeFallback() &&
    host.getResumeId() !== undefined &&
    !host.hasForkFrom() &&
    /No conversation found with session ID/i.test(errorText)
  ) {
    host.markStartupResumeError()
    return
  }
  if (isError && !interruptedBeforeResult) {
    host.emit({
      type: 'error',
      kind: classifyAdapterError(errorText),
      message: host.redact(errorText.length > 0 ? errorText : '引擎执行失败'),
    })
  }
  if (rawText !== undefined && rawText.length > 0) {
    host.emit({ type: 'assistant_message', text: rawText })
  }
  host.stream.flushThinkingBlocks()

  const turn = host.getActiveTurn()
  const interrupted = host.isInterruptRequested()
  const context = await host.control.fetchContextUsage()
  const usages = host.stream.buildUsageEvents(frame, context)
  for (const usage of usages) host.emit({ type: 'usage', ...usage })

  // 防御性按 turn.id 校验，避免在异步 fetchContextUsage 期间已切换的新轮次被误清空。
  if (turn !== null && host.getActiveTurn()?.id === turn.id) {
    host.setActiveTurn(null)
    host.setInterruptRequested(false)
    host.setManualCompactionPending(false)
    host.clearInterruptTimer()
  }
  if (turn === null) return
  const record =
    turn.commandUuid !== undefined ? host.deliveryQueue.get(turn.commandUuid) : undefined
  if (record?.finished === true) return
  host.deliveryQueue.markFinished(turn.commandUuid)
  host.emit({
    type: 'turn_finished',
    turnId: turn.id,
    state: interrupted ? 'interrupted' : isError ? 'failed' : 'completed',
    ...(interrupted ? { reason: 'user_interrupt' as const } : {}),
  })
  if (!interrupted && !isError) {
    host.control.maybeGenerateFallbackTitle(host.getFirstUserPrompt())
  }
}
