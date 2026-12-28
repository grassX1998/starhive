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
      description: '将纯本地 Git Task 分支合并回基准分支（默认 ff-only）。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          strategy: { type: 'string', enum: ['ff-only', 'merge', 'squash'] },
          autoArchive: { type: 'boolean' },
        },
        additionalProperties: false,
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
          text: JSON.stringify(res, null, 2),
          ...(res.merged === false && res.reason === 'policy_denied' ? { isError: true } : {}),
        }
      },
    })
  }

  if (backend.getTaskDiff !== undefined) {
    tools.push({
      name: 'get_task_diff',
      description: '获取任务相对基线的变更文件与 Diff。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          baseRef: { type: 'string' },
          maxChars: { type: 'number' },
        },
        additionalProperties: false,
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
        return { text: JSON.stringify(res, null, 2) }
      },
    })
  }

  if (backend.applyTaskCopy !== undefined) {
    tools.push({
      name: 'apply_task_copy',
      description: '将非 Git copy Task 变更三方比对后回写主目录。',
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
        additionalProperties: false,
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
          text: JSON.stringify(res, null, 2),
          ...(blocked ? { isError: true } : {}),
        }
      },
    })
  }

  if (backend.rollbackTaskChanges !== undefined) {
    tools.push({
      name: 'rollback_task_changes',
      description: '按基线快照回滚非 Git inplace Task 的文件改动（含 24h 备份）。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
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
          text: JSON.stringify(res, null, 2),
          ...(isDenied ? { isError: true } : {}),
        }
      },
    })
  }

  return tools
}
