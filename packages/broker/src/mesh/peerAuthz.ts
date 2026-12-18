import { readFileSync } from 'node:fs'

import {
  BOT_LATERAL_ALLOWED_OPS,
  DELEGATION_GRANT_READONLY_OPS,
  STARHIVE_BOT_ID,
  WORKSPACE_BOTS_REGISTRY_KEY,
  WORKSPACE_BOTS_TAGS_KEY,
  botRegistryRecordSchema,
  botTagsRecordSchema,
  chatIdSchema,
  createBuiltinHostBot,
  delegationTaskGrantSchema,
  isBotScopeEnforced,
  isDelegationTaskGrantValid,
  isTargetAllowedForBot,
  parseHostBotDeviceId,
  type BotDefinition,
  type BotTagsRecord,
  type BrokerRequestFrame,
  type DelegationTaskGrant,
} from '@starhive/protocol'

import { chatPaths } from '../chat/storage/paths.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'

/**
 * 无论目标节点角色为何，均强制要求调用方为 Root / Trusted 管理角色的 RPC 集合。
 * 宿主在 `untrusted` 设备上的 Scenario Bot 绝对禁止调用其中任何一项。
 */
const ADMIN_ONLY_OPS = new Set<string>([
  'node.webConfig.set',
  'broker.directUpdate',
  'broker.update',
  'config.update',
  'agentConfig.apply',
  'agentConfig.syncSkillSource',
  'agentConfig.fetchSkillSource',
  'agentConfig.fetchSkillBlob',
  'tailnet.policy.publish',
  'tailnet.policy.rollback',
  'scm.accountPut',
  'scm.accountDelete',
  'engines.ensure',
  'engines.updateSystem',
  'sudo.exec',
  'sudo.audit',
  'flow.remoteCheck',
  'telemetry.pullClusters',
  'hostAgent.remote.deviceTaskCreate',
  'hostAgent.remote.projectRegister',
])

/** 允许不携带 `projectPath`/`chatId` 的只读发现白名单；其余操作缺项目归属一律拒绝。 */
const BOT_DISCOVERY_WITHOUT_PROJECT_OPS = new Set<string>([
  'projects.list',
  'hostAgent.remote.board',
  'chat.list',
])

export interface BotLateralAuthzResult {
  allowed: boolean
  bot?: BotDefinition
  reason?: string
}

function readSignedBotRegistry(workspace: WorkspaceRuntime): Record<string, BotDefinition> | null {
  const raw = workspace.getConfig<unknown>(WORKSPACE_BOTS_REGISTRY_KEY)
  if (raw === undefined) return null
  const parsed = botRegistryRecordSchema.safeParse(raw)
  return parsed.success ? parsed.data.bots : null
}

