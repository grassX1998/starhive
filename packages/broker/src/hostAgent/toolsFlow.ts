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
    ? {
        targetBotId: {
          type: 'string',
          description:
            '可选目标 Bot ID（仅 bot:starhive 在 root/trusted 管理节点可用，用于跨 Bot 核查/治理遗留 Host Bot 或 Scenario Bot 的 Flow）',
        },
      }
    : {}
  const crossBotWriteProp = allowCrossBotWrite ? crossBotProp : {}
  const crossBotListProp = allowCrossBot
    ? {
        targetBotId: {
          type: 'string',
          description: '可选目标 Bot ID（省略查自身；"*" 盘点全集群所有 Bot 与内置 Host Bot 的 Flow）',
        },
      }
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
        ? '查看当前 Bot、指定 Bot 或全集群（targetBotId="*"）的全部 Unified Flow 与遗留迁移标记。'
        : '查看当前 Bot 归属的全部 Unified Flow（含定时/事件/指标/Issue 触发）与近期运行统计。',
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
      description: '读取单个 Unified Flow 的完整定义（触发器、预检、步骤链、审批策略与运行统计）。',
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
      description: '查看当前 Bot 或指定 Flow 的最近执行历史记录。',
      inputSchema: {
        type: 'object',
        properties: {
          flowId: { type: 'string', description: '可选：按单个 Flow 过滤' },
          limit: { type: 'number', description: '返回条数上限（1-100，默认 20）' },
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
      description:
        '零副作用起草 Unified Flow 预览卡供用户在对话中一键确认启用（后台事件轮次可用；含 Shell 命令的 Flow 必须经用户确认）。',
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
      description:
        '新增或更新归属当前 Bot 的 Unified Flow（支持 schedule / event / metric_threshold / github_issue 触发；后台事件轮次禁止直接调用）。',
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
      description: '启用或暂停指定 Unified Flow（后台事件轮次禁止调用）。',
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
        ? '删除指定 Unified Flow（支持 bot:starhive 传 targetBotId 跨 Bot 清理遗留 Host Bot 旧 Flow；后台事件轮次禁止调用）。'
        : '删除指定 Unified Flow（后台事件轮次禁止调用）。',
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
      description:
        '异步触发指定 Unified Flow 在后台立即执行并立刻返回 runId；完成后系统会自动唤醒汇报。调用后请立即回复用户并结束本轮，禁止轮询 list_flow_runs（后台事件轮次禁止调用）。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: {
          flowId: { type: 'string', description: '待触发的 Flow ID' },
          wait: {
            type: 'boolean',
            description:
              '默认 false（后台异步启动）。仅纯短耗时检查可设为 true；含 awaitCompletion=true 子任务的 Flow 会强制降级为异步。',
          },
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
