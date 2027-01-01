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
      description: 'Get Mission stages & triggers.',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          chatId: { type: 'string' },
        },
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        const chatId = asString(input.chatId)
        if (chatId === undefined) return { text: '缺少必填参数 chatId', isError: true }
        const data = await bridge.getMission(chatId)
        if (data === null) return { text: `未找到 Mission：${chatId}`, isError: true }
        return { text: JSON.stringify(data) }
      },
    },
    {
      name: 'list_missions',
      description: 'List Missions.',
      inputSchema: {
        type: 'object',
        properties: {
          phase: { type: 'string', enum: [...MISSION_PHASES, 'active', 'all'] },
          projectPath: { type: 'string' },
          ownerPlanChatId: { type: 'string' },
          limit: { type: 'number' },
        },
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
        return { text: JSON.stringify(data) }
      },
    },
    {
      name: 'control_mission',
      description: 'Control Mission (skip_stage needs stageId; resume/rerun_verify allow monotonic maxChildTasks 1..64 in user turn).',
      inputSchema: {
        type: 'object',
        required: ['chatId', 'action'],
        properties: {
          chatId: { type: 'string' },
          action: { type: 'string', enum: [...MISSION_CONTROL_ACTIONS] },
          reason: { type: 'string' },
          stageId: { type: 'string' },
          retryFailedStages: { type: 'boolean' },
          maxChildTasks: { type: 'number', description: '仅 resume/rerun_verify 可用，单调扩容子任务预算上限（1..64，不可缩容）' },
        },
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
        let maxChildTasks: number | undefined
        if (input.maxChildTasks !== undefined) {
          const parsedMax = asNumber(input.maxChildTasks)
          if (parsedMax === undefined || !Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 64) {
            return { text: 'maxChildTasks 必须为 1..64 之间的整数', isError: true }
          }
          maxChildTasks = parsedMax
        }
        const l0Auth = await authorizeEventControlMission({
          ctx,
          turnUsed: turnL0Counter.used,
          chatId,
          action,
          ...(maxChildTasks !== undefined ? { maxChildTasks } : {}),
          ...(backend.eventAutonomy !== undefined ? { eventAutonomy: backend.eventAutonomy } : {}),
        })
        if (!l0Auth.allowed) {
          return { text: l0Auth.reason, isError: true }
        }
        if (maxChildTasks !== undefined && action !== 'resume' && action !== 'rerun_verify') {
          return { text: `仅允许在 resume 或 rerun_verify 操作时扩容 maxChildTasks（当前 action=${action}）`, isError: true }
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
          ...(maxChildTasks !== undefined ? { maxChildTasks } : {}),
        })
        if (isL0Auto) {
          turnL0Counter.used += 1
          backend.eventAutonomy?.recordAutoAction()
        }
        return {
          text: JSON.stringify({ ok: true, ...res }),
          ...(isL0Auto ? { autoHandled: true } : {}),
        }
      },
    },
  ]
}
