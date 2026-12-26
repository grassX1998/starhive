import {
  MISSION_CONTROL_ACTIONS,
  MISSION_PHASES,
  type MissionControlAction,
  type MissionPhase,
} from '@starhive/protocol'

import { authorizeEventControlMission } from './eventAutonomy.js'
import { asNumber, asString, type HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

export function buildMissionControlTools(
  backend: HostToolsBackend,
  options: { turnL0Counter?: { used: number } } = {},
): HostToolDefinition[] {
  const bridge = backend.missions
  if (bridge === undefined) return []
  const turnL0Counter = options.turnL0Counter ?? { used: 0 }

  return [
    {
      name: 'get_mission',
      description: '查询指定 Mission 的完整阶段拓扑账本、实时进度与关联触发器。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          chatId: { type: 'string', description: 'Mission 任务 chatId' },
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        const chatId = asString(input.chatId)
        if (chatId === undefined) return { text: '缺少必填参数 chatId', isError: true }
        const data = await bridge.getMission(chatId)
        if (data === null) return { text: `未找到 Mission：${chatId}`, isError: true }
        return { text: JSON.stringify(data, null, 2) }
      },
    },
    {
      name: 'list_missions',
      description: '列出多阶段编排 Mission 及其进度摘要。',
      inputSchema: {
        type: 'object',
        properties: {
          phase: {
            type: 'string',
            enum: [...MISSION_PHASES, 'active', 'all'],
            description: '状态过滤（默认 all；active 表示未完结）',
          },
          projectPath: { type: 'string', description: '按项目路径过滤' },
          ownerPlanChatId: { type: 'string', description: '按来源 Plan Task chatId 过滤' },
          limit: { type: 'number', description: '返回条数上限（默认 30）' },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const phaseRaw = asString(input.phase)
        const phase =
          phaseRaw === 'active' ||
          phaseRaw === 'all' ||
          (phaseRaw !== undefined && (MISSION_PHASES as readonly string[]).includes(phaseRaw))
            ? (phaseRaw as MissionPhase | 'active' | 'all')
            : undefined
        const projectPath = asString(input.projectPath)
        const ownerPlanChatId = asString(input.ownerPlanChatId)
        const limit = asNumber(input.limit) ?? 30
        const data = await bridge.listMissions({
          ...(phase !== undefined ? { phase } : {}),
          ...(projectPath !== undefined ? { projectPath } : {}),
          ...(ownerPlanChatId !== undefined ? { ownerPlanChatId } : {}),
          limit,
        })
        return { text: JSON.stringify(data, null, 2) }
      },
    },
    {
      name: 'control_mission',
      description:
        '控制 Mission 生命周期（resume 可从失败阶段续跑，skip_stage 需传 stageId，rerun_verify 原子跳过未完成 verify-fix-* 并重置重跑 __verify__）。',
      inputSchema: {
        type: 'object',
        required: ['chatId', 'action'],
        properties: {
          chatId: { type: 'string', description: 'Mission 任务 chatId' },
          action: {
            type: 'string',
            enum: [...MISSION_CONTROL_ACTIONS],
            description: '控制动作',
          },
          reason: { type: 'string', description: '暂停/取消/跳过原因' },
          stageId: { type: 'string', description: 'skip_stage 目标阶段 ID' },
          retryFailedStages: {
            type: 'boolean',
            description: 'resume 时重置并续跑失败阶段（默认 true）',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: 'l0_guarded',
      execute: async (input, ctx) => {
        const chatId = asString(input.chatId)
        const actionRaw = asString(input.action)
        if (chatId === undefined || actionRaw === undefined) {
          return { text: '缺少必填参数 chatId 或 action', isError: true }
        }
        if (!(MISSION_CONTROL_ACTIONS as readonly string[]).includes(actionRaw)) {
          return {
            text: `非法 action：${actionRaw}，支持 ${MISSION_CONTROL_ACTIONS.join(' | ')}`,
            isError: true,
          }
        }
        const action = actionRaw as MissionControlAction
        const stageId = asString(input.stageId)
        if (action === 'skip_stage' && stageId === undefined) {
          return { text: 'action=skip_stage 时必须提供 stageId', isError: true }
        }
        const l0Auth = await authorizeEventControlMission({
          ctx,
          turnUsed: turnL0Counter.used,
          chatId,
          action,
          ...(backend.eventAutonomy !== undefined ? { eventAutonomy: backend.eventAutonomy } : {}),
        })
        if (!l0Auth.allowed) {
          return { text: l0Auth.reason, isError: true }
        }
        const isL0Auto = l0Auth.autoHandled
        const reason = asString(input.reason)
        const retryFailedStages =
          typeof input.retryFailedStages === 'boolean' ? input.retryFailedStages : undefined
        const res = await bridge.controlMission({
          chatId,
          action,
          ...(reason !== undefined ? { reason } : {}),
          ...(stageId !== undefined ? { stageId } : {}),
          ...(retryFailedStages !== undefined ? { retryFailedStages } : {}),
        })
        if (isL0Auto) {
          turnL0Counter.used += 1
          backend.eventAutonomy?.recordAutoAction()
        }
        return {
          text: JSON.stringify({ ok: true, ...res }, null, 2),
          ...(isL0Auto ? { autoHandled: true } : {}),
        }
      },
    },
  ]
}
