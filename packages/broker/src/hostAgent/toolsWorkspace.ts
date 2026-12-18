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
      description: '将纯本地 Git Task 分支本地合并回基准分支（默认 ff-only）。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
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
      description: '获取指定任务（Git 或非 Git inplace/copy）相对基线的统一变更文件与 Diff。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          baseRef: { type: 'string', description: '可选：Git 基准引用（非 Git 忽略）' },
          maxChars: { type: 'number', description: '可选：返回补丁最大字符数' },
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
      description: '将非 Git 副本隔离（copy）Task 的变更三方比对后回写至主项目目录。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          overwriteConflicts: { type: 'boolean', description: '是否覆盖三方冲突（仅 user Turn 允许）' },
          paths: { type: 'array', items: { type: 'string' }, description: '可选：仅回写指定相对路径列表' },
          autoArchive: { type: 'boolean', description: '回写成功后是否自动安全归档' },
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
      description: '按基线快照回滚非 Git 原地（inplace）Task 的全部或指定文件改动（含自动回收后 24h 内备份）。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' }, description: '可选：仅回滚指定相对路径列表' },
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
