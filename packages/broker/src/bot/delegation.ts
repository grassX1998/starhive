import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  sourceTrustSchema,
  type BotDefinition,
  type BotKind,
  type SourceTrust,
} from '@starhive/protocol'

import type { HostAgentManager } from '../hostAgent/manager.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { trackDelegatedCreatedTasks } from '../hostAgent/deviceToolsBackend.js'
import type {
  BotCollaborationListItem,
  BotDelegationInput,
  BotDelegationResult,
  HostBotCollaborationBridge,
} from '../hostAgent/toolsShared.js'
import type { DelegatedCreatedTask, PeerEffectiveRole } from '../hostAgent/types.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import { fenceUntrustedContent, sanitizeUntrustedText } from '../shared/untrustedFence.js'
import type { WorkspaceBotRegistryService } from './registry.js'

const REMOTE_DELEGATE_ASYNC_TIMEOUT_MS = 20_000
const REMOTE_DELEGATE_SYNC_TIMEOUT_MS = 130_000
const PENDING_DELEGATION_TTL_MS = 24 * 60 * 60 * 1000
const MAX_PENDING_DELEGATIONS = 500

export interface BotDelegationCallerPeer {
  deviceId: string
  role?: PeerEffectiveRole
  isLocal?: boolean
}

export interface PendingBotDelegationRecord {
  delegationId: string
  callerBotId: string
  targetBotId: string
  targetHostDeviceId: string
  createdAt: number
}

export interface BotDelegationDeps {
  brokerRoot?: string
  selfDeviceId: string
  registry: WorkspaceBotRegistryService
  getPeerPool: () => HostRemotePeerPool | null
  getOrCreateRuntime: (botId: string) => HostAgentManager
  touchInteraction: (botId: string, nowMs: number) => void
  now: () => Date
}

const memoryPendingDelegations = new Map<string, PendingBotDelegationRecord>()

function pendingDelegationsPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'bots', 'pending-delegations.json')
}

function loadPendingDelegations(
  deps: Pick<BotDelegationDeps, 'brokerRoot' | 'now'>,
): Map<string, PendingBotDelegationRecord> {
  const nowMs = deps.now().getTime()
  const records = new Map<string, PendingBotDelegationRecord>()
  if (deps.brokerRoot !== undefined) {
    const filePath = pendingDelegationsPath(deps.brokerRoot)
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
          records?: PendingBotDelegationRecord[]
        }
        if (Array.isArray(parsed.records)) {
          for (const rec of parsed.records) {
            if (
              typeof rec?.delegationId === 'string' &&
              typeof rec.callerBotId === 'string' &&
              typeof rec.targetBotId === 'string' &&
              typeof rec.targetHostDeviceId === 'string' &&
              typeof rec.createdAt === 'number' &&
              nowMs - rec.createdAt <= PENDING_DELEGATION_TTL_MS
            ) {
              records.set(rec.delegationId, rec)
            }
          }
        }
      } catch {
        // 损坏文件按空集合处理，拒绝一切未核验回调。
      }
    }
    return records
  }
  for (const [id, rec] of memoryPendingDelegations.entries()) {
    if (nowMs - rec.createdAt > PENDING_DELEGATION_TTL_MS) {
      memoryPendingDelegations.delete(id)
    } else {
      records.set(id, rec)
    }
  }
  return records
}

function savePendingDelegations(
  deps: Pick<BotDelegationDeps, 'brokerRoot'>,
  records: Map<string, PendingBotDelegationRecord>,
): void {
  const ordered = [...records.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-MAX_PENDING_DELEGATIONS)
  if (deps.brokerRoot !== undefined) {
    const filePath = pendingDelegationsPath(deps.brokerRoot)
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(filePath, { version: 1, records: ordered }, 0o600)
    return
  }
  memoryPendingDelegations.clear()
  for (const rec of ordered) memoryPendingDelegations.set(rec.delegationId, rec)
}

export function recordPendingBotDelegation(
  deps: Pick<BotDelegationDeps, 'brokerRoot' | 'now'>,
  record: Omit<PendingBotDelegationRecord, 'createdAt'>,
): void {
  const records = loadPendingDelegations(deps)
  records.set(record.delegationId, {
    ...record,
    createdAt: deps.now().getTime(),
  })
  savePendingDelegations(deps, records)
}

