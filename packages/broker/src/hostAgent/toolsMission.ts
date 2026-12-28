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
      description: '查询指定 Mission 阶段拓扑、进度与触发器。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          chatId: { type: 'string' },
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
      description: '列出多阶段编排 Mission 进度摘要。',
      inputSchema: {
        type: 'object',
        properties: {
          phase: { type: 'string', enum: [...MISSION_PHASES, 'active', 'all'], description: '默认 all' },
          projectPath: { type: 'string' },
          ownerPlanChatId: { type: 'string' },
          limit: { type: 'number', description: '默认 30' },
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
      description: '控制 Mission 生命周期（resume/skip_stage/rerun_verify/pause/cancel）。',
      inputSchema: {
        type: 'object',
        required: ['chatId', 'action'],
        properties: {
          chatId: { type: 'string' },
          action: { type: 'string', enum: [...MISSION_CONTROL_ACTIONS] },
          reason: { type: 'string' },
          stageId: { type: 'string', description: 'skip_stage 必填' },
          retryFailedStages: { type: 'boolean', description: 'resume 默认 true' },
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
