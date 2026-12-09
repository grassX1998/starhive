import {
  flowContainsShellCommand,
  scenarioFlowUpsertInputSchema,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'

import type { ScenarioFlowEngine } from './engine.js'
import type { ScenarioFlowStore } from './store.js'

export interface BotFlowToolContext {
  botId: string
  store: ScenarioFlowStore
  engine: ScenarioFlowEngine
  /** 当前是否处于后台事件/定时轮次（Origin Gate：禁止直接写入含 shell command 的 Flow）。 */
  isEventTurn?: boolean
}

export interface FlowDraftCardPayload {
  __starhiveCard: 'flow_draft'
  botId: string
  flow: ScenarioFlowUpsertInput
  requiresConfirmation: boolean
  summary: string
}

/**
 * 对话式 Flow 构建工具实现：
 * - `draft_flow`：校验并输出结构化可视化预览卡 JSON，供前端渲染「确认启用」按钮（零副作用）；
 * - `upsert_flow`：落盘 Flow 至 NS2 / 本地（受 Origin Gate 保护，事件轮次禁止直接写入含命令的 Flow）；
 * - `run_flow_now`：立即触发一次指定 Flow；
 * - `list_flows`：返回当前 Bot 挂载的 Flow 与静默跳过统计。
 */
export async function executeBotFlowTool(
  ctx: BotFlowToolContext,
  toolName: 'draft_flow' | 'upsert_flow' | 'run_flow_now' | 'list_flows',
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
        notifyWhen: f.attentionGate.notifyWhen,
        lastStatus: f.lastStatus,
        silentCount: f.silentCount,
        pausedReason: f.pausedReason,
      })),
      recentRunCount: recentRuns.length,
    }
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

  if (toolName === 'upsert_flow') {
    const parsed = scenarioFlowUpsertInputSchema.parse({
      ...args,
      createdBy: args.createdBy ?? 'bot_conversation',
    })
    if (ctx.isEventTurn === true && flowContainsShellCommand(parsed)) {
      return {
        ok: false,
        blockedByOriginGate: true,
        error:
          '后台事件轮次禁止直接启用含 Shell 命令的 Flow，请改用 draft_flow 生成预览卡等待用户确认。',
      }
    }
    const saved = await ctx.store.upsertFlow(ctx.botId, parsed)
    return { ok: true, flow: saved }
  }

  // run_flow_now
  const flowId = typeof args.flowId === 'string' ? args.flowId.trim() : ''
  if (flowId.length === 0) {
    return { ok: false, error: 'flowId is required' }
  }
  const run = await ctx.engine.runFlowNow(ctx.botId, flowId)
  return { ok: true, run }
}
