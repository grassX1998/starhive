import type { BotDefinition, BotKind, ScenarioFlow, ScenarioFlowRunRecord } from '@starhive/protocol'

import { evaluateFlowActionGuard } from '../flow/actionGuard.js'
import { executeBotFlowTool } from '../flow/botFlowTools.js'
import type { ScenarioFlowEngine } from '../flow/engine.js'
import type { ScenarioFlowStore } from '../flow/store.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import type { HostFlowToolName, HostFlowToolsBridge } from '../hostAgent/toolsShared.js'
import type { WorkspaceBotRegistryService } from './registry.js'

export interface CreateBotFlowToolsBridgeDeps {
  selfBotId: string
  selfBotKind: BotKind
  selfDeviceId: string
  registry: WorkspaceBotRegistryService
  flowStore: ScenarioFlowStore
  flowEngine: ScenarioFlowEngine
  getPeerPool: () => HostRemotePeerPool | null
}

const CROSS_BOT_READ_TOOLS = new Set<HostFlowToolName>([
  'list_flows',
  'get_flow',
  'list_flow_runs',
])

const CROSS_BOT_WRITE_TOOLS = new Set<HostFlowToolName>(['toggle_flow', 'delete_flow'])

function compactFlowSummary(f: ScenarioFlow) {
  return {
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
  }
}

function stripTargetBotId(args: Record<string, unknown>): Record<string, unknown> {
  if (!('targetBotId' in args)) return args
  const { targetBotId: _ignored, ...rest } = args
  return rest
}

/**
 * 构建单个 Bot 的 Unified Flow 控制面工具桥接：
 * - 所有 Bot（含 `bot:host:*` / `bot:scn_*` / `bot:starhive`）默认自管理自身归属的 Flow（`ownerBotId === self`）；
 * - 仅 Root/Trusted 节点上的创世总控 `bot:starhive` 开放受控跨 Bot `targetBotId` 盘点（含 `"*"` 全集群扫描）与停用/删除；
 * - 跨 Bot 写操作强制经过 Origin Gate（`evaluateFlowActionGuard`）并禁止在 `isRemoteDelegatedTurn` 委托轮次执行；
 * - 跨机对 `untrusted` 节点写操作完成后自动回写 NS2，彻底消除旧 NS2 快照阴影。
 */
