import { executeBotFlowTool, type BotFlowToolName } from '../flow/botFlowTools.js'
import type { HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

/**
 * 构建统一的 Unified Flow 控制面 LLM 工具集（替代旧版 5 个 `*_cron` 工具）：
 * - 只读 / 零副作用工具（事件轮次可用）：`list_flows`、`get_flow`、`list_flow_runs`、`draft_flow`；
 * - 写工具（受 Origin Gate 硬拦截，事件轮次禁止执行）：`upsert_flow`、`toggle_flow`、`delete_flow`、`run_flow_now`。
 */
export function buildFlowControlTools(
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
  const allowCrossBot = backend.canManageCrossBotFlows?.() === true
  const allowCrossBotWrite = allowCrossBot && options.isRemoteDelegatedTurn !== true
  const crossBotProp = allowCrossBot
    ? { targetBotId: { type: 'string', description: '可选目标 Bot ID（跨 Bot 治理）' } }
    : {}
  const crossBotWriteProp = allowCrossBotWrite ? crossBotProp : {}
  const crossBotListProp = allowCrossBot
    ? { targetBotId: { type: 'string', description: '目标 Bot ID（"*" 全集群）' } }
    : {}

  const runFlowTool = async (
    toolName: BotFlowToolName,
    input: Record<string, unknown>,
    isEventTurn: boolean,
  ): Promise<{ text: string; isError?: boolean }> => {
    if (backend.executeFlowTool === undefined) {
      return { text: 'Unified Flow 引擎尚未就绪', isError: true }
    }
    try {
      const result = await backend.executeFlowTool(toolName, input, {
        isEventTurn,
        ...(options.isRemoteDelegatedTurn === true ? { isRemoteDelegatedTurn: true } : {}),
      })
      const isErr =
        result !== null &&
        typeof result === 'object' &&
        (result as { ok?: unknown }).ok === false
      return { text: JSON.stringify(result, null, 2), ...(isErr ? { isError: true } : {}) }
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
      description: allowCrossBot
        ? '查看本 Bot、指定 Bot 或全集群（targetBotId="*"）的 Unified Flow。'
        : '查看本 Bot 的 Unified Flow 与运行统计。',
      inputSchema: {
        type: 'object',
        properties: { ...crossBotListProp },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: (input, ctx) => runFlowTool('list_flows', input, ctx.origin === 'event'),
    },
    {
      name: 'get_flow',
      description: '读取单个 Unified Flow 完整定义与统计。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: { flowId: { type: 'string' }, ...crossBotProp },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: (input, ctx) => runFlowTool('get_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'list_flow_runs',
      description: '查看本 Bot 或指定 Flow 的最近运行记录。',
      inputSchema: {
        type: 'object',
        properties: {
          flowId: { type: 'string' },
          limit: { type: 'number', description: '1-100，默认 20' },
          ...crossBotProp,
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: (input, ctx) => runFlowTool('list_flow_runs', input, ctx.origin === 'event'),
    },
    {
      name: 'draft_flow',
      description: '起草 Flow 预览卡供用户一键确认启用（零副作用；含 Shell 须经确认）。',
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
          ...crossBotProp,
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: (input, ctx) => runFlowTool('draft_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'upsert_flow',
      description: '新增或更新 Unified Flow（schedule/event/metric_threshold/github_issue）。',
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
          ...crossBotWriteProp,
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => runFlowTool('upsert_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'toggle_flow',
      description: '启用或暂停指定 Unified Flow。',
      inputSchema: {
        type: 'object',
        required: ['flowId', 'enabled'],
        properties: {
          flowId: { type: 'string' },
          enabled: { type: 'boolean' },
          ...crossBotWriteProp,
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => runFlowTool('toggle_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'delete_flow',
      description: allowCrossBotWrite
        ? '删除指定 Unified Flow（支持 targetBotId 跨 Bot 清理）。'
        : '删除指定 Unified Flow。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: { flowId: { type: 'string' }, ...crossBotWriteProp },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => runFlowTool('delete_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'run_flow_now',
      description: '异步触发指定 Flow 并返回 runId（完成后自动唤醒，禁止轮询 list_flow_runs）。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: {
          flowId: { type: 'string' },
          wait: { type: 'boolean', description: '默认 false（异步）；仅短检查可 true' },
          ...crossBotWriteProp,
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => runFlowTool('run_flow_now', input, ctx.origin === 'event'),
    },
  ]
}

export { executeBotFlowTool }
