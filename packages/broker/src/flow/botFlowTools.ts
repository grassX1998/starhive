import {
  STARHIVE_BOT_ID,
  flowContainsShellCommand,
  scenarioFlowUpsertInputSchema,
  type BotDefinition,
  type BotKind,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'

import { evaluateFlowActionGuard } from './actionGuard.js'
import type { ScenarioFlowEngine } from './engine.js'
import type { ScenarioFlowStore } from './store.js'

export type RemoteFlowRpcAction =
  | 'flow.list'
  | 'flow.get'
  | 'flow.runs'
  | 'flow.upsert'
  | 'flow.toggle'
  | 'flow.delete'
  | 'flow.runNow'

export interface BotFlowToolContext {
  botId: string
  /** 当前 Bot 类型（仅创世总控 `bot:starhive` 且在活跃入域节点上允许跨 Bot 治理）。 */
  botKind?: BotKind
  /** 当前节点是否具备活跃入域成员管理权限（未入域/已吊销节点绝不允许跨 Bot 治理）。 */
  isTrustedNode?: boolean
  store: ScenarioFlowStore
  engine: ScenarioFlowEngine
  /** 列出集群内所有活跃 Bot，供 `bot:starhive` 跨 Bot 核查与目标解析。 */
  listAllBots?: () => readonly BotDefinition[]
  /** 本机 deviceId（用于判断目标 Bot 是否宿主在远端节点）。 */
  selfDeviceId?: string
  /** 跨节点 Flow RPC 转发器（由活跃入域节点的 `bot:starhive` 经 `bot.rpc` 调用远端宿主）。 */
  dispatchRemoteFlowRpc?: (
    targetBot: BotDefinition,
    action: RemoteFlowRpcAction,
    payload: Record<string, unknown>,
  ) => Promise<unknown>
  /** 当前是否处于后台事件/定时轮次（Origin Gate：禁止直接执行 Flow 写操作）。 */
  isEventTurn?: boolean
  /** 当前是否携带外部不可信 Taint 上下文（硬禁止持久化 Flow 写操作）。 */
  isTaintedContext?: boolean
  /** 当前是否处于远程/跨 Bot 委托轮次（禁止执行跨 Bot Flow 写操作，防借刀越权）。 */
  isRemoteDelegatedTurn?: boolean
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

/** 判断 Flow 是否包含长耗时等待步骤（需强制降级为异步后台启动，避免阻塞同步调用）。 */
export function hasLongRunningFlowStep(flow: ScenarioFlow): boolean {
  return flow.steps.some(
    step => step.kind === 'dispatch_task' && step.awaitCompletion === true,
  )
}

/** 判断当前上下文是否具备创世总控 Bot（`bot:starhive`）的跨 Bot Flow 治理权限。 */
export function canManageCrossBotFlows(
  ctx: Pick<BotFlowToolContext, 'botId' | 'botKind' | 'isTrustedNode'>,
): boolean {
  return (
    ctx.botId === STARHIVE_BOT_ID &&
    (ctx.botKind === undefined || ctx.botKind === 'starhive') &&
    ctx.isTrustedNode === true
  )
}

function summarizeFlow(f: ScenarioFlow) {
  return {
    id: f.id,
    botId: f.botId,
    name: f.name,
    enabled: f.enabled,
    trigger: f.trigger,
    stepsCount: f.steps.length,
    approvalMode: f.approvalPolicy?.mode ?? 'manual',
    notifyWhen: f.attentionGate.notifyWhen,
    createdBy: f.createdBy,
    lastStatus: f.lastStatus,
    silentCount: f.silentCount,
    pausedReason: f.pausedReason,
  }
}

function mergeFlowsById(localFlows: readonly ScenarioFlow[], remoteFlows: readonly ScenarioFlow[]): ScenarioFlow[] {
  const map = new Map<string, ScenarioFlow>()
  for (const f of localFlows) map.set(f.id, f)
  for (const f of remoteFlows) map.set(f.id, f)
  return [...map.values()]
}

function isRemoteHostedBot(
  ctx: BotFlowToolContext,
  targetBot: BotDefinition | undefined,
): targetBot is BotDefinition {
  return (
    targetBot !== undefined &&
    ctx.selfDeviceId !== undefined &&
    targetBot.hostDeviceId !== ctx.selfDeviceId
  )
}

function isRemoteBot(ctx: BotFlowToolContext, targetBot: BotDefinition | undefined): targetBot is BotDefinition {
  return isRemoteHostedBot(ctx, targetBot) && ctx.dispatchRemoteFlowRpc !== undefined
}

type TargetResolution =
  | { ok: true; targetBotId: string; targetBot?: BotDefinition; wildcard: boolean }
  | { ok: false; error: string }

function resolveTargetBot(
  ctx: BotFlowToolContext,
  args: Record<string, unknown>,
  allowWildcard: boolean,
): TargetResolution {
  const rawTarget = typeof args.targetBotId === 'string' ? args.targetBotId.trim() : ''
  if (rawTarget.length === 0 || rawTarget === ctx.botId) {
    const selfBot = ctx.listAllBots?.().find(b => b.id === ctx.botId)
    return {
      ok: true,
      targetBotId: ctx.botId,
      ...(selfBot !== undefined ? { targetBot: selfBot } : {}),
      wildcard: false,
    }
  }

  if (!canManageCrossBotFlows(ctx)) {
    return {
      ok: false,
      error: '权限拒绝：仅创世总控 Bot (bot:starhive) 在受信任管理节点上允许跨 Bot 核查或管理 Flow',
    }
  }

  if (rawTarget === '*') {
    if (!allowWildcard) {
      return { ok: false, error: '当前工具不支持 targetBotId="*"，请指定具体的目标 Bot ID' }
    }
    return { ok: true, targetBotId: '*', wildcard: true }
  }

  if (ctx.listAllBots !== undefined) {
    const found = ctx.listAllBots().find(b => b.id === rawTarget)
    if (found === undefined) {
      return { ok: false, error: `未找到目标 Bot "${rawTarget}"` }
    }
    return { ok: true, targetBotId: found.id, targetBot: found, wildcard: false }
  }

  return { ok: true, targetBotId: rawTarget, wildcard: false }
}

async function listBotFlowsWithRemoteMerge(
  ctx: BotFlowToolContext,
  targetBotId: string,
  targetBot: BotDefinition | undefined,
): Promise<{ flows: ScenarioFlow[]; recentRunCount: number; remoteReachable?: boolean }> {
  const localFlows = ctx.store.listFlows(targetBotId)
  let recentRunCount = ctx.store.listRecentRuns(targetBotId, 15).length

  if (!isRemoteBot(ctx, targetBot)) {
    return { flows: localFlows, recentRunCount }
  }

  try {
    const res = (await ctx.dispatchRemoteFlowRpc!(targetBot, 'flow.list', {})) as {
      flows?: ScenarioFlow[]
      recentRuns?: ScenarioFlowRunRecord[]
    }
    const remoteFlows = Array.isArray(res?.flows) ? res.flows : []
    if (Array.isArray(res?.recentRuns)) recentRunCount = res.recentRuns.length
    return {
      flows: mergeFlowsById(localFlows, remoteFlows),
      recentRunCount,
      remoteReachable: true,
    }
  } catch {
    return { flows: localFlows, recentRunCount, remoteReachable: false }
  }
}

/**
 * 统一 Bot Flow 控制面工具实现：
 * - 只读工具（事件轮可用）：`list_flows` / `get_flow` / `list_flow_runs` / `draft_flow`（零副作用预览卡）；
 * - 写工具（受 Origin Gate 保护，事件轮次硬拦截）：`upsert_flow` / `toggle_flow` / `delete_flow` / `run_flow_now`；
 * - 跨 Bot 治理：仅创世总控 Bot（`bot:starhive`）在 Root/Trusted 受信任管理节点上可传 `targetBotId`（`list_flows` 支持 `"*"`）核查与清理遗留 Host Bot / Scenario Bot 的 Flow。
 */
export async function executeBotFlowTool(
  ctx: BotFlowToolContext,
  toolName: BotFlowToolName,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (toolName === 'list_flows') {
    const target = resolveTargetBot(ctx, args, true)
    if (!target.ok) return { ok: false, error: target.error }

    if (target.wildcard) {
      const allBots = ctx.listAllBots?.() ?? []
      const botItems = await Promise.all(
        allBots.map(async bot => {
          const listed = await listBotFlowsWithRemoteMerge(ctx, bot.id, bot)
          return {
            botId: bot.id,
            botName: bot.name,
            botKind: bot.kind,
            hostDeviceId: bot.hostDeviceId,
            flows: listed.flows.map(summarizeFlow),
            recentRunCount: listed.recentRunCount,
            ...(listed.remoteReachable !== undefined ? { remoteReachable: listed.remoteReachable } : {}),
          }
        }),
      )
      const totalFlows = botItems.reduce((sum, item) => sum + item.flows.length, 0)
      return {
        botId: ctx.botId,
        targetBotId: '*',
        bots: botItems,
        totalFlows,
      }
    }

    const listed = await listBotFlowsWithRemoteMerge(ctx, target.targetBotId, target.targetBot)
    return {
      botId: target.targetBotId,
      flows: listed.flows.map(summarizeFlow),
      recentRunCount: listed.recentRunCount,
      ...(listed.remoteReachable !== undefined ? { remoteReachable: listed.remoteReachable } : {}),
    }
  }

  if (toolName === 'get_flow') {
    const target = resolveTargetBot(ctx, args, false)
    if (!target.ok) return { ok: false, error: target.error }
    const flowId = typeof args.flowId === 'string' ? args.flowId.trim() : ''
    if (flowId.length === 0) return { ok: false, error: 'flowId is required' }

    const localFlow = ctx.store.getFlow(target.targetBotId, flowId)
    if (localFlow !== undefined) return { ok: true, botId: target.targetBotId, flow: localFlow }

    if (isRemoteBot(ctx, target.targetBot)) {
      try {
        const res = (await ctx.dispatchRemoteFlowRpc!(target.targetBot, 'flow.get', { flowId })) as {
          flow?: ScenarioFlow
        }
        if (res?.flow !== undefined) {
          return { ok: true, botId: target.targetBotId, flow: res.flow }
        }
      } catch {
        // 远端未找到或离线，回落统一 NOT_FOUND 响应
      }
    }
    return { ok: false, error: `未找到 Flow "${flowId}"` }
  }

  if (toolName === 'list_flow_runs') {
    const target = resolveTargetBot(ctx, args, false)
    if (!target.ok) return { ok: false, error: target.error }
    const flowId = typeof args.flowId === 'string' && args.flowId.trim().length > 0 ? args.flowId.trim() : undefined
    const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20
    const limit = Math.max(1, Math.min(100, rawLimit))

    if (isRemoteBot(ctx, target.targetBot)) {
      try {
        const res = (await ctx.dispatchRemoteFlowRpc!(target.targetBot, 'flow.runs', {
          limit,
          ...(flowId !== undefined ? { flowId } : {}),
        })) as { runs?: ScenarioFlowRunRecord[] }
        if (Array.isArray(res?.runs)) {
          return { botId: target.targetBotId, runs: res.runs, remoteReachable: true }
        }
      } catch {
        // 远端离线时回退本地缓存
      }
    }

    const runs = ctx.store.listRecentRuns(target.targetBotId, limit, flowId)
    return { botId: target.targetBotId, runs }
  }

  if (toolName === 'draft_flow') {
    const target = resolveTargetBot(ctx, args, false)
    if (!target.ok) return { ok: false, error: target.error }
    const { targetBotId: _ignored, ...flowArgs } = args
    const parsed = scenarioFlowUpsertInputSchema.parse({
      ...flowArgs,
      createdBy: flowArgs.createdBy ?? 'bot_conversation',
    })
    const requiresConfirmation = flowContainsShellCommand(parsed)
    const card: FlowDraftCardPayload = {
      __starhiveCard: 'flow_draft',
      botId: target.targetBotId,
      flow: parsed,
      requiresConfirmation,
      summary: `已起草 Flow「${parsed.name}」（${parsed.steps.length} 个步骤，打扰策略：${parsed.attentionGate?.notifyWhen ?? 'on_anomaly_or_finding'}），请在预览卡中点击「确认启用」。`,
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

  const target = resolveTargetBot(ctx, args, false)
  if (!target.ok) return { ok: false, error: target.error }

  if (
    FLOW_WRITE_TOOLS.has(toolName) &&
    target.targetBotId !== ctx.botId &&
    ctx.isRemoteDelegatedTurn === true
  ) {
    return {
      ok: false,
      error: `权限拒绝：远程/跨 Bot 委托轮次禁止执行跨 Bot Flow 写操作（${toolName}），请由用户在 bot:starhive 对话中直接发起`,
    }
  }

  if (toolName === 'upsert_flow') {
    const { targetBotId: _ignored, ...flowArgs } = args
    const parsed = scenarioFlowUpsertInputSchema.parse({
      ...flowArgs,
      createdBy: flowArgs.createdBy ?? 'bot_conversation',
    })
    if (isRemoteHostedBot(ctx, target.targetBot)) {
      if (ctx.dispatchRemoteFlowRpc === undefined) {
        return {
          ok: false,
          error: `目标 Bot "${target.targetBotId}" 宿主在远端节点 "${target.targetBot.hostDeviceId}"，但当前未配置跨节点 Flow RPC 转发器，已中止以避免误写本机存储`,
        }
      }
      try {
        const res = (await ctx.dispatchRemoteFlowRpc(target.targetBot, 'flow.upsert', {
          flow: parsed,
        })) as { flow?: ScenarioFlow }
        if (res?.flow === undefined) {
          return {
            ok: false,
            error: `远端节点 "${target.targetBot.hostDeviceId}" 未返回保存后的 Flow 结果`,
          }
        }
        return { ok: true, botId: target.targetBotId, flow: res.flow, remoteSynced: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    const saved = await ctx.store.upsertFlow(target.targetBotId, parsed)
    return { ok: true, botId: target.targetBotId, flow: saved }
  }

  if (toolName === 'toggle_flow') {
    const flowId = typeof args.flowId === 'string' ? args.flowId.trim() : ''
    if (flowId.length === 0) return { ok: false, error: 'flowId is required' }
    const enabled = Boolean(args.enabled)

    const localExists = ctx.store.getFlow(target.targetBotId, flowId) !== undefined
    let toggledFlow: ScenarioFlow | undefined
    if (localExists) {
      toggledFlow = await ctx.store.toggleFlow(target.targetBotId, flowId, enabled)
    }

    if (isRemoteBot(ctx, target.targetBot)) {
      try {
        const res = (await ctx.dispatchRemoteFlowRpc!(target.targetBot, 'flow.toggle', {
          flowId,
          enabled,
        })) as { flow?: ScenarioFlow }
        if (res?.flow !== undefined) {
          return { ok: true, botId: target.targetBotId, flow: toggledFlow ?? res.flow, remoteSynced: true }
        }
      } catch (err) {
        if (toggledFlow !== undefined) {
          return { ok: true, botId: target.targetBotId, flow: toggledFlow, remoteSynced: false }
        }
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    if (toggledFlow === undefined) {
      return { ok: false, error: `未找到 Flow "${flowId}"` }
    }
    return { ok: true, botId: target.targetBotId, flow: toggledFlow }
  }

  if (toolName === 'delete_flow') {
    const flowId = typeof args.flowId === 'string' ? args.flowId.trim() : ''
    if (flowId.length === 0) return { ok: false, error: 'flowId is required' }

    const deletedLocal = await ctx.store.deleteFlow(target.targetBotId, flowId)
    let deletedRemote = false
    let remoteSynced: boolean | undefined

    if (isRemoteBot(ctx, target.targetBot)) {
      try {
        const res = (await ctx.dispatchRemoteFlowRpc!(target.targetBot, 'flow.delete', { flowId })) as {
          deleted?: boolean
        }
        deletedRemote = Boolean(res?.deleted)
        remoteSynced = true
      } catch {
        remoteSynced = false
      }
    }

    return {
      ok: true,
      botId: target.targetBotId,
      deleted: deletedLocal || deletedRemote,
      ...(remoteSynced !== undefined ? { remoteSynced } : {}),
    }
  }

  // run_flow_now
  const flowId = typeof args.flowId === 'string' ? args.flowId.trim() : ''
  if (flowId.length === 0) {
    return { ok: false, error: 'flowId is required' }
  }
  const requestedWait = args.wait === true
  if (isRemoteBot(ctx, target.targetBot)) {
    const res = (await ctx.dispatchRemoteFlowRpc!(target.targetBot, 'flow.runNow', {
      flowId,
      ...(requestedWait ? { wait: true } : {}),
    })) as Record<string, unknown>
    return { ok: res.accepted !== false, botId: target.targetBotId, ...res }
  }
  const flow = ctx.store.getFlow(target.targetBotId, flowId)
  if (flow === undefined) {
    return { ok: false, error: `未找到 Flow "${flowId}"` }
  }
  const hasLongRunningStep = hasLongRunningFlowStep(flow)
  if (requestedWait && !hasLongRunningStep) {
    const run = await ctx.engine.runFlowNow(target.targetBotId, flowId, { forceNotify: false })
    return { ok: true, botId: target.targetBotId, async: false, run }
  }

  const started = ctx.engine.startFlowNow(target.targetBotId, flowId, { forceNotify: true })
  if (!started.accepted) {
    return {
      ok: false,
      accepted: false,
      async: true,
      botId: target.targetBotId,
      runId: started.run.runId,
      flowId,
      flowName: started.flowName,
      status: started.run.status,
      error: started.run.preflightReason ?? '并发上限冲突，跳过本次触发',
    }
  }
  return {
    ok: true,
    accepted: true,
    async: true,
    botId: target.targetBotId,
    ...(requestedWait && hasLongRunningStep ? { waitDowngraded: true } : {}),
    runId: started.run.runId,
    flowId,
    flowName: started.flowName,
    status: started.run.status,
    startedAt: started.run.startedAt,
    willNotifyOnComplete: started.willNotifyOnComplete,
    message: `Flow「${started.flowName}」已在后台启动（runId=${started.run.runId}），完成后会自动唤醒汇报，请立即回复用户并结束本轮，禁止轮询 list_flow_runs。`,
  }
}
