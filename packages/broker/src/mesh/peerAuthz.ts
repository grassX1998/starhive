import {
  WORKSPACE_BOTS_REGISTRY_KEY,
  botRegistryRecordSchema,
  type BotDefinition,
  type BrokerRequestFrame,
} from '@starhive/protocol'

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
}): void {
  const { frame, peerDeviceId, selfDeviceId, workspace } = input

  if (workspace !== null) {
    const peerRole =
      typeof workspace.getRoleOf === 'function'
        ? workspace.getRoleOf(peerDeviceId)
        : workspace.isMember(peerDeviceId)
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
}
