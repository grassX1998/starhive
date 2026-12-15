import {
  MISSION_CONTROL_ACTIONS,
  MISSION_PHASES,
  missionBudgetInputSchema,
  missionStageInputSchema,
  taskDeliveryOverrideSchema,
  type MissionControlAction,
  type MissionPhase,
} from '@starhive/protocol'

import { asNumber, asString, type HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

const STAGE_SCHEMA_DESC =
  '阶段数组（支持串行与并行扇出/扇入 DAG）：[{id, title, description?: string（建议填写简洁的一句话阶段目标）, prompt, projectPath, dependsOn?: string[], advanceOn?: "pr_merged"|"completed", deliveryOverride?: {autoMerge?, requireCiPass?, maxCiFixRounds?, maxConflictRounds?, mergeMethod?, highRiskPaths?}, baseRef?, branch?, engine?, model?, workspaceMode?, deviceId?}]'

export function buildMissionControlTools(backend: HostToolsBackend): HostToolDefinition[] {
  const bridge = backend.missions
  if (bridge === undefined) return []

  return [
    {
      name: 'create_mission',
      description:
        '创建多阶段确定性 Mission（由 Broker MissionRunner 0-Token 自动推进 DAG 阶段至结束，支持 PR 合并/任务完成推进、自动注入上游产出与失败熔断暂停）。',
      inputSchema: {
        type: 'object',
        required: ['goal', 'stages'],
        properties: {
          goal: { type: 'string', description: '长程编排总体目标' },
          title: { type: 'string', description: '可选短标题（默认取 goal 前 80 字）' },
          projectPath: { type: 'string', description: '主项目路径（默认取首个阶段 projectPath）' },
          stages: {
            type: 'array',
            description: STAGE_SCHEMA_DESC,
            items: {
              type: 'object',
              required: ['id', 'title', 'prompt', 'projectPath'],
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                description: {
                  type: 'string',
                  description: '简洁的一句话阶段目标说明（≤300字，建议填写，用于推进图节点直接展示）',
                },
                prompt: { type: 'string' },
                projectPath: { type: 'string' },
                dependsOn: { type: 'array', items: { type: 'string' } },
                advanceOn: { type: 'string', enum: ['pr_merged', 'completed'] },
                deliveryOverride: { type: 'object' },
                baseRef: { type: 'string' },
                branch: { type: 'string' },
                engine: { type: 'string' },
                model: { type: 'string' },
                workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'] },
                deviceId: { type: 'string' },
              },
            },
          },
          deliveryOverride: {
            type: 'object',
            description: 'Mission 级默认 PR 交付策略覆盖（单阶段可覆盖）',
          },
          maxStageFailures: {
            type: 'number',
            description: '单阶段连续失败熔断阈值（1-10，默认 2）',
          },
          budget: {
            type: 'object',
            description: '可选预算护栏 {maxChildTasks?, autoAdvanceEnabled?, expiresAt?}',
          },
          autoStart: {
            type: 'boolean',
            description: '创建后是否立即启动并派发入口阶段（默认 true）',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: false,
      execute: async input => {
        const goal = asString(input.goal)
        if (goal === undefined) return { text: '缺少必填参数 goal', isError: true }
        if (!Array.isArray(input.stages) || input.stages.length === 0) {
          return { text: 'stages 必须为非空数组', isError: true }
        }
        const stages = []
        for (let i = 0; i < input.stages.length; i += 1) {
          const parsed = missionStageInputSchema.safeParse(input.stages[i])
          if (!parsed.success) {
            return {
              text: `stages[${i}] 参数不合法：${parsed.error.message}`,
              isError: true,
            }
          }
          stages.push(parsed.data)
        }
        let deliveryOverride = undefined
        if (input.deliveryOverride !== undefined) {
          const parsed = taskDeliveryOverrideSchema.safeParse(input.deliveryOverride)
          if (!parsed.success) {
            return { text: `deliveryOverride 不合法：${parsed.error.message}`, isError: true }
          }
          deliveryOverride = parsed.data
        }
        let budget = undefined
        if (input.budget !== undefined) {
          const parsed = missionBudgetInputSchema.safeParse(input.budget)
          if (!parsed.success) {
            return { text: `budget 不合法：${parsed.error.message}`, isError: true }
          }
          budget = parsed.data
        }
        const title = asString(input.title)
        const projectPath = asString(input.projectPath)
        const maxStageFailures = asNumber(input.maxStageFailures)
        const autoStart = typeof input.autoStart === 'boolean' ? input.autoStart : true
        const res = await bridge.createMission({
          goal,
          stages,
          autoStart,
          ...(title !== undefined ? { title } : {}),
          ...(projectPath !== undefined ? { projectPath } : {}),
          ...(deliveryOverride !== undefined ? { deliveryOverride } : {}),
          ...(maxStageFailures !== undefined ? { maxStageFailures } : {}),
          ...(budget !== undefined ? { budget } : {}),
        })
        return { text: JSON.stringify({ ok: true, ...res }, null, 2) }
      },
    },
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
        const limit = asNumber(input.limit) ?? 30
        const data = await bridge.listMissions({
          ...(phase !== undefined ? { phase } : {}),
          ...(projectPath !== undefined ? { projectPath } : {}),
          limit,
        })
        return { text: JSON.stringify(data, null, 2) }
      },
    },
    {
      name: 'control_mission',
      description:
        '控制多阶段 Mission：start（启动）、pause（暂停）、resume（恢复/从失败阶段续跑）、cancel（取消）、skip_stage（跳过指定阶段）。',
      inputSchema: {
        type: 'object',
        required: ['chatId', 'action'],
        properties: {
          chatId: { type: 'string', description: 'Mission 任务 chatId' },
          action: {
            type: 'string',
            enum: [...MISSION_CONTROL_ACTIONS],
            description: '控制动作：start | pause | resume | cancel | skip_stage',
          },
          reason: { type: 'string', description: '暂停/取消/跳过原因说明' },
          stageId: { type: 'string', description: 'action=skip_stage 时必填：目标阶段 ID' },
          retryFailedStages: {
            type: 'boolean',
            description: 'action=resume 时是否同时重置失败阶段并从失败阶段续跑（默认 true）',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: false,
      execute: async input => {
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
        return { text: JSON.stringify({ ok: true, ...res }, null, 2) }
      },
    },
  ]
}
