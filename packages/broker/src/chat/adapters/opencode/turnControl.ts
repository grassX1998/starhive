import type { ChatMode } from '@starhive/protocol'

import type { AdapterEvent, EngineRuntime, SendPayload, SetModelRequest } from '../../contracts.js'
import { buildOpencodeModelRef, buildOpencodePromptBody, previewOf } from './helpers.js'
import type { OpencodeHttpClient, OpencodeHttpResponse } from './httpClient.js'
import type { OpencodeInteractionManager } from './interactions.js'
import type { OpencodeModelRef } from './protocol.js'
import type { OpencodeShellPoller } from './shellPoller.js'
import type { OpencodeSseController } from './sseReconcile.js'
import { describe, responseErrorKind, type ActiveTurn, type QueueDelivery } from './types.js'

export interface OpencodeTurnControlHost {
  readonly http: OpencodeHttpClient
  readonly interactions: OpencodeInteractionManager
  readonly shellPoller: OpencodeShellPoller
  readonly sse: OpencodeSseController

  isClosing(): boolean
  getSessionId(): string | null
  getActiveTurn(): ActiveTurn | null
  getRuntime(): EngineRuntime | null
  hasOrchestrator(): boolean
  setModeState(mode: ChatMode, currentAgent: ChatMode, pendingAgent: ChatMode | null): void

  beginTurn(): ActiveTurn
  failActiveTurn(
    state: 'completed' | 'interrupted' | 'failed',
    kind: 'auth' | 'network' | 'engine' | 'unsupported' | 'internal',
    message: string,
  ): void
  flushPendingAgent(): Promise<void>
  applyMode(mode: ChatMode): Promise<void>
  interruptForSend(): Promise<void>
  noteCurrentModel(model: OpencodeModelRef, emit: boolean): void
  scheduleCatalogRefresh(): void
  emit(event: AdapterEvent): void
}

export function postOpencodePrompt(
  http: OpencodeHttpClient,
  sessionId: string,
  payload: SendPayload,
  delivery?: QueueDelivery,
): Promise<OpencodeHttpResponse> {
  return http.request(
    'POST',
    `/api/session/${encodeURIComponent(sessionId)}/prompt`,
    buildOpencodePromptBody(payload, delivery),
  )
}

function postPrompt(
  host: OpencodeTurnControlHost,
  sessionId: string,
  payload: SendPayload,
  delivery?: QueueDelivery,
): Promise<OpencodeHttpResponse> {
  return postOpencodePrompt(host.http, sessionId, payload, delivery)
}

