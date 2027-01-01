import type { HostAgentScope } from '@starhive/protocol'

import { asNumber, asString, type HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

function asStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) out.push(item.trim())
  }
  return out.length > 0 ? out : undefined
}

/**
 * 构建工作区变更审计与交付工具集（`merge_task_local`、`get_task_diff`、`apply_task_copy`、`rollback_task_changes`）。
 */
export function buildWorkspaceControlTools(
  scope: HostAgentScope,
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
  const tools: HostToolDefinition[] = []
  const denyRemoteWrite = (deviceId: string | undefined): { text: string; isError: true } | null =>
    options.isRemoteDelegatedTurn === true && deviceId !== undefined
      ? {
          text: '权限拒绝：当前正处于跨设备被委托执行上下文中，禁止再次发起跨设备写操作（防环保护）',
          isError: true,
        }
      : null

  if (backend.mergeTaskLocal !== undefined) {
    tools.push({
      name: 'merge_task_local',
      description: 'Merge local Git task branch (default ff-only).',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          strategy: { type: 'string', enum: ['ff-only', 'merge', 'squash'] },
          autoArchive: { type: 'boolean' },
        },
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const strategy =
          input.strategy === 'ff-only' || input.strategy === 'merge' || input.strategy === 'squash'
            ? input.strategy
            : undefined
        const res = await backend.mergeTaskLocal!({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          scope,
          origin: ctx.origin,
          ...(strategy !== undefined ? { strategy } : {}),
          ...(input.autoArchive === true ? { autoArchive: true } : {}),
        })
        return {
          text: JSON.stringify(res),
          ...(res.merged === false && res.reason === 'policy_denied' ? { isError: true } : {}),
        }
      },
    })
  }

  if (backend.getTaskDiff !== undefined) {
    tools.push({
      name: 'get_task_diff',
      description: 'Get task diff vs base.',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          baseRef: { type: 'string' },
          maxChars: { type: 'number' },
        },
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const baseRef = asString(input.baseRef)
        const maxChars = asNumber(input.maxChars)
        const res = await backend.getTaskDiff!({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          scope,
          ...(baseRef !== undefined ? { baseRef } : {}),
          ...(maxChars !== undefined ? { maxChars } : {}),
        })
        return { text: JSON.stringify(res) }
      },
    })
  }

  if (backend.applyTaskCopy !== undefined) {
    tools.push({
      name: 'apply_task_copy',
      description: 'Apply copy task changes to main dir.',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          overwriteConflicts: { type: 'boolean' },
          paths: { type: 'array', items: { type: 'string' } },
          autoArchive: { type: 'boolean' },
        },
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const paths = asStringList(input.paths)
        const res = await backend.applyTaskCopy!({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          scope,
          origin: ctx.origin,
          ...(input.overwriteConflicts === true ? { overwriteConflicts: true } : {}),
          ...(paths !== undefined ? { paths } : {}),
          ...(input.autoArchive === true ? { autoArchive: true } : {}),
        })
        const blocked =
          res.applied === false &&
          (res.blockedReason === 'policy_denied' || res.blockedReason === 'high_risk_paths')
        return {
          text: JSON.stringify(res),
          ...(blocked ? { isError: true } : {}),
        }
      },
    })
  }

  if (backend.rollbackTaskChanges !== undefined) {
    tools.push({
      name: 'rollback_task_changes',
      description: 'Rollback inplace task changes (24h backup).',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const paths = asStringList(input.paths)
        const res = await backend.rollbackTaskChanges!({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          scope,
          origin: ctx.origin,
          ...(paths !== undefined ? { paths } : {}),
        })
        const isDenied = 'reason' in res && res.reason === 'policy_denied'
        return {
          text: JSON.stringify(res),
          ...(isDenied ? { isError: true } : {}),
        }
      },
    })
  }

  return tools
}
