import { randomBytes } from 'node:crypto'

import {
  isBotScopeEnforced,
  type BotDefinition,
  type BotKind,
} from '@starhive/protocol'

import type { HostAgentManager } from '../hostAgent/manager.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import type {
  BotCollaborationListItem,
  BotDelegationInput,
  BotDelegationResult,
  HostBotCollaborationBridge,
} from '../hostAgent/toolsShared.js'
import type { WorkspaceBotRegistryService } from './registry.js'

const REMOTE_DELEGATE_ASYNC_TIMEOUT_MS = 20_000
const REMOTE_DELEGATE_SYNC_TIMEOUT_MS = 130_000

export interface BotDelegationDeps {
  selfDeviceId: string
  registry: WorkspaceBotRegistryService
  getPeerPool: () => HostRemotePeerPool | null
  getOrCreateRuntime: (botId: string) => HostAgentManager
  touchInteraction: (botId: string, nowMs: number) => void
  now: () => Date
}

export interface IncomingBotDelegationPayload {
  delegationId: string
  instruction: string
  context?: string
  mode: 'async' | 'sync'
  callerBotId: string
  callerBotName: string
  callerDeviceId?: string
}

export interface BotDelegationCallbackPayload {
  delegationId: string
  callerBotId: string
  targetBotId: string
  targetBotName: string
  ok: boolean
  summary: string
}

function formatDelegatedPrompt(payload: IncomingBotDelegationPayload): string {
  const header = `【跨 Bot 委托 · 来自「${payload.callerBotName}」(${payload.callerBotId}) | 委托编号: ${payload.delegationId}】`
  const parts = [header, payload.instruction.trim()]
  if (payload.context !== undefined && payload.context.trim().length > 0) {
    parts.push(`### 补充上下文\n${payload.context.trim()}`)
  }
  return parts.join('\n\n')
}

function summarizeReply(text: string, maxChars = 240): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) return '已完成处理（无文本输出）'
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed
}

export function listClusterBotsForCollaboration(
  deps: Pick<BotDelegationDeps, 'selfDeviceId' | 'registry' | 'getPeerPool'>,
  input?: { includeBuiltinHosts?: boolean; kind?: BotKind; selfBotId?: string },
): BotCollaborationListItem[] {
  const includeBuiltinHosts = input?.includeBuiltinHosts !== false
  const pool = deps.getPeerPool()
  const bots = deps.registry.listBots({
    includeBuiltinHosts,
    includeArchived: false,
  })
  return bots
    .filter(bot => input?.kind === undefined || bot.kind === input.kind)
    .map(bot => ({
      id: bot.id,
      kind: bot.kind,
      name: bot.name,
      ...(bot.avatar !== undefined ? { avatar: bot.avatar } : {}),
      description: bot.description,
      hostDeviceId: bot.hostDeviceId,
      hostOnline:
        bot.hostDeviceId === deps.selfDeviceId || (pool?.isOnline(bot.hostDeviceId) ?? false),
      isSelf: input?.selfBotId !== undefined && bot.id === input.selfBotId,
      scope: bot.scope,
      enforceScope: isBotScopeEnforced(bot),
    }))
}

export function deliverBotDelegationCallback(
  deps: Pick<BotDelegationDeps, 'selfDeviceId' | 'registry' | 'getOrCreateRuntime' | 'now'>,
  payload: BotDelegationCallbackPayload,
): { ok: boolean } {
  const caller = deps.registry.getBot(payload.callerBotId)
  if (caller === undefined || caller.archived === true || caller.hostDeviceId !== deps.selfDeviceId) {
    return { ok: false }
  }
  try {
    const runtime = deps.getOrCreateRuntime(caller.id)
    const nowIso = deps.now().toISOString()
    const statusLabel = payload.ok ? '已完成' : '执行失败'
    const digestLine = `Bot「${payload.targetBotName}」(${payload.targetBotId}) ${statusLabel}委托 [${payload.delegationId}]：${summarizeReply(payload.summary, 180)}`
    runtime.store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: nowIso,
      kind: 'bot_delegation',
      refId: payload.delegationId,
      line: digestLine,
    })
    runtime.publishControlEvent({
      scope: DEVICE_HOST_SCOPE,
      source: 'bot.delegation_completed',
      summary: digestLine,
      dedupeKey: `bot-dlg:${payload.delegationId}`,
      at: nowIso,
    })
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

