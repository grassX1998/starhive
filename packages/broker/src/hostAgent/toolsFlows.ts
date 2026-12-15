import type { HostFlowToolName, HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

const FLOW_MUTATION_INPUT_DESC =
  'trigger: { kind:"schedule", expr, timezone? } | { kind:"event", on } | { kind:"metric_threshold", metric, op, value, durationSec }; ' +
  'steps: Array<{ id, kind:"remote_check"|"dispatch_task"|"bot_synthesize", ... }>'

function formatFlowToolResult(res: unknown): { text: string; isError?: boolean } {
  const isError =
    res !== null &&
    typeof res === 'object' &&
    !Array.isArray(res) &&
    (res as { ok?: unknown }).ok === false
  return {
    text: JSON.stringify(res, null, 2),
    ...(isError ? { isError: true } : {}),
  }
}

/**
 * 构建 Unified Flow 控制面工具集（向所有 Bot 含 `bot:host:*` 统一开放自身 Flow 治理）：
 * - 只读工具（`list_flows` / `get_flow` / `list_flow_runs` / `draft_flow`）：`allowInEventTurn: true`；
 * - 写工具（`upsert_flow` / `toggle_flow` / `delete_flow` / `run_flow_now`）：强制 `resultKind: 'mutation'` + `allowInEventTurn: false`，
 *   由底层 `executeBotFlowTool` 同步执行 L4 Origin/Taint 双重门禁；
 * - 仅 Root/Trusted 节点的 `bot:starhive`（`canCrossBotGovern=true`）开放可选 `targetBotId` 跨 Bot 盘点与清理，
 *   且在 `isRemoteDelegatedTurn=true` 轮次隐藏并拦截跨 Bot 写参数。
 */
export function buildFlowControlTools(
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
  const bridge = backend.flows
  if (bridge === undefined) return []

  const allowCrossBotRead = bridge.canCrossBotGovern === true
  const allowCrossBotWrite =
    bridge.canCrossBotGovern === true && options.isRemoteDelegatedTurn !== true

  const invoke = async (
    toolName: HostFlowToolName,
    args: Record<string, unknown>,
    origin: 'user' | 'event',
  ): Promise<{ text: string; isError?: boolean }> => {
    try {
      const res = await bridge.execute({
        toolName,
        args,
        origin,
        ...(options.isRemoteDelegatedTurn === true ? { isRemoteDelegatedTurn: true } : {}),
      })
      return formatFlowToolResult(res)
    } catch (error) {
      return {
        text: error instanceof Error ? error.message : String(error),
        isError: true,
      }
    }
  }

  return [
    {
      name: 'list_flows',
      description: allowCrossBotRead
        ? '列出当前 Bot 归属的 Unified Flow（可传 targetBotId 查看指定 Bot 如 bot:host:<deviceId>，或传 "*" 盘点全集群活跃 Bot 的 Flow）。'
        : '列出当前 Bot 归属的 Unified Flow 与近期运行统计。',
      inputSchema: {
        type: 'object',
        properties: {
          ...(allowCrossBotRead
            ? {
                targetBotId: {
                  type: 'string',
                  description: '目标 Bot ID（如 bot:host:<deviceId>），或 "*" 汇总集群全部活跃 Bot 的 Flow',
                },
              }
            : {}),
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: (input, ctx) => invoke('list_flows', input, ctx.origin),
    },
    {
      name: 'get_flow',
      description: allowCrossBotRead
        ? '获取单个 Unified Flow 完整定义（可传 targetBotId 查看指定 Bot 下的 Flow）。'
        : '获取当前 Bot 下单个 Unified Flow 的完整定义。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: {
          flowId: { type: 'string' },
          ...(allowCrossBotRead
            ? { targetBotId: { type: 'string', description: '目标 Bot ID（默认当前 Bot）' } }
            : {}),
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: (input, ctx) => invoke('get_flow', input, ctx.origin),
    },
    {
      name: 'list_flow_runs',
      description: allowCrossBotRead
        ? '查看 Unified Flow 近期执行记录（可传 targetBotId 查看指定 Bot 的运行历史）。'
        : '查看当前 Bot 的 Unified Flow 近期执行记录。',
      inputSchema: {
        type: 'object',
        properties: {
          flowId: { type: 'string' },
          limit: { type: 'number', description: '返回条数（1..100，默认 20）' },
          ...(allowCrossBotRead
            ? { targetBotId: { type: 'string', description: '目标 Bot ID（默认当前 Bot）' } }
            : {}),
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: (input, ctx) => invoke('list_flow_runs', input, ctx.origin),
    },
    {
      name: 'draft_flow',
      description: `零副作用起草 Unified Flow 预览卡等待用户确认（${FLOW_MUTATION_INPUT_DESC}）。`,
      inputSchema: {
        type: 'object',
        required: ['name', 'trigger', 'steps'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          enabled: { type: 'boolean' },
          trigger: { type: 'object' },
          preflight: { type: 'object' },
          inputGuard: { type: 'object' },
          steps: { type: 'array', items: { type: 'object' } },
          approvalPolicy: { type: 'object' },
          attentionGate: { type: 'object' },
          guardrails: { type: 'object' },
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: (input, ctx) => invoke('draft_flow', input, ctx.origin),
    },
    {
      name: 'upsert_flow',
      description: `创建或更新归属当前 Bot 的 Unified Flow（仅用户轮次可用；${FLOW_MUTATION_INPUT_DESC}）。`,
      inputSchema: {
        type: 'object',
        required: ['name', 'trigger', 'steps'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          enabled: { type: 'boolean' },
          trigger: { type: 'object' },
          preflight: { type: 'object' },
          inputGuard: { type: 'object' },
          steps: { type: 'array', items: { type: 'object' } },
          approvalPolicy: { type: 'object' },
          attentionGate: { type: 'object' },
          guardrails: { type: 'object' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => invoke('upsert_flow', input, ctx.origin),
    },
    {
      name: 'toggle_flow',
      description: allowCrossBotWrite
        ? '启停 Unified Flow（仅用户轮次可用；可显式指定 targetBotId 停用其他 Bot 如 bot:host:<deviceId> 的残留 Flow）。'
        : '启停当前 Bot 归属的 Unified Flow（仅用户轮次可用）。',
      inputSchema: {
        type: 'object',
        required: ['flowId', 'enabled'],
        properties: {
          flowId: { type: 'string' },
          enabled: { type: 'boolean' },
          ...(allowCrossBotWrite
            ? { targetBotId: { type: 'string', description: '目标 Bot ID（如 bot:host:<deviceId>）' } }
            : {}),
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => invoke('toggle_flow', input, ctx.origin),
    },
    {
      name: 'delete_flow',
      description: allowCrossBotWrite
        ? '删除 Unified Flow（仅用户轮次可用；可显式指定 targetBotId 清理其他 Bot 如 bot:host:<deviceId> 的残留 Flow）。'
        : '删除当前 Bot 归属的 Unified Flow（仅用户轮次可用）。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: {
          flowId: { type: 'string' },
          ...(allowCrossBotWrite
            ? { targetBotId: { type: 'string', description: '目标 Bot ID（如 bot:host:<deviceId>）' } }
            : {}),
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => invoke('delete_flow', input, ctx.origin),
    },
    {
      name: 'run_flow_now',
      description: '立即手动触发当前 Bot 归属的指定 Unified Flow（仅用户轮次可用）。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: {
          flowId: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => invoke('run_flow_now', input, ctx.origin),
    },
  ]
}