export function createBotFlowToolsBridge(deps: CreateBotFlowToolsBridgeDeps): HostFlowToolsBridge {
  const canCrossBotGovern = deps.selfBotKind === 'starhive' && deps.registry.canWrite()

  const requestRemoteFlowList = async (
    bot: BotDefinition,
  ): Promise<{ flows: ScenarioFlow[]; recentRuns: ScenarioFlowRunRecord[] }> => {
    const pool = deps.getPeerPool()
    if (pool === null || !pool.isOnline(bot.hostDeviceId)) {
      throw new Error(`宿主节点 ${bot.hostDeviceId} 当前离线`)
    }
    const res = (await pool.request(
      bot.hostDeviceId,
      'bot.rpc',
      { botId: bot.id, action: 'flow.list', payload: {} },
      15_000,
    )) as { flows?: ScenarioFlow[]; recentRuns?: ScenarioFlowRunRecord[] }
    return {
      flows: Array.isArray(res?.flows) ? res.flows : [],
      recentRuns: Array.isArray(res?.recentRuns) ? res.recentRuns : [],
    }
  }

  const listClusterFlows = async () => {
    const bots = deps.registry.listBots({ includeBuiltinHosts: true, includeArchived: false })
    const pool = deps.getPeerPool()
    const entries = await Promise.all(
      bots.map(async bot => {
        if (bot.hostDeviceId === deps.selfDeviceId) {
          const flows = deps.flowStore.listFlows(bot.id)
          return {
            botId: bot.id,
            botName: bot.name,
            kind: bot.kind,
            hostDeviceId: bot.hostDeviceId,
            hostOnline: true,
            source: 'local' as const,
            flows: flows.map(compactFlowSummary),
          }
        }
        const hostOnline = pool !== null && pool.isOnline(bot.hostDeviceId)
        if (hostOnline) {
          try {
            const remote = await requestRemoteFlowList(bot)
            return {
              botId: bot.id,
              botName: bot.name,
              kind: bot.kind,
              hostDeviceId: bot.hostDeviceId,
              hostOnline: true,
              source: 'remote_rpc' as const,
              flows: remote.flows.map(compactFlowSummary),
            }
          } catch {
            // 远端 RPC 失败时降级读取 NS2 缓存
          }
        }
        const fallback = deps.flowStore.listFlows(bot.id)
        return {
          botId: bot.id,
          botName: bot.name,
          kind: bot.kind,
          hostDeviceId: bot.hostDeviceId,
          hostOnline,
          source: hostOnline ? ('ns2_fallback' as const) : ('ns2_offline' as const),
          flows: fallback.map(compactFlowSummary),
        }
      }),
    )
    const totalFlows = entries.reduce((sum, item) => sum + item.flows.length, 0)
    return {
      scope: 'cluster',
      totalBots: entries.length,
      totalFlows,
      bots: entries,
    }
  }

  const executeRemoteCrossBot = async (
    targetBot: BotDefinition,
    toolName: HostFlowToolName,
    cleanArgs: Record<string, unknown>,
    origin: 'user' | 'event',
  ): Promise<unknown> => {
    const pool = deps.getPeerPool()
    const hostOnline = pool !== null && pool.isOnline(targetBot.hostDeviceId)

    if (toolName === 'list_flows') {
      if (hostOnline) {
        const remote = await requestRemoteFlowList(targetBot)
        return {
          botId: targetBot.id,
          hostDeviceId: targetBot.hostDeviceId,
          hostOnline: true,
          source: 'remote_rpc',
          flows: remote.flows.map(compactFlowSummary),
          recentRunCount: remote.recentRuns.length,
        }
      }
      const cached = deps.flowStore.listFlows(targetBot.id)
      return {
        botId: targetBot.id,
        hostDeviceId: targetBot.hostDeviceId,
        hostOnline: false,
        source: 'ns2_offline',
        flows: cached.map(compactFlowSummary),
        recentRunCount: 0,
      }
    }

    if (toolName === 'get_flow') {
      const flowId = typeof cleanArgs.flowId === 'string' ? cleanArgs.flowId.trim() : ''
      if (flowId.length === 0) return { ok: false, error: 'flowId is required' }
      if (hostOnline) {
        const res = (await pool!.request(
          targetBot.hostDeviceId,
          'bot.rpc',
          { botId: targetBot.id, action: 'flow.get', payload: { flowId } },
          15_000,
        )) as { flow?: ScenarioFlow }
        if (res?.flow === undefined) return { ok: false, error: `未找到 Flow "${flowId}"` }
        return { ok: true, botId: targetBot.id, hostOnline: true, flow: res.flow }
      }
      const cached = deps.flowStore.getFlow(targetBot.id, flowId)
      if (cached === undefined) return { ok: false, error: `未找到 Flow "${flowId}"（宿主离线）` }
      return { ok: true, botId: targetBot.id, hostOnline: false, source: 'ns2_offline', flow: cached }
    }

    if (toolName === 'list_flow_runs') {
      if (!hostOnline) {
        return {
          ok: false,
          error: `Bot "${targetBot.id}" 的宿主节点 (${targetBot.hostDeviceId}) 当前离线，无法查询运行历史`,
        }
      }
      const flowId =
        typeof cleanArgs.flowId === 'string' && cleanArgs.flowId.trim().length > 0
          ? cleanArgs.flowId.trim()
          : undefined
      const rawLimit =
        typeof cleanArgs.limit === 'number' && Number.isFinite(cleanArgs.limit)
          ? Math.floor(cleanArgs.limit)
          : 20
      const limit = Math.max(1, Math.min(100, rawLimit))
      const res = (await pool!.request(
        targetBot.hostDeviceId,
        'bot.rpc',
        {
          botId: targetBot.id,
          action: 'flow.runs',
          payload: { ...(flowId !== undefined ? { flowId } : {}), limit },
        },
        15_000,
      )) as { runs?: ScenarioFlowRunRecord[] }
      return {
        botId: targetBot.id,
        hostDeviceId: targetBot.hostDeviceId,
        runs: Array.isArray(res?.runs) ? res.runs : [],
      }
    }

    // 跨机写操作（toggle_flow / delete_flow）
    const flowId = typeof cleanArgs.flowId === 'string' ? cleanArgs.flowId.trim() : ''
    if (flowId.length === 0) return { ok: false, error: 'flowId is required' }

    if (hostOnline) {
      const action = toolName === 'toggle_flow' ? 'flow.toggle' : 'flow.delete'
      const payload =
        toolName === 'toggle_flow'
          ? { flowId, enabled: Boolean(cleanArgs.enabled) }
          : { flowId }
      const rpcRes = (await pool!.request(
        targetBot.hostDeviceId,
        'bot.rpc',
        { botId: targetBot.id, action, payload },
        15_000,
      )) as Record<string, unknown>

      // 目标宿主非管理节点或 NS2 存在历史记录时，由管理节点回写最新定义到 NS2，根治 untrusted NS2 阴影
      let ns2Synced = false
      const shouldSyncNs2 =
        !deps.registry.isTrustedDevice(targetBot.hostDeviceId) ||
        deps.flowStore.hasNs2Record(targetBot.id)
      if (shouldSyncNs2) {
        const latest = await requestRemoteFlowList(targetBot)
        const maxUpdatedAt = latest.flows.reduce((max, item) => Math.max(max, item.updatedAt), 0)
        ns2Synced = await deps.flowStore.syncNs2Definitions(
          targetBot.id,
          latest.flows,
          maxUpdatedAt,
        )
      }

      return {
        ok: true,
        targetBotId: targetBot.id,
        targetHostDeviceId: targetBot.hostDeviceId,
        hostOnline: true,
        ns2Synced,
        ...rpcRes,
      }
    }

    // 远端离线且 NS2 存在记录时，允许在管理节点直接更新 NS2（节点上线后自动 Eager Push 同步）
    if (deps.flowStore.hasNs2Record(targetBot.id)) {
      const res = await executeBotFlowTool(
        {
          botId: targetBot.id,
          store: deps.flowStore,
          engine: deps.flowEngine,
          isEventTurn: origin === 'event',
        },
        toolName,
        cleanArgs,
      )
      return {
        ...(res !== null && typeof res === 'object' ? (res as Record<string, unknown>) : { result: res }),
        targetBotId: targetBot.id,
        targetHostDeviceId: targetBot.hostDeviceId,
        hostOnline: false,
        syncedViaNs2Only: true,
      }
    }

    return {
      ok: false,
      error: `Bot "${targetBot.id}" 的宿主节点 (${targetBot.hostDeviceId}) 当前离线且 NS2 中无 Flow 记录，请待节点上线后重试`,
    }
  }

  return {
    canCrossBotGovern,
    execute: async ({ toolName, args, origin, isRemoteDelegatedTurn }) => {
      const rawTarget = typeof args.targetBotId === 'string' ? args.targetBotId.trim() : ''
      const cleanArgs = stripTargetBotId(args)

      if (rawTarget.length === 0 || rawTarget === deps.selfBotId) {
        return executeBotFlowTool(
          {
            botId: deps.selfBotId,
            store: deps.flowStore,
            engine: deps.flowEngine,
            isEventTurn: origin === 'event',
          },
          toolName,
          cleanArgs,
        )
      }

      if (!canCrossBotGovern) {
        return {
          ok: false,
          error: '权限拒绝：仅受信任管理节点托管的 bot:starhive 允许通过 targetBotId 跨 Bot 治理 Flow',
        }
      }

      const isCrossRead = CROSS_BOT_READ_TOOLS.has(toolName)
      const isCrossWrite = CROSS_BOT_WRITE_TOOLS.has(toolName)
      if (!isCrossRead && !isCrossWrite) {
        return {
          ok: false,
          error: `权限拒绝：工具 ${toolName} 仅支持管理当前 Bot 自身 Flow，不支持跨 Bot targetBotId`,
        }
      }

      if (isCrossWrite) {
        const guard = evaluateFlowActionGuard(toolName as 'toggle_flow' | 'delete_flow', {
          isEventTurn: origin === 'event',
        })
        if (!guard.allowed) {
          return {
            ok: false,
            blockedByOriginGate: true,
            ...(guard.blockCode !== undefined ? { blockCode: guard.blockCode } : {}),
            error:
              guard.reason ??
              `后台事件或不可信上下文禁止执行跨 Bot Flow 写操作（${toolName}）`,
          }
        }
        if (isRemoteDelegatedTurn === true) {
          return {
            ok: false,
            error: `权限拒绝：远程/跨 Bot 委托轮次禁止执行跨 Bot Flow 写操作（${toolName}），请由用户在 bot:starhive 对话中直接发起`,
          }
        }
      }

      if (rawTarget === '*') {
        if (toolName !== 'list_flows') {
          return { ok: false, error: '仅 list_flows 支持 targetBotId="*" 集群汇总查询' }
        }
        return listClusterFlows()
      }

      const targetBot = deps.registry.getBot(rawTarget)
      if (targetBot === undefined || targetBot.archived === true) {
        return { ok: false, error: `未找到活跃 Bot "${rawTarget}"` }
      }

      if (targetBot.hostDeviceId === deps.selfDeviceId) {
        return executeBotFlowTool(
          {
            botId: targetBot.id,
            store: deps.flowStore,
            engine: deps.flowEngine,
            isEventTurn: origin === 'event',
          },
          toolName,
          cleanArgs,
        )
      }

      return executeRemoteCrossBot(targetBot, toolName, cleanArgs, origin)
    },
  }
}