function removePendingBotDelegation(
  deps: Pick<BotDelegationDeps, 'brokerRoot' | 'now'>,
  delegationId: string,
): void {
  const records = loadPendingDelegations(deps)
  if (records.delete(delegationId)) {
    savePendingDelegations(deps, records)
  }
}

function consumePendingBotDelegation(
  deps: Pick<BotDelegationDeps, 'brokerRoot' | 'now'>,
  input: {
    delegationId: string
    callerBotId: string
    targetBotId: string
    peerDeviceId?: string
  },
): PendingBotDelegationRecord | null {
  const records = loadPendingDelegations(deps)
  const record = records.get(input.delegationId)
  if (record === undefined) return null
  if (
    record.callerBotId !== input.callerBotId ||
    record.targetBotId !== input.targetBotId ||
    (input.peerDeviceId !== undefined && record.targetHostDeviceId !== input.peerDeviceId)
  ) {
    return null
  }
  records.delete(input.delegationId)
  savePendingDelegations(deps, records)
  return record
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
  targetHostDeviceId?: string
  ok: boolean
  summary: string
  createdTasks?: DelegatedCreatedTask[]
}

function sanitizeDelegatedCreatedTasks(raw: unknown): DelegatedCreatedTask[] {
  if (!Array.isArray(raw)) return []
  const out: DelegatedCreatedTask[] = []
  for (const item of raw.slice(0, 20)) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const chatId = typeof rec.chatId === 'string' ? rec.chatId.trim() : ''
    if (chatId.length === 0 || chatId.length > 128) continue
    const projectPath = typeof rec.projectPath === 'string' && rec.projectPath.trim().length > 0 ? rec.projectPath.trim().slice(0, 1024) : '/'
    const title = typeof rec.title === 'string' && rec.title.trim().length > 0 ? sanitizeUntrustedText(rec.title, { singleLine: true, maxChars: 200 }) : chatId
    const deviceId = typeof rec.deviceId === 'string' && rec.deviceId.trim().length > 0 ? rec.deviceId.trim().slice(0, 128) : undefined
    const deviceHostname = typeof rec.deviceHostname === 'string' && rec.deviceHostname.trim().length > 0 ? sanitizeUntrustedText(rec.deviceHostname, { singleLine: true, maxChars: 200 }) : undefined
    out.push({ chatId, projectPath, title, ...(deviceId !== undefined ? { deviceId } : {}), ...(deviceHostname !== undefined ? { deviceHostname } : {}) })
  }
  return out
}