/** 发送用户消息、slash 命令或 shell 命令到 OpenCode 会话，并处理排队/插队/中断策略。 */
export async function sendOpencodeMessage(
  host: OpencodeTurnControlHost,
  payload: SendPayload,
): Promise<void> {
  if (host.isClosing()) throw new Error('opencode adapter is closed')
  const sessionId = host.getSessionId()
  if (sessionId === null) throw new Error('opencode session is not started')

  const delivery = payload.delivery
  if (payload.command !== undefined) {
    await sendOpencodeCommand(host, sessionId, payload)
    return
  }
  if (payload.shell !== undefined) {
    await host.shellPoller.sendShell(sessionId, payload.shell.command)
    return
  }

  if (host.getActiveTurn() !== null && delivery === 'interrupt') {
    await host.interruptForSend()
  }

  if (host.getActiveTurn() !== null) {
    if (delivery !== 'queue' && delivery !== 'steer') {
      throw new Error('opencode adapter already has an active turn')
    }
    await host.flushPendingAgent()
    const response = await postPrompt(host, sessionId, payload, delivery)
    if (response.status < 200 || response.status >= 300) {
      throw host.http.redactError(
        new Error(`opencode prompt failed with HTTP ${response.status}`),
      )
    }
    host.interactions.noteQueuedPrompt(response.body, payload, delivery)
    return
  }

  await host.flushPendingAgent()
  if (delivery !== undefined && payload.clientMessageId !== undefined) {
    host.emit({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
  }
  const turn = host.beginTurn()
  try {
    const response = await postPrompt(host, sessionId, payload)
    if (response.status < 200 || response.status >= 300) {
      host.failActiveTurn(
        'failed',
        responseErrorKind(response.status),
        `发送消息失败（HTTP ${response.status}）`,
      )
      throw new Error(`opencode prompt failed with HTTP ${response.status}`)
    }
    await host.sse.syncLatestUserAnchor(sessionId, payload.clientMessageId, response.body)
  } catch (error) {
    if (host.getActiveTurn() === turn) {
      host.failActiveTurn('failed', 'network', describe(error))
    }
    throw host.http.redactError(error)
  }
}

async function sendOpencodeCommand(
  host: OpencodeTurnControlHost,
  sessionId: string,
  payload: SendPayload,
): Promise<void> {
  const command = payload.command
  if (command === undefined) return
  const delivery = payload.delivery
  if (host.getActiveTurn() !== null && delivery === 'interrupt') {
    await host.interruptForSend()
  }
  const queued =
    host.getActiveTurn() !== null && (delivery === 'queue' || delivery === 'steer')
  if (host.getActiveTurn() !== null && !queued) {
    throw new Error('opencode adapter already has an active turn')
  }
  await host.flushPendingAgent()
  const body: Record<string, unknown> = {
    name: command.name,
    text: command.args ?? '',
    ...(queued && delivery !== undefined ? { delivery } : {}),
  }
  if (!queued && delivery !== undefined && payload.clientMessageId !== undefined) {
    host.emit({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
  }
  const turn = queued ? null : host.beginTurn()
  const pendingSend =
    queued && payload.clientMessageId !== undefined
      ? {
          clientMessageId: payload.clientMessageId,
          preview: previewOf(
            `/${command.name}${command.args !== undefined ? ` ${command.args}` : ''}`,
          ),
          delivery: delivery as QueueDelivery,
        }
      : undefined
  if (pendingSend !== undefined) host.interactions.pushPendingQueueSend(pendingSend)
  try {
    const response = await host.http.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/command`,
      body,
    )
    if (response.status < 200 || response.status >= 300) {
      if (turn !== null) {
        host.failActiveTurn(
          'failed',
          responseErrorKind(response.status),
          `执行命令失败（HTTP ${response.status}）`,
        )
      }
      throw new Error(`opencode command failed with HTTP ${response.status}`)
    }
  } catch (error) {
    if (pendingSend !== undefined) host.interactions.removePendingQueueSend(pendingSend)
    if (turn !== null && host.getActiveTurn() === turn) {
      host.failActiveTurn('failed', 'network', describe(error))
    }
    throw host.http.redactError(error)
  }
}

/** 切换 OpenCode 主会话 agent 模式；轮次进行中时延后到下次发送前生效。 */
export async function setOpencodeMode(
  host: OpencodeTurnControlHost,
  mode: ChatMode,
): Promise<void> {
  if (mode === 'orchestrator' && !host.hasOrchestrator()) {
    throw new Error('当前会话未加载 orchestrator（请确认 oh-my-opencode-slim 插件已启用并就绪）')
  }
  if (host.getSessionId() === null) {
    host.setModeState(mode, mode, null)
    return
  }
  if (host.getActiveTurn() !== null) {
    host.setModeState(mode, mode, mode)
    host.scheduleCatalogRefresh()
    return
  }
  await host.applyMode(mode)
  host.setModeState(mode, mode, null)
  host.scheduleCatalogRefresh()
}

/** 切换 OpenCode 当前会话模型并触发目录刷新。 */
export async function setOpencodeModel(
  host: OpencodeTurnControlHost,
  req: SetModelRequest,
): Promise<void> {
  if (host.isClosing()) throw new Error('opencode adapter is closed')
  const sessionId = host.getSessionId()
  if (sessionId === null) throw new Error('opencode session is not started')
  const model = buildOpencodeModelRef(req.model, req.variant, host.getRuntime())
  const response = await host.http
    .request('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, {
      model: {
        id: model.id,
        ...(model.providerID !== undefined ? { providerID: model.providerID } : {}),
        ...(model.variant !== undefined ? { variant: model.variant } : {}),
      },
    })
    .catch(error => {
      throw host.http.redactError(error)
    })
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`切换 OpenCode 模型失败（HTTP ${response.status}）`)
  }
  host.noteCurrentModel(model, true)
  host.scheduleCatalogRefresh()
}