export function handleIncomingBotDelegationCallback(
  deps: Pick<BotDelegationDeps, 'selfDeviceId' | 'registry' | 'getOrCreateRuntime' | 'now'>,
  bot: BotDefinition,
  rawPayload: Record<string, unknown>,
): { ok: boolean } {
  return deliverBotDelegationCallback(deps, {
    delegationId: String(rawPayload.delegationId ?? ''),
    callerBotId:
      typeof rawPayload.originalCallerBotId === 'string'
        ? rawPayload.originalCallerBotId
        : bot.id,
    targetBotId: String(rawPayload.targetBotId ?? ''),
    targetBotName: String(rawPayload.targetBotName ?? ''),
    ok: rawPayload.ok === true,
    summary: String(rawPayload.summary ?? ''),
  })
}

export async function handleIncomingBotDelegation(
  deps: BotDelegationDeps,
  targetBot: BotDefinition,
  rawPayload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<BotDelegationResult> {
  const instruction = typeof rawPayload.instruction === 'string' ? rawPayload.instruction.trim() : ''
  const delegationId =
    typeof rawPayload.delegationId === 'string' && rawPayload.delegationId.trim().length > 0
      ? rawPayload.delegationId.trim()
      : `dlg_${randomBytes(6).toString('hex')}`
  const callerBotId =
    typeof rawPayload.callerBotId === 'string' && rawPayload.callerBotId.trim().length > 0
      ? rawPayload.callerBotId.trim()
      : 'unknown'
  const callerBotName =
    typeof rawPayload.callerBotName === 'string' && rawPayload.callerBotName.trim().length > 0
      ? rawPayload.callerBotName.trim()
      : callerBotId
  const callerDeviceId =
    typeof rawPayload.callerDeviceId === 'string' && rawPayload.callerDeviceId.trim().length > 0
      ? rawPayload.callerDeviceId.trim()
      : undefined
  const context =
    typeof rawPayload.context === 'string' && rawPayload.context.trim().length > 0
      ? rawPayload.context.trim()
      : undefined
  const mode: 'async' | 'sync' = rawPayload.mode === 'sync' ? 'sync' : 'async'

  if (instruction.length === 0) {
    return {
      ok: false,
      delegationId,
      mode,
      targetBotId: targetBot.id,
      targetBotName: targetBot.name,
      targetHostDeviceId: targetBot.hostDeviceId,
      error: '缺少必填参数 instruction',
    }
  }

  const runtime = deps.getOrCreateRuntime(targetBot.id)
  const promptText = formatDelegatedPrompt({
    delegationId,
    instruction,
    ...(context !== undefined ? { context } : {}),
    mode,
    callerBotId,
    callerBotName,
    ...(callerDeviceId !== undefined ? { callerDeviceId } : {}),
  })
  deps.touchInteraction(targetBot.id, deps.now().getTime())

  if (mode === 'sync') {
    const res = await runtime.sendUserMessageAndWait(
      DEVICE_HOST_SCOPE,
      promptText,
      signal,
      undefined,
      undefined,
      { isRemoteDelegatedTurn: true },
    )
    return {
      ok: res.ok,
      delegationId,
      mode: 'sync',
      targetBotId: targetBot.id,
      targetBotName: targetBot.name,
      targetHostDeviceId: targetBot.hostDeviceId,
      reply: res.text,
      ...(!res.ok ? { error: res.text } : {}),
    }
  }

  const sendRes = await runtime.sendUserMessage(
    DEVICE_HOST_SCOPE,
    promptText,
    undefined,
    undefined,
    {
      isRemoteDelegatedTurn: true,
      onCompleted: res => {
        const cbPayload: BotDelegationCallbackPayload = {
          delegationId,
          callerBotId,
          targetBotId: targetBot.id,
          targetBotName: targetBot.name,
          ok: res.ok,
          summary: res.text,
        }
        if (callerDeviceId === undefined || callerDeviceId === deps.selfDeviceId) {
          deliverBotDelegationCallback(deps, cbPayload)
          return
        }
        const pool = deps.getPeerPool()
        if (pool === null || !pool.isOnline(callerDeviceId)) return
        void pool
          .request(
            callerDeviceId,
            'bot.rpc',
            {
              botId: callerBotId,
              action: 'delegationCallback',
              payload: {
                ...cbPayload,
                callerBotId: targetBot.id,
                originalCallerBotId: callerBotId,
              },
            },
            10_000,
          )
          .catch(() => undefined)
      },
    },
  )

  return {
    ok: true,
    delegationId,
    mode: 'async',
    targetBotId: targetBot.id,
    targetBotName: targetBot.name,
    targetHostDeviceId: targetBot.hostDeviceId,
    acceptedSeq: sendRes.acceptedSeq,
  }
}

export function createBotCollaborationBridge(deps: BotDelegationDeps): HostBotCollaborationBridge {
  return {
    listBots: input => listClusterBotsForCollaboration(deps, input),
    delegateToBot: async (
      input: BotDelegationInput & { callerBotId: string; callerBotName: string },
      signal?: AbortSignal,
    ): Promise<BotDelegationResult> => {
      const mode: 'async' | 'sync' = input.mode === 'sync' ? 'sync' : 'async'
      const delegationId = `dlg_${randomBytes(6).toString('hex')}`

      if (input.targetBotId === input.callerBotId) {
        return {
          ok: false,
          delegationId,
          mode,
          targetBotId: input.targetBotId,
          targetBotName: input.callerBotName,
          targetHostDeviceId: deps.selfDeviceId,
          error: '禁止将需求委托给自身，请直接处理或选择其他目标 Bot',
        }
      }

      const targetBot = deps.registry.getBot(input.targetBotId)
      if (targetBot === undefined || targetBot.archived === true) {
        return {
          ok: false,
          delegationId,
          mode,
          targetBotId: input.targetBotId,
          targetBotName: input.targetBotId,
          targetHostDeviceId: deps.selfDeviceId,
          error: `未找到活跃目标 Bot "${input.targetBotId}"（可先调用 list_bots 查看可用 Bot 列表）`,
        }
      }

      const payload: Record<string, unknown> = {
        delegationId,
        instruction: input.instruction,
        ...(input.context !== undefined ? { context: input.context } : {}),
        mode,
        callerBotId: input.callerBotId,
        callerBotName: input.callerBotName,
        callerDeviceId: deps.selfDeviceId,
      }

      if (targetBot.hostDeviceId === deps.selfDeviceId) {
        return handleIncomingBotDelegation(deps, targetBot, payload, signal)
      }

      const pool = deps.getPeerPool()
      if (pool === null || !pool.isOnline(targetBot.hostDeviceId)) {
        return {
          ok: false,
          delegationId,
          mode,
          targetBotId: targetBot.id,
          targetBotName: targetBot.name,
          targetHostDeviceId: targetBot.hostDeviceId,
          error: `目标 Bot「${targetBot.name}」的宿主节点 ${targetBot.hostDeviceId} 当前离线或不可达`,
        }
      }

      const timeoutMs =
        mode === 'sync' ? REMOTE_DELEGATE_SYNC_TIMEOUT_MS : REMOTE_DELEGATE_ASYNC_TIMEOUT_MS
      const res = (await pool.request(
        targetBot.hostDeviceId,
        'bot.rpc',
        {
          botId: targetBot.id,
          action: 'delegate',
          payload,
        },
        timeoutMs,
      )) as BotDelegationResult
      return res
    },
  }
}
