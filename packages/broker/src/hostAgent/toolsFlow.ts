import { executeBotFlowTool, type BotFlowToolName } from '../flow/botFlowTools.js'
import type { HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

const OPEN_OBJECT_SCHEMA = { type: 'object', additionalProperties: true } as const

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
  const crossBotProp = allowCrossBot ? { targetBotId: { type: 'string' } } : {}
  const crossBotWriteProp = allowCrossBotWrite ? crossBotProp : {}
  const crossBotListProp = allowCrossBot
    ? { targetBotId: { type: 'string', description: '"*" for all' } }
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
      return { text: JSON.stringify(result), ...(isErr ? { isError: true } : {}) }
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
        ? 'List Flows (targetBotId="*" cluster).'
        : 'List bot Flows.',
      inputSchema: {
        type: 'object',
        properties: { ...crossBotListProp },
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: (input, ctx) => runFlowTool('list_flows', input, ctx.origin === 'event'),
    },
    {
      name: 'get_flow',
      description: 'Get Flow definition & stats.',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: { flowId: { type: 'string' }, ...crossBotProp },
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: (input, ctx) => runFlowTool('get_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'list_flow_runs',
      description: 'List Flow runs (limit 1-100, def 20).',
      inputSchema: {
        type: 'object',
        properties: {
          flowId: { type: 'string' },
          limit: { type: 'number' },
          ...crossBotProp,
        },
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: (input, ctx) => runFlowTool('list_flow_runs', input, ctx.origin === 'event'),
    },
    {
      name: 'draft_flow',
      description: 'Draft Flow card for approval (no side effects).',
      inputSchema: {
        type: 'object',
        required: ['name', 'trigger', 'steps'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          enabled: { type: 'boolean' },
          trigger: OPEN_OBJECT_SCHEMA,
          preflight: OPEN_OBJECT_SCHEMA,
          inputGuard: OPEN_OBJECT_SCHEMA,
          steps: { type: 'array', items: OPEN_OBJECT_SCHEMA },
          approvalPolicy: OPEN_OBJECT_SCHEMA,
          attentionGate: OPEN_OBJECT_SCHEMA,
          guardrails: OPEN_OBJECT_SCHEMA,
          ...crossBotProp,
        },
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: (input, ctx) => runFlowTool('draft_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'upsert_flow',
      description: 'Upsert Unified Flow.',
      inputSchema: {
        type: 'object',
        required: ['name', 'trigger', 'steps'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          enabled: { type: 'boolean' },
          trigger: OPEN_OBJECT_SCHEMA,
          preflight: OPEN_OBJECT_SCHEMA,
          inputGuard: OPEN_OBJECT_SCHEMA,
          steps: { type: 'array', items: OPEN_OBJECT_SCHEMA },
          approvalPolicy: OPEN_OBJECT_SCHEMA,
          attentionGate: OPEN_OBJECT_SCHEMA,
          guardrails: OPEN_OBJECT_SCHEMA,
          ...crossBotWriteProp,
        },
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => runFlowTool('upsert_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'toggle_flow',
      description: 'Enable/pause Flow.',
      inputSchema: {
        type: 'object',
        required: ['flowId', 'enabled'],
        properties: {
          flowId: { type: 'string' },
          enabled: { type: 'boolean' },
          ...crossBotWriteProp,
        },
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => runFlowTool('toggle_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'delete_flow',
      description: 'Delete Flow.',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: { flowId: { type: 'string' }, ...crossBotWriteProp },
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => runFlowTool('delete_flow', input, ctx.origin === 'event'),
    },
    {
      name: 'run_flow_now',
      description: 'Run Flow async (auto-wakes; 禁止轮询; wait=true for quick).',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: {
          flowId: { type: 'string' },
          wait: { type: 'boolean' },
          ...crossBotWriteProp,
        },
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: (input, ctx) => runFlowTool('run_flow_now', input, ctx.origin === 'event'),
    },
  ]
}

export { executeBotFlowTool }
