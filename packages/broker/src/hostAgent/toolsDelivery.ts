import type { HostAgentScope } from '@starhive/protocol'

import { authorizeEventPauseTaskDelivery } from './eventAutonomy.js'
import { asString, type HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

export function buildDeliveryControlTools(
  scope: HostAgentScope,
  backend: HostToolsBackend,
  options: {
    isRemoteDelegatedTurn?: boolean
    turnL0Counter?: { used: number }
  } = {},
): HostToolDefinition[] {
  const turnL0Counter = options.turnL0Counter ?? { used: 0 }
  const denyRemoteWrite = (deviceId: string | undefined): { text: string; isError: true } | null => {
    if (options.isRemoteDelegatedTurn === true && deviceId !== undefined) {
      return {
        text: '权限拒绝：当前正处于跨设备被委托执行上下文中，禁止再次发起跨设备写操作（防环保护）',
        isError: true,
      }
    }
    return null
  }

  return [
    {
      name: 'resume_task_delivery',
      description: '恢复已暂停（paused）任务的 PR 自动交付托管。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          reason: { type: 'string', description: '恢复原因（用于审计）' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const reason = asString(input.reason)
        const res = await backend.resumeTaskDelivery({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          scope,
          ...(reason !== undefined ? { reason } : {}),
        })
        return { text: JSON.stringify(res), ...(res.ok ? {} : { isError: true }) }
      },
    },
    {
      name: 'pause_task_delivery',
      description:
        '可逆暂停指定任务的 PR 自动交付托管（支持审计原因；后续可通过 resume_task_delivery 恢复；event Turn 仅在无污点且归属本 Bot 时受 L0 预算放行）。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          reason: { type: 'string', description: '暂停原因（用于审计）' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: 'l0_guarded',
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const reason = asString(input.reason)
        const l0Auth = await authorizeEventPauseTaskDelivery({
          ctx,
          turnUsed: turnL0Counter.used,
          scope,
          chatId,
          ...(backend.eventAutonomy !== undefined ? { eventAutonomy: backend.eventAutonomy } : {}),
          ...(deviceId !== undefined ? { deviceId } : {}),
        })
        if (!l0Auth.allowed) return { text: l0Auth.reason, isError: true }
        const isL0Auto = l0Auth.autoHandled
        if (backend.pauseTaskDelivery === undefined) {
          return {
            text: JSON.stringify({
              ok: false,
              paused: false,
              chatId,
              code: 'unavailable',
              message: '当前后端未启用 PR 交付托管暂停能力',
            }),
            isError: true,
          }
        }
        const res = await backend.pauseTaskDelivery({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          scope,
          ...(reason !== undefined ? { reason } : {}),
        })
        if (isL0Auto && res.ok) {
          turnL0Counter.used += 1
          backend.eventAutonomy?.recordAutoAction()
        }
        return {
          text: JSON.stringify(res),
          ...(res.ok ? {} : { isError: true }),
          ...(isL0Auto && res.ok ? { autoHandled: true } : {}),
        }
      },
    },
  ]
}
