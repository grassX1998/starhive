import {
  flowContainsShellCommand,
  scenarioFlowUpsertInputSchema,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'

import { evaluateFlowActionGuard } from './actionGuard.js'
import type { ScenarioFlowEngine } from './engine.js'
import type { ScenarioFlowStore } from './store.js'

export interface BotFlowToolContext {
  botId: string
  store: ScenarioFlowStore
  engine: ScenarioFlowEngine
  /** 当前是否处于后台事件/定时轮次（Origin Gate：禁止直接执行 Flow 写操作）。 */
  isEventTurn?: boolean
  /** 当前是否携带外部不可信 Taint 上下文（硬禁止持久化 Flow 写操作）。 */
  isTaintedContext?: boolean
}

export interface FlowDraftCardPayload {
  __starhiveCard: 'flow_draft'
  botId: string
  flow: ScenarioFlowUpsertInput
  requiresConfirmation: boolean
  summary: string
}

export const BOT_FLOW_TOOL_NAMES = [
  'list_flows',
  'get_flow',
  'list_flow_runs',
  'draft_flow',
  'upsert_flow',
  'toggle_flow',
  'delete_flow',
  'run_flow_now',
] as const
export type BotFlowToolName = (typeof BOT_FLOW_TOOL_NAMES)[number]

const FLOW_WRITE_TOOLS = new Set<BotFlowToolName>([
  'upsert_flow',
  'toggle_flow',
  'delete_flow',
  'run_flow_now',
])

/**
 * 统一 Bot Flow 控制面工具实现：
 * - 只读工具（事件轮可用）：`list_flows` / `get_flow` / `list_flow_runs` / `draft_flow`（零副作用预览卡）；
 * - 写工具（受 Origin Gate 保护，事件轮次硬拦截）：`upsert_flow` / `toggle_flow` / `delete_flow` / `run_flow_now`。
 */
export async function executeBotFlowTool(
  ctx: BotFlowToolContext,
  toolName: BotFlowToolName,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (toolName === 'list_flows') {
    const flows = ctx.store.listFlows(ctx.botId)
    const recentRuns = ctx.store.listRecentRuns(ctx.botId, 15)
    return {
      botId: ctx.botId,
      flows: flows.map(f => ({
        id: f.id,
        name: f.name,
        enabled: f.enabled,
        trigger: f.trigger,
        stepsCount: f.steps.length,
        approvalMode: f.approvalPolicy?.mode ?? 'manual',
        notifyWhen: f.attentionGate.notifyWhen,
        lastStatus: f.lastStatus,
        silentCount: f.silentCount,
        pausedReason: f.pausedReason,
      })),
      recentRunCount: recentRuns.length,
    }
  }

  if (toolName === 'get_flow') {
    const flowId = typeof args.flowId === 'string' ? args.flowId.trim() : ''
    if (flowId.length === 0) return { ok: false, error: 'flowId is required' }
    const flow = ctx.store.getFlow(ctx.botId, flowId)
    if (flow === undefined) return { ok: false, error: `未找到 Flow "${flowId}"` }
    return { ok: true, flow }
  }

  if (toolName === 'list_flow_runs') {
    const flowId = typeof args.flowId === 'string' && args.flowId.trim().length > 0 ? args.flowId.trim() : undefined
    const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20
    const limit = Math.max(1, Math.min(100, rawLimit))
    const runs = ctx.store.listRecentRuns(ctx.botId, limit, flowId)
    return { botId: ctx.botId, runs }
  }

  if (toolName === 'draft_flow') {
    const parsed = scenarioFlowUpsertInputSchema.parse({
      ...args,
      createdBy: args.createdBy ?? 'bot_conversation',
    })
    const requiresConfirmation = flowContainsShellCommand(parsed)
    const card: FlowDraftCardPayload = {
      __starhiveCard: 'flow_draft',
      botId: ctx.botId,
      flow: parsed,
      requiresConfirmation,
      summary: `已起草 Flow「${parsed.name}」（${parsed.steps.length} 个步骤，打扰策略：${parsed.attentionGate?.notifyWhen ?? 'on_anomaly_or_proposal'}），请在预览卡中点击「确认启用」。`,
    }
    return card
  }

  if (FLOW_WRITE_TOOLS.has(toolName)) {
    const guard = evaluateFlowActionGuard(
      toolName as 'upsert_flow' | 'toggle_flow' | 'delete_flow' | 'run_flow_now',
      {
        ...(ctx.isEventTurn !== undefined ? { isEventTurn: ctx.isEventTurn } : {}),
        ...(ctx.isTaintedContext !== undefined ? { tainted: ctx.isTaintedContext } : {}),
      },
    )
    if (!guard.allowed) {
      return {
        ok: false,
        blockedByOriginGate: true,
        ...(guard.blockCode !== undefined ? { blockCode: guard.blockCode } : {}),
        error:
          guard.reason ??
          `后台事件或不可信上下文禁止直接执行 Flow 写操作（${toolName}），请改用 draft_flow 生成预览卡等待用户确认。`,
      }
    }
  }

  if (toolName === 'upsert_flow') {
    const parsed = scenarioFlowUpsertInputSchema.parse({
      ...args,
      createdBy: args.createdBy ?? 'bot_conversation',
    })
    const saved = await ctx.store.upsertFlow(ctx.botId, parsed)
    return { ok: true, flow: saved }
  }

  if (toolName === 'toggle_flow') {
    const flowId = typeof args.flowId === 'string' ? args.flowId.trim() : ''
    if (flowId.length === 0) return { ok: false, error: 'flowId is required' }
    const enabled = Boolean(args.enabled)
    const flow = await ctx.store.toggleFlow(ctx.botId, flowId, enabled)
    return { ok: true, flow }
  }

  if (toolName === 'delete_flow') {
    const flowId = typeof args.flowId === 'string' ? args.flowId.trim() : ''
    if (flowId.length === 0) return { ok: false, error: 'flowId is required' }
    const deleted = await ctx.store.deleteFlow(ctx.botId, flowId)
    return { ok: true, deleted }
  }

  // run_flow_now
  const flowId = typeof args.flowId === 'string' ? args.flowId.trim() : ''
  if (flowId.length === 0) {
    return { ok: false, error: 'flowId is required' }
  }
  const run = await ctx.engine.runFlowNow(ctx.botId, flowId)
  return { ok: true, run }
}