function readSignedBotTags(workspace: WorkspaceRuntime): BotTagsRecord | undefined {
  const raw = workspace.getConfig<unknown>(WORKSPACE_BOTS_TAGS_KEY)
  if (raw === undefined) return undefined
  const parsed = botTagsRecordSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

type BotDelegationAction = 'delegate' | 'delegationCallback'

function extractBotDelegationAction(op: string, body: unknown): BotDelegationAction | undefined {
  if (op !== 'bot.rpc' || body === null || typeof body !== 'object') return undefined
  const action = (body as { action?: unknown }).action
  if (action === 'delegate' || action === 'delegationCallback') return action
  return undefined
}

function extractTargetBotId(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const raw = (body as { botId?: unknown }).botId
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractDelegationCallbackTargetBotId(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const payload = (body as { payload?: unknown }).payload
  if (payload === null || typeof payload !== 'object') return undefined
  const raw = (payload as { targetBotId?: unknown }).targetBotId
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** 若调用方 Bot 开启了 `enforceScope=true`，构造按本节点项目路径过滤响应列表的谓词；否则返回 undefined。 */
export function createBotProjectFilter(input: {
  bot: BotDefinition
  selfDeviceId: string
  workspace: WorkspaceRuntime
}): ((projectPath: string) => boolean) | undefined {
  if (!isBotScopeEnforced(input.bot)) return undefined
  const tags = readSignedBotTags(input.workspace)
  return (projectPath: string) =>
    isTargetAllowedForBot(input.bot, { deviceId: input.selfDeviceId, projectPath }, tags)
}

function extractCallerBotId(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const record = body as { callerBotId?: unknown; payload?: unknown }
  if (typeof record.callerBotId === 'string' && record.callerBotId.trim().length > 0) {
    return record.callerBotId.trim()
  }
  if (record.payload !== null && typeof record.payload === 'object') {
    const nested = (record.payload as { callerBotId?: unknown }).callerBotId
    if (typeof nested === 'string' && nested.trim().length > 0) {
      return nested.trim()
    }
  }
  return undefined
}

function extractTargetProjectPath(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const record = body as { projectPath?: unknown; cwd?: unknown }
  if (typeof record.projectPath === 'string' && record.projectPath.trim().length > 0) {
    return record.projectPath.trim()
  }
  if (typeof record.cwd === 'string' && record.cwd.trim().length > 0) {
    return record.cwd.trim()
  }
  return undefined
}

function extractTargetChatId(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const raw = (body as { chatId?: unknown }).chatId
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractTargetChatIds(body: unknown): string[] | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const raw = (body as { chatIds?: unknown }).chatIds
  if (!Array.isArray(raw)) return undefined
  const ids = raw
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item.length > 0)
  return ids.length > 0 ? ids : undefined
}

export interface LocalChatAuthMeta {
  projectPath?: string
  archived?: boolean
  closedAt?: string
  delegationGrant?: DelegationTaskGrant
}

/** 构造本地 chat 鉴权元数据解析器（供入站 mTLS PeerSession 读取 projectPath/archived/closedAt/delegationGrant）。 */
export function createLocalChatMetaResolver(
  brokerRoot: string,
): (chatId: string) => LocalChatAuthMeta | undefined {
  return (chatId: string): LocalChatAuthMeta | undefined => {
    if (!chatIdSchema.safeParse(chatId).success) return undefined
    try {
      const raw = readFileSync(chatPaths(brokerRoot, chatId).metaPath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const projectPath =
        typeof parsed.projectPath === 'string' && parsed.projectPath.trim().length > 0
          ? parsed.projectPath.trim()
          : typeof parsed.cwd === 'string' && parsed.cwd.trim().length > 0
            ? parsed.cwd.trim()
            : undefined
      const archived = typeof parsed.archived === 'boolean' ? parsed.archived : undefined
      const closedAt =
        typeof parsed.closedAt === 'string' && parsed.closedAt.trim().length > 0
          ? parsed.closedAt.trim()
          : undefined
      const grantRes =
        parsed.delegationGrant !== undefined
          ? delegationTaskGrantSchema.safeParse(parsed.delegationGrant)
          : undefined
      return {
        ...(projectPath !== undefined ? { projectPath } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(closedAt !== undefined ? { closedAt } : {}),
        ...(grantRes?.success === true ? { delegationGrant: grantRes.data } : {}),
      }
    } catch {
      return undefined
    }
  }
}

/** 构造本地 chat 元数据归属解析器（供入站 mTLS PeerSession 解析 chatId 对应的真实 projectPath/cwd）。 */
export function createLocalChatProjectPathResolver(
  brokerRoot: string,
): (chatId: string) => string | undefined {
  const resolveMeta = createLocalChatMetaResolver(brokerRoot)
  return (chatId: string): string | undefined => resolveMeta(chatId)?.projectPath
}

function hasValidDelegationTaskGrantForFrame(input: {
  op: string
  body: unknown
  peerDeviceId: string
  callerBotId: string
  resolveChatMeta?: (chatId: string) => LocalChatAuthMeta | undefined
  nowMs: number
}): boolean {
  const { op, body, peerDeviceId, callerBotId, resolveChatMeta, nowMs } = input
  if (resolveChatMeta === undefined || !DELEGATION_GRANT_READONLY_OPS.has(op)) return false
  if (op === 'hostAgent.remote.board') {
    if (extractTargetProjectPath(body) !== undefined) return false
    const chatIds = extractTargetChatIds(body)
    if (chatIds === undefined) return false
    return chatIds.some(chatId => {
      const meta = resolveChatMeta(chatId)
      if (meta === undefined) return false
      return isDelegationTaskGrantValid({
        ...(meta.delegationGrant !== undefined ? { grant: meta.delegationGrant } : {}),
        ...(meta.archived !== undefined ? { archived: meta.archived } : {}),
        ...(meta.closedAt !== undefined ? { closedAt: meta.closedAt } : {}),
        peerDeviceId,
        callerBotId,
        op,
        nowMs,
      })
    })
  }
  const targetChatId = extractTargetChatId(body)
  if (targetChatId === undefined) return false
  const meta = resolveChatMeta(targetChatId)
  if (meta === undefined) return false
  return isDelegationTaskGrantValid({
    ...(meta.delegationGrant !== undefined ? { grant: meta.delegationGrant } : {}),
    ...(meta.archived !== undefined ? { archived: meta.archived } : {}),
    ...(meta.closedAt !== undefined ? { closedAt: meta.closedAt } : {}),
    peerDeviceId,
    callerBotId,
    op,
    nowMs,
  })
}

/**
 * 基于 NS2 签名注册表的受控 Bot 横向 RPC 校验：
 * 1. 操作必须属于 `BOT_LATERAL_ALLOWED_OPS` 工作面白名单或跨 Bot 协作委托 `bot.rpc(delegate/delegationCallback)`（严禁 `ADMIN_ONLY_OPS` 与裸系统操作）；
 * 2. `bots.registry[callerBotId]` 存在且未归档（由 Root/Trusted 签名写入 NS2）；
 * 3. `bot.hostDeviceId === peerDeviceId`（mTLS 证书已认证的对端身份绑定，防止冒充其他 Bot）；
 * 4. 仅当显式开启 `bot.scope.enforceScope === true` 时，校验目标 `(selfDeviceId, projectPath?)` 命中 `bot.scope`。
 */
export function verifyAuthorizedBotLateralCaller(input: {
  workspace: WorkspaceRuntime
  peerDeviceId: string
  selfDeviceId: string
  callerBotId: string
  op: string
  projectPath?: string
  botDelegationAction?: BotDelegationAction
  targetBotId?: string
  callbackTargetBotId?: string
}): BotLateralAuthzResult {
  const {
    workspace,
    peerDeviceId,
    selfDeviceId,
    callerBotId,
    op,
    projectPath,
    botDelegationAction,
    targetBotId,
    callbackTargetBotId,
  } = input

  if (
    ADMIN_ONLY_OPS.has(op) ||
    (!BOT_LATERAL_ALLOWED_OPS.has(op) && botDelegationAction === undefined)
  ) {
    return {
      allowed: false,
      reason: `Bot 横向通道不允许调用 ${op}`,
    }
  }

  const registry = readSignedBotRegistry(workspace)
  let bot = registry?.[callerBotId]
  if (
    bot === undefined &&
    (botDelegationAction === 'delegationCallback' || botDelegationAction === 'delegate')
  ) {
    const hostDevId = parseHostBotDeviceId(callerBotId)
    if (hostDevId !== null && hostDevId === peerDeviceId) {
      const member = workspace.getActiveMemberInfo(peerDeviceId)
      if (member !== undefined) {
        bot = createBuiltinHostBot(peerDeviceId, member.label)
      }
    }
  }
  if (bot === undefined || bot.archived === true) {
    return {
      allowed: false,
      reason: `未在 NS2 注册表中找到活跃 Bot "${callerBotId}"`,
    }
  }

  if (bot.hostDeviceId !== peerDeviceId) {
    return {
      allowed: false,
      reason: `Bot "${callerBotId}" 宿主绑定为 "${bot.hostDeviceId}"，与 mTLS 对端 "${peerDeviceId}" 不匹配`,
    }
  }

  if (botDelegationAction === 'delegate') {
    const targetBot = targetBotId !== undefined ? registry?.[targetBotId] : undefined
    const targetIsTrusted =
      targetBotId === STARHIVE_BOT_ID ||
      targetBot?.kind === 'starhive' ||
      workspace.isTrustedRole(selfDeviceId) ||
      (targetBot !== undefined && workspace.isTrustedRole(targetBot.hostDeviceId))
    if (targetIsTrusted) {
      return {
        allowed: false,
        reason: `禁止 untrusted 节点托管 Bot "${callerBotId}" 直接委派给受信任节点托管 Bot "${targetBotId ?? selfDeviceId}"`,
      }
    }
    const tags = readSignedBotTags(workspace)
    const inScope = isTargetAllowedForBot(bot, { deviceId: selfDeviceId }, tags)
    if (!inScope) {
      return {
        allowed: false,
        reason: `目标设备 "${selfDeviceId}" 不在 Bot "${callerBotId}" 领地范围内`,
      }
    }
    return { allowed: true, bot }
  }

  if (botDelegationAction === 'delegationCallback') {
    if (callbackTargetBotId !== undefined && callbackTargetBotId !== callerBotId) {
      return {
        allowed: false,
        reason: `delegationCallback 的 targetBotId "${callbackTargetBotId}" 与已认证调用方 Bot "${callerBotId}" 不匹配`,
      }
    }
    return { allowed: true, bot }
  }

  const tags = readSignedBotTags(workspace)
  const inScope = isTargetAllowedForBot(
    bot,
    {
      deviceId: selfDeviceId,
      ...(projectPath !== undefined ? { projectPath } : {}),
    },
    tags,
  )
  if (!inScope) {
    return {
      allowed: false,
      reason: `目标 (${selfDeviceId}${projectPath !== undefined ? `:${projectPath}` : ''}) 不在 Bot "${callerBotId}" 领地范围内`,
    }
  }

  return { allowed: true, bot }
}

/**
 * PeerServer / PeerSession 服务端纵深授权检查：
 * 1. 管理面 RPC（`ADMIN_ONLY_OPS`）强制要求调用方为活跃 Root / Trusted；
 * 2. 远端 `untrusted` 节点禁止一切无 `callerBotId` 的裸横向调用（无论目标节点角色为何）；
 * 3. 远端 `untrusted` 宿主上的 Scenario Bot 携带 `callerBotId` 时，经 NS2 签名注册表四步校验放行领地内工作面 RPC；
 * 4. `subtask.*` RPC 强制校验请求体声明的 `parentNodeId` 严格等于已认证的 mTLS `peerDeviceId`。
 */
export function assertPeerRequestAuthorized(input: {
  frame: BrokerRequestFrame
  peerDeviceId: string
  selfDeviceId: string
  workspace: WorkspaceRuntime | null
  resolveChatProjectPath?: (chatId: string) => string | undefined
  resolveChatMeta?: (chatId: string) => LocalChatAuthMeta | undefined
  nowMs?: () => number
}): BotDefinition | undefined {
  const { frame, peerDeviceId, selfDeviceId, workspace, resolveChatProjectPath, resolveChatMeta } =
    input
  let authorizedBot: BotDefinition | undefined

  if (workspace !== null) {
    const callerTrusted = workspace.isTrustedRole(peerDeviceId)
    const peerRole =
      typeof workspace.getRoleOf === 'function'
        ? workspace.getRoleOf(peerDeviceId)
        : callerTrusted
          ? 'trusted'
          : 'untrusted'
    if (ADMIN_ONLY_OPS.has(frame.op) && !callerTrusted) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `设备 ${peerDeviceId} 非管理角色，无权调用 ${frame.op}（FORBIDDEN_UNTRUSTED_PEER）`,
      )
    }

    const isRemote = peerDeviceId !== selfDeviceId
    if (isRemote && (peerRole === 'revoked' || peerRole === 'unknown')) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `设备 ${peerDeviceId} 已吊销或未授权，禁止调用 ${frame.op}`,
      )
    }
    if (isRemote && !callerTrusted) {
      const callerBotId = extractCallerBotId(frame.body)
      if (callerBotId === undefined) {
        throw new BrokerRequestError(
          'UNAUTHORIZED',
          `非管理角色设备 ${peerDeviceId} 禁止无 Bot 归属的裸横向调用 ${frame.op}`,
        )
      }
      if (
        peerRole === 'untrusted' &&
        hasValidDelegationTaskGrantForFrame({
          op: frame.op,
          body: frame.body,
          peerDeviceId,
          callerBotId,
          ...(resolveChatMeta !== undefined ? { resolveChatMeta } : {}),
          nowMs: input.nowMs?.() ?? Date.now(),
        })
      ) {
        return undefined
      }
      const botDelegationAction = extractBotDelegationAction(frame.op, frame.body)
      const targetBotId =
        botDelegationAction !== undefined ? extractTargetBotId(frame.body) : undefined
      const callbackTargetBotId =
        botDelegationAction === 'delegationCallback'
          ? extractDelegationCallbackTargetBotId(frame.body)
          : undefined
      const targetChatId = extractTargetChatId(frame.body)
      // 携带 chatId 的请求必须以本地 chat 元数据的真实归属为准，禁止信任请求体伪造的 projectPath。
      const targetProjectPath =
        targetChatId !== undefined
          ? (resolveChatMeta?.(targetChatId)?.projectPath ?? resolveChatProjectPath?.(targetChatId))
          : extractTargetProjectPath(frame.body)
      const callerBot = readSignedBotRegistry(workspace)?.[callerBotId]
      const scopeEnforced = callerBot !== undefined && isBotScopeEnforced(callerBot)
      if (
        botDelegationAction === undefined &&
        scopeEnforced &&
        targetProjectPath === undefined &&
        !BOT_DISCOVERY_WITHOUT_PROJECT_OPS.has(frame.op)
      ) {
        throw new BrokerRequestError(
          'UNAUTHORIZED',
          `受控 Bot 横向鉴权拒绝：${frame.op} 缺少可校验的项目归属${targetChatId !== undefined ? `（chatId=${targetChatId}）` : ''}`,
        )
      }
      const verdict = verifyAuthorizedBotLateralCaller({
        workspace,
        peerDeviceId,
        selfDeviceId,
        callerBotId,
        op: frame.op,
        ...(targetProjectPath !== undefined ? { projectPath: targetProjectPath } : {}),
        ...(botDelegationAction !== undefined ? { botDelegationAction } : {}),
        ...(targetBotId !== undefined ? { targetBotId } : {}),
        ...(callbackTargetBotId !== undefined ? { callbackTargetBotId } : {}),
      })
      if (!verdict.allowed) {
        throw new BrokerRequestError(
          'UNAUTHORIZED',
          `受控 Bot 横向鉴权拒绝：${verdict.reason ?? frame.op}`,
        )
      }
      authorizedBot = verdict.bot
    }
  }

  // 校验 Mesh 层 subtask.* 请求中的 parentNodeId 必须等于 mTLS 已认证的对端 deviceId。
  if (frame.op === 'subtask.create') {
    const claimed = (frame.body as { parent?: { nodeId?: string } }).parent?.nodeId
    if (claimed !== peerDeviceId) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        'subtask.create 的 parent.nodeId 与已认证对端设备身份不匹配',
      )
    }
  } else if (
    frame.op === 'subtask.dispatch' ||
    frame.op === 'subtask.detail' ||
    frame.op === 'subtask.interrupt' ||
    frame.op === 'subtask.archive'
  ) {
    const claimed = (frame.body as { parentNodeId?: string }).parentNodeId
    if (claimed !== peerDeviceId) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `${frame.op} 的 parentNodeId 与已认证对端设备身份不匹配`,
      )
    }
  }

  return authorizedBot
}
