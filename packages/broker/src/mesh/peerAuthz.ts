import { readFileSync } from 'node:fs'

import {
  BOT_LATERAL_ALLOWED_OPS,
  WORKSPACE_BOTS_REGISTRY_KEY,
  WORKSPACE_BOTS_TAGS_KEY,
  botRegistryRecordSchema,
  botTagsRecordSchema,
  chatIdSchema,
  isBotScopeEnforced,
  isTargetAllowedForBot,
  type BotDefinition,
  type BotTagsRecord,
  type BrokerRequestFrame,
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

function isBotDelegationRpc(op: string, body: unknown): boolean {
  if (op !== 'bot.rpc' || body === null || typeof body !== 'object') return false
  const action = (body as { action?: unknown }).action
  return action === 'delegate' || action === 'delegationCallback'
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

/** 构造本地 chat 元数据归属解析器（供入站 mTLS PeerSession 解析 chatId 对应的真实 projectPath/cwd）。 */
export function createLocalChatProjectPathResolver(
  brokerRoot: string,
): (chatId: string) => string | undefined {
  return (chatId: string): string | undefined => {
    if (!chatIdSchema.safeParse(chatId).success) return undefined
    try {
      const raw = readFileSync(chatPaths(brokerRoot, chatId).metaPath, 'utf8')
      const parsed = JSON.parse(raw) as { projectPath?: unknown; cwd?: unknown }
      if (typeof parsed.projectPath === 'string' && parsed.projectPath.trim().length > 0) {
        return parsed.projectPath.trim()
      }
      if (typeof parsed.cwd === 'string' && parsed.cwd.trim().length > 0) {
        return parsed.cwd.trim()
      }
      return undefined
    } catch {
      return undefined
    }
  }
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
  allowBotDelegation?: boolean
}): BotLateralAuthzResult {
  const { workspace, peerDeviceId, selfDeviceId, callerBotId, op, projectPath, allowBotDelegation } =
    input

  if (ADMIN_ONLY_OPS.has(op) || (!BOT_LATERAL_ALLOWED_OPS.has(op) && allowBotDelegation !== true)) {
    return {
      allowed: false,
      reason: `Bot 横向通道不允许调用 ${op}`,
    }
  }

  const registry = readSignedBotRegistry(workspace)
  const bot = registry?.[callerBotId]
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

  if (allowBotDelegation !== true) {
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
}): void {
  const { frame, peerDeviceId, selfDeviceId, workspace, resolveChatProjectPath } = input

  if (workspace !== null) {
    const callerTrusted = workspace.isTrustedRole(peerDeviceId)
    if (ADMIN_ONLY_OPS.has(frame.op) && !callerTrusted) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `设备 ${peerDeviceId} 非管理角色，无权调用 ${frame.op}`,
      )
    }

    const isRemote = peerDeviceId !== selfDeviceId
    if (isRemote && !callerTrusted) {
      const callerBotId = extractCallerBotId(frame.body)
      if (callerBotId === undefined) {
        throw new BrokerRequestError(
          'UNAUTHORIZED',
          `非管理角色设备 ${peerDeviceId} 禁止无 Bot 归属的裸横向调用 ${frame.op}`,
        )
      }
      const allowBotDelegation = isBotDelegationRpc(frame.op, frame.body)
      const targetChatId = extractTargetChatId(frame.body)
      // 携带 chatId 的请求必须以本地 chat 元数据的真实归属为准，禁止信任请求体伪造的 projectPath。
      const targetProjectPath =
        targetChatId !== undefined
          ? resolveChatProjectPath?.(targetChatId)
          : extractTargetProjectPath(frame.body)
      const callerBot = readSignedBotRegistry(workspace)?.[callerBotId]
      const scopeEnforced = callerBot !== undefined && isBotScopeEnforced(callerBot)
      if (
        !allowBotDelegation &&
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
        ...(allowBotDelegation ? { allowBotDelegation: true } : {}),
      })
      if (!verdict.allowed) {
        throw new BrokerRequestError(
          'UNAUTHORIZED',
          `受控 Bot 横向鉴权拒绝：${verdict.reason ?? frame.op}`,
        )
      }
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
}
