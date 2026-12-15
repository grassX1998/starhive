import type { BotFlowToolName } from '../flow/botFlowTools.js'
import type { HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

function toToolResult(res: unknown): { text: string; isError?: boolean } {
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
 * 构建 Unified Scenario Flow 控制面工具集：
 * - 仅向挂载了 `backend.flows` 的 Scenario / Starhive Bot 暴露（单机 Host Bot 不暴露）；
 * - 创世总控 Bot（`bot:starhive`）在 Root/Trusted 节点上额外开放受控的 `targetBotId` 跨 Bot 治理参数（`list_flows` 支持 `"*"` 全集群核查与清理遗留 Host Bot 旧 Flow）；
 * - 写工具（`upsert_flow` / `toggle_flow` / `delete_flow` / `run_flow_now`）在 `allowInEventTurn=false` 与 `executeBotFlowTool` Origin Gate 下双重防护。
 */
export function buildFlowControlTools(backend: HostToolsBackend): HostToolDefinition[] {
  const bridge = backend.flows
  if (bridge === undefined) return []

  const crossBotProp = bridge.canManageCrossBotFlows
    ? {
        targetBotId: {
          type: 'string',
          description: '可选目标 Bot ID（仅 bot:starhive 管理节点可用，用于跨 Bot 核查/治理遗留 Host Bot 或 Scenario Bot 的 Flow）',
        },
      }
    : {}

  const crossBotListProp = bridge.canManageCrossBotFlows
    ? {
        targetBotId: {
          type: 'string',
          description: '可选目标 Bot ID（省略查自身；"*" 盘点全集群所有 Bot 与内置 Host Bot 的 Flow）',
        },
      }
    : {}

  const run = async (toolName: BotFlowToolName, input: Record<string, unknown>) =>
    toToolResult(await bridge.execute(toolName, input))

  return [
    {
      name: 'list_flows',
      description: bridge.canManageCrossBotFlows
        ? '列出当前 Bot、指定 Bot 或全集群（targetBotId="*"）的 Scenario Flow 与遗留迁移标记。'
        : '列出当前 Bot 归属的 Scenario Flow 与运行状态摘要。',
      inputSchema: {
        type: 'object',
        properties: { ...crossBotListProp },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: input => run('list_flows', input),
    },
    {
      name: 'get_flow',
      description: '获取单个 Scenario Flow 的完整定义与配置。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: {
          flowId: { type: 'string' },
          ...crossBotProp,
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: input => run('get_flow', input),
    },
    {
      name: 'list_flow_runs',
      description: '列出 Scenario Flow 的近期执行记录。',
      inputSchema: {
        type: 'object',
        properties: {
          flowId: { type: 'string' },
          limit: { type: 'number', description: '返回条数（1-100，默认 20）' },
          ...crossBotProp,
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: input => run('list_flow_runs', input),
    },
    {
      name: 'draft_flow',
      description: '起草 Scenario Flow 零副作用预览卡（不立即写入）。',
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
          steps: { type: 'array', items: { type: 'object' } },
          approvalPolicy: { type: 'object' },
          attentionGate: { type: 'object' },
          guardrails: { type: 'object' },
          ...crossBotProp,
        },
        additionalProperties: true,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: input => run('draft_flow', input),
    },
    {
      name: 'upsert_flow',
      description: '新增或更新 Scenario Flow（事件轮次禁止直接调用，请改用 draft_flow）。',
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
          steps: { type: 'array', items: { type: 'object' } },
          approvalPolicy: { type: 'object' },
          attentionGate: { type: 'object' },
          guardrails: { type: 'object' },
          ...crossBotProp,
        },
        additionalProperties: true,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: input => run('upsert_flow', input),
    },
    {
      name: 'toggle_flow',
      description: '启用或停用指定 Scenario Flow。',
      inputSchema: {
        type: 'object',
        required: ['flowId', 'enabled'],
        properties: {
          flowId: { type: 'string' },
          enabled: { type: 'boolean' },
          ...crossBotProp,
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: input => run('toggle_flow', input),
    },
    {
      name: 'delete_flow',
      description: '删除指定 Scenario Flow（支持 bot:starhive 跨 Bot 清理遗留 Host Bot 旧 Flow）。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: {
          flowId: { type: 'string' },
          ...crossBotProp,
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: input => run('delete_flow', input),
    },
    {
      name: 'run_flow_now',
      description: '立即手动触发执行指定 Scenario Flow。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: {
          flowId: { type: 'string' },
          ...crossBotProp,
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: input => run('run_flow_now', input),
    },
  ]
}
