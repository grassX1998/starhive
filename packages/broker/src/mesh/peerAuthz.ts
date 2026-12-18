import { readFileSync } from 'node:fs'

import {
  WORKSPACE_BOTS_REGISTRY_KEY,
  botRegistryRecordSchema,
  chatIdSchema,
  type BotDefinition,
  type BrokerRequestFrame,
} from '@starhive/protocol'

import { chatPaths } from '../chat/storage/paths.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'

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

type BotDelegationAction = 'delegate' | 'delegationCallback'

function extractBotDelegationAction(op: string, body: unknown): BotDelegationAction | undefined {
  if (op !== 'bot.rpc' || body === null || typeof body !== 'object') return undefined
  const action = (body as { action?: unknown }).action
  if (action === 'delegate' || action === 'delegationCallback') return action
  return undefined
}

export interface LocalChatAuthMeta {
  projectPath?: string
  archived?: boolean
  closedAt?: string
}

/** 构造本地 chat 鉴权元数据解析器（供入站 mTLS PeerSession 读取 projectPath/archived/closedAt）。 */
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
      return {
        ...(projectPath !== undefined ? { projectPath } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(closedAt !== undefined ? { closedAt } : {}),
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

/**
 * 基于 NS2 签名注册表的 Bot 身份绑定校验：
 * 1. `bots.registry[callerBotId]` 存在且未归档；
 * 2. `bot.hostDeviceId === peerDeviceId`（mTLS 证书已认证的对端身份绑定，防止冒充其他 Bot）；
 * 3. 所有 Bot 无领地全集群默认放行。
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
    callerBotId,
    botDelegationAction,
    callbackTargetBotId,
  } = input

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

  if (botDelegationAction === 'delegationCallback') {
    if (callbackTargetBotId !== undefined && callbackTargetBotId !== callerBotId) {
      return {
        allowed: false,
        reason: `delegationCallback 的 targetBotId "${callbackTargetBotId}" 与已认证调用方 Bot "${callerBotId}" 不匹配`,
      }
    }
    return { allowed: true, bot }
  }

  return { allowed: true, bot }
}

/**
 * PeerServer / PeerSession 服务端纵深授权检查：
 * 1. 已吊销（`revoked`）或未入域（`unknown`）对端一律物理拒绝；
 * 2. 所有活跃入域成员（`root` / `member`）平权放行；
 * 3. `subtask.*` RPC 强制校验请求体声明的 `parentNodeId` 严格等于已认证的 mTLS `peerDeviceId`。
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
  const { frame, peerDeviceId, selfDeviceId, workspace } = input

  if (workspace !== null) {
    const peerRole =
      typeof workspace.getRoleOf === 'function'
        ? workspace.getRoleOf(peerDeviceId)
        : typeof workspace.isMember === 'function'
          ? workspace.isMember(peerDeviceId)
            ? 'member'
            : 'unknown'
          : workspace.isTrustedRole(peerDeviceId)
            ? 'member'
            : 'unknown'

    const isRemote = peerDeviceId !== selfDeviceId
    if (isRemote && (peerRole === 'revoked' || peerRole === 'unknown')) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `设备 ${peerDeviceId} 已吊销或未授权，禁止调用 ${frame.op}`,
      )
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

  return undefined
}
