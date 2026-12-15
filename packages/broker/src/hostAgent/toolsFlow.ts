import type { BotFlowToolName } from '../flow/botFlowTools.js'
import type { HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

function wrapFlowToolResult(res: unknown): { text: string; isError?: true } {
  const isErr =
    typeof res === 'object' &&
    res !== null &&
    'ok' in res &&
    (res as { ok?: unknown }).ok === false
  return {
    text: JSON.stringify(res, null, 2),
    ...(isErr ? { isError: true } : {}),
  }
}

/**
 * 构建 Scenario / Unified Flow 控制面工具集：
 * - 只读/起草工具（事件轮次可用）：`list_flows` / `get_flow` / `list_flow_runs` / `draft_flow`；
 * - 写工具（事件轮次硬禁止）：`upsert_flow` / `toggle_flow` / `delete_flow` / `run_flow_now`；
 * - `run_flow_now` 默认后台异步触发立即返回，完成后由事件链路自动唤醒汇报，严禁阻塞会话或轮询。
 */
export function buildFlowControlTools(backend: HostToolsBackend): HostToolDefinition[] {
  if (backend.executeBotFlowTool === undefined) return []
  const runTool = backend.executeBotFlowTool

  const exec =
    (toolName: BotFlowToolName): HostToolDefinition['execute'] =>
    async (input, ctx) => {
      const res = await runTool(toolName, input, ctx.origin === 'event')
      return wrapFlowToolResult(res)
    }

  return [
    {
      name: 'list_flows',
      description: '列出当前 Bot 归属的全部 Flow 定义与最近执行统计。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: exec('list_flows'),
    },
    {
      name: 'get_flow',
      description: '获取指定 Flow 的完整步骤、预检与打扰门禁配置。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: { flowId: { type: 'string' } },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: exec('get_flow'),
    },
    {
      name: 'list_flow_runs',
      description: '查询最近 Flow 执行记录（可按 flowId 过滤）。',
      inputSchema: {
        type: 'object',
        properties: {
          flowId: { type: 'string' },
          limit: { type: 'number', description: '返回条数上限（1~100，默认 20）' },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: exec('list_flow_runs'),
    },
    {
      name: 'draft_flow',
      description: '起草 Flow 预览卡供用户在对话中确认启用（零副作用）。',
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
        },
        additionalProperties: true,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: exec('draft_flow'),
    },
    {
      name: 'upsert_flow',
      description: '新增或更新归属当前 Bot 的 Flow 定义。',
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
        },
        additionalProperties: true,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: exec('upsert_flow'),
    },
    {
      name: 'toggle_flow',
      description: '启用或暂停指定 Flow。',
      inputSchema: {
        type: 'object',
        required: ['flowId', 'enabled'],
        properties: {
          flowId: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: exec('toggle_flow'),
    },
    {
      name: 'delete_flow',
      description: '删除指定 Flow。',
      inputSchema: {
        type: 'object',
        required: ['flowId'],
        properties: { flowId: { type: 'string' } },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: exec('delete_flow'),
    },
    {
      name: 'run_flow_now',
      description:
        '异步触发指定 Flow 在后台立即执行并立刻返回 runId；完成后系统会自动唤醒汇报。调用后请立即回复用户并结束本轮，禁止轮询 list_flow_runs。',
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
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: exec('run_flow_now'),
    },
  ]
}