function formatDelegatedPrompt(
  payload: IncomingBotDelegationPayload,
  isRemote: boolean,
  trust?: { sourceTrust?: SourceTrust; taintSources?: readonly string[] },
): string {
  const mustFence =
    isRemote ||
    trust?.sourceTrust === 'untrusted' ||
    (trust?.taintSources?.length ?? 0) > 0
  const safeName = mustFence
    ? sanitizeUntrustedText(payload.callerBotName, { singleLine: true, maxChars: 80 })
    : payload.callerBotName
  const safeBotId = mustFence
    ? sanitizeUntrustedText(payload.callerBotId, { singleLine: true, maxChars: 128 })
    : payload.callerBotId
  const safeDelegationId = mustFence
    ? sanitizeUntrustedText(payload.delegationId, { singleLine: true, maxChars: 64 })
    : payload.delegationId
  const header = `【跨 Bot 委托 · 来自「${safeName}」(${safeBotId}) | 委托编号: ${safeDelegationId}】`
  if (!mustFence) {
    const parts = [header, payload.instruction.trim()]
    if (payload.context !== undefined && payload.context.trim().length > 0) {
      parts.push(`### 补充上下文\n${payload.context.trim()}`)
    }
    return parts.join('\n\n')
  }
  const label = `${safeBotId}@${payload.callerDeviceId ?? (isRemote ? 'remote' : 'local')}`
  const fencedInstruction = fenceUntrustedContent(payload.instruction.trim(), {
    source: 'bot_delegation',
    label,
  })
  const parts = [header, fencedInstruction]
  if (payload.context !== undefined && payload.context.trim().length > 0) {
    const fencedContext = fenceUntrustedContent(payload.context.trim(), {
      source: 'bot_delegation',
      label: `${label}:context`,
      includeNotice: false,
    })
    parts.push(`### 补充上下文\n${fencedContext}`)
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
  input?: { kind?: BotKind; selfBotId?: string },
): BotCollaborationListItem[] {
  const pool = deps.getPeerPool()
  const bots = deps.registry.listBots({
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
    const trackedCount = trackDelegatedCreatedTasks(
      runtime.remote,
      deps.selfDeviceId,
      payload.targetHostDeviceId ?? deps.selfDeviceId,
      payload.createdTasks,
    )
    if (trackedCount > 0) runtime.notifyBoardMutated()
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
  deps: Pick<
    BotDelegationDeps,
    'brokerRoot' | 'selfDeviceId' | 'registry' | 'getOrCreateRuntime' | 'now'
  >,
  bot: BotDefinition,
  rawPayload: Record<string, unknown>,
  callerPeer?: BotDelegationCallerPeer,
): { ok: boolean } {
  const delegationId =
    typeof rawPayload.delegationId === 'string' ? rawPayload.delegationId.trim() : ''
  const targetBotId =
    typeof rawPayload.targetBotId === 'string' ? rawPayload.targetBotId.trim() : ''
  const claimedCallerBotId =
    typeof rawPayload.originalCallerBotId === 'string' &&
    rawPayload.originalCallerBotId.trim().length > 0
      ? rawPayload.originalCallerBotId.trim()
      : bot.id

  if (delegationId.length === 0 || targetBotId.length === 0 || claimedCallerBotId !== bot.id) {
    throw new BrokerRequestError(
      'UNAUTHORIZED',
      '拒绝非法 Bot 委托回调：缺少有效 delegationId/targetBotId 或调用方不匹配',
    )
  }

  const authenticatedPeerDeviceId = callerPeer?.deviceId
  const consumed = consumePendingBotDelegation(deps, {
    delegationId,
    callerBotId: bot.id,
    targetBotId,
    ...(authenticatedPeerDeviceId !== undefined ? { peerDeviceId: authenticatedPeerDeviceId } : {}),
  })
  if (consumed === null) {
    throw new BrokerRequestError(
      'UNAUTHORIZED',
      `拒绝伪造或未签发的 Bot 委托回调（delegationId=${delegationId}）`,
    )
  }

  if (authenticatedPeerDeviceId !== undefined && authenticatedPeerDeviceId !== deps.selfDeviceId) {
    const targetBot = deps.registry.getBot(targetBotId)
    if (
      targetBot === undefined ||
      targetBot.archived === true ||
      targetBot.hostDeviceId !== authenticatedPeerDeviceId
    ) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `拒绝 Bot 委托回调：目标 Bot "${targetBotId}" 宿主与 mTLS 对端 "${authenticatedPeerDeviceId}" 不匹配`,
      )
    }
  }

  const safeSummary = sanitizeUntrustedText(String(rawPayload.summary ?? ''), {
    maxChars: 1000,
  })
  const safeTargetName = sanitizeUntrustedText(String(rawPayload.targetBotName ?? targetBotId), {
    singleLine: true,
    maxChars: 80,
  })

  const createdTasks = sanitizeDelegatedCreatedTasks(rawPayload.createdTasks)
  return deliverBotDelegationCallback(deps, {
    delegationId,
    callerBotId: bot.id,
    targetBotId,
    targetBotName: safeTargetName,
    targetHostDeviceId: consumed.targetHostDeviceId,
    ok: rawPayload.ok === true,
    summary: safeSummary,
    ...(createdTasks.length > 0 ? { createdTasks } : {}),
  })
}

export async function handleIncomingBotDelegation(
  deps: BotDelegationDeps,
  targetBot: BotDefinition,
  rawPayload: Record<string, unknown>,
  signal?: AbortSignal,
  callerPeer?: BotDelegationCallerPeer,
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
  // 强制以 mTLS 认证的对端 deviceId 覆盖 payload.callerDeviceId，绝不信任对端自报值。
  const callerDeviceId = callerPeer !== undefined ? callerPeer.deviceId : deps.selfDeviceId
  const isRemote = callerDeviceId !== deps.selfDeviceId

  if (isRemote && (callerPeer?.role === 'revoked' || callerPeer?.role === 'unknown')) {
    throw new BrokerRequestError(
      'UNAUTHORIZED',
      `拒绝委派：调用方设备 "${callerDeviceId}" 已吊销或未授权`,
    )
  }

  const parsedSourceTrust =
    rawPayload.sourceTrust !== undefined
      ? sourceTrustSchema.safeParse(rawPayload.sourceTrust)
      : undefined
  const taintSources = Array.isArray(rawPayload.taintSources)
    ? [
        ...new Set(
          rawPayload.taintSources
            .filter((s): s is string => typeof s === 'string')
            .map(s => s.trim())
            .filter(s => s.length > 0),
        ),
      ]
    : undefined
  const rawSourceTrust: SourceTrust | undefined =
    parsedSourceTrust !== undefined
      ? parsedSourceTrust.success
        ? parsedSourceTrust.data
        : 'untrusted'
      : undefined
  const sourceTrust: SourceTrust | undefined =
    rawSourceTrust === 'untrusted' || (taintSources !== undefined && taintSources.length > 0)
      ? 'untrusted'
      : rawSourceTrust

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
  const promptText = formatDelegatedPrompt(
    {
      delegationId,
      instruction,
      ...(context !== undefined ? { context } : {}),
      mode,
      callerBotId,
      callerBotName,
      callerDeviceId,
    },
    isRemote,
    {
      ...(sourceTrust !== undefined ? { sourceTrust } : {}),
      ...(taintSources !== undefined && taintSources.length > 0 ? { taintSources } : {}),
    },
  )
  deps.touchInteraction(targetBot.id, deps.now().getTime())

  const delegationContext = {
    delegationId,
    callerBotId,
    callerBotName,
    callerDeviceId,
    ...(sourceTrust !== undefined ? { sourceTrust } : {}),
    ...(taintSources !== undefined && taintSources.length > 0 ? { taintSources } : {}),
  }

  if (mode === 'sync') {
    const res = await runtime.sendUserMessageAndWait(
      DEVICE_HOST_SCOPE, promptText, signal, undefined, undefined,
      { isRemoteDelegatedTurn: true, delegationContext },
    )
    return {
      ok: res.ok, delegationId, mode: 'sync', targetBotId: targetBot.id, targetBotName: targetBot.name,
      targetHostDeviceId: targetBot.hostDeviceId, reply: res.text,
      ...(res.createdTasks !== undefined && res.createdTasks.length > 0 ? { createdTasks: res.createdTasks } : {}),
      ...(!res.ok ? { error: res.text } : {}),
    }
  }

  const sendRes = await runtime.sendUserMessage(
    DEVICE_HOST_SCOPE, promptText, undefined, undefined,
    {
      isRemoteDelegatedTurn: true,
      delegationContext,
      onCompleted: res => {
        const cbPayload: BotDelegationCallbackPayload = {
          delegationId, callerBotId, targetBotId: targetBot.id, targetBotName: targetBot.name,
          targetHostDeviceId: targetBot.hostDeviceId, ok: res.ok, summary: res.text,
          ...(res.createdTasks !== undefined && res.createdTasks.length > 0 ? { createdTasks: res.createdTasks } : {}),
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
              payload: { ...cbPayload, callerBotId: targetBot.id, originalCallerBotId: callerBotId },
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
        ...(input.sourceTrust !== undefined ? { sourceTrust: input.sourceTrust } : {}),
        ...(input.taintSources !== undefined && input.taintSources.length > 0
          ? { taintSources: input.taintSources }
          : {}),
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

      if (mode === 'async') {
        recordPendingBotDelegation(deps, {
          delegationId,
          callerBotId: input.callerBotId,
          targetBotId: targetBot.id,
          targetHostDeviceId: targetBot.hostDeviceId,
        })
      }

      const timeoutMs =
        mode === 'sync' ? REMOTE_DELEGATE_SYNC_TIMEOUT_MS : REMOTE_DELEGATE_ASYNC_TIMEOUT_MS
      try {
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
        if (mode === 'async' && res.ok !== true) {
          removePendingBotDelegation(deps, delegationId)
        }
        return res
      } catch (error) {
        if (mode === 'async') removePendingBotDelegation(deps, delegationId)
        throw error
      }
    },
  }
}
