import type { BotKind } from '@starhive/protocol'

import { asString, type HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

export type {
  BotCollaborationListItem,
  BotDelegationInput,
  BotDelegationResult,
  HostBotCollaborationBridge,
} from './toolsShared.js'

const VALID_BOT_KINDS = new Set<string>(['starhive', 'scenario', 'host'])

/**
 * 构建 Host Agent / Scenario Bot 间协作工具集：
 * - `list_bots`：查询集群内可用 Bot 及其职责边界、默认聚焦 Scope 与宿主在线态；
 * - `delegate_to_bot`：将跨领域需求携带上下文直接转发给目标 Bot 会话执行（支持异步转发+回调追踪或同步等待），防自环与递归委托。
 */
export function buildBotCollaborationTools(
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
  const tools: HostToolDefinition[] = []

  if (backend.listBots !== undefined) {
    tools.push({
      name: 'list_bots',
      description:
        '查询集群内可用 Bot（含创世总控 bot:starhive、各 Scenario Bot 与单机 Host Bot）及其职责描述、默认聚焦 Scope、宿主设备与在线状态，用于跨领域需求协作与路由选择。',
      inputSchema: {
        type: 'object',
        properties: {
          includeBuiltinHosts: {
            type: 'boolean',
            description: '是否包含内置单机 Host Bot（bot:host:*），默认 true',
          },
          kind: {
            type: 'string',
            enum: ['starhive', 'scenario', 'host'],
            description: '可选：按 Bot 类型过滤',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const rawKind = asString(input.kind)
        if (rawKind !== undefined && !VALID_BOT_KINDS.has(rawKind)) {
          return { text: '参数无效：kind 仅支持 starhive / scenario / host', isError: true }
        }
        const includeBuiltinHosts = input.includeBuiltinHosts !== false
        const res = await backend.listBots!({
          includeBuiltinHosts,
          ...(rawKind !== undefined ? { kind: rawKind as BotKind } : {}),
        })
        return { text: JSON.stringify(res, null, 2) }
      },
    })
  }

  if (options.isRemoteDelegatedTurn !== true && backend.delegateToBot !== undefined) {
    tools.push({
      name: 'delegate_to_bot',
      description:
        '将需求携带上下文直接转发/委托给集群内指定 Bot 会话执行（无需让用户手动切换会话复制粘贴）。默认 async 模式立即投递并保留可追踪记录与完成回调通知；短平快协作查询可用 mode="sync" 同步等待结果。',
      inputSchema: {
        type: 'object',
        required: ['botId', 'instruction'],
        properties: {
          botId: {
            type: 'string',
            description: '目标 Bot ID（可先通过 list_bots 查询，如 bot:scn_xxx / bot:starhive / bot:host:<deviceId>）',
          },
          instruction: {
            type: 'string',
            description: '自包含的完整需求说明（包含用户目标、已确认约束与期望结果）',
          },
          context: {
            type: 'string',
            description: '可选：补充上下文（相关设备 ID、项目路径、已有结论或任务 chatId）',
          },
          mode: {
            type: 'string',
            enum: ['async', 'sync'],
            description: '执行模式：async（默认，立即投递到目标 Bot 会话异步执行并记录追踪+回调通知）或 sync（阻塞等待本轮回复）',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const targetBotId = asString(input.botId)
        const instruction = asString(input.instruction)
        if (!targetBotId || !instruction) {
          return { text: '缺少必填参数 botId/instruction', isError: true }
        }
        const rawMode = asString(input.mode)
        if (rawMode !== undefined && rawMode !== 'async' && rawMode !== 'sync') {
          return { text: '参数无效：mode 仅支持 async 或 sync', isError: true }
        }
        const context = asString(input.context)
        const res = await backend.delegateToBot!(
          {
            targetBotId,
            instruction,
            ...(context !== undefined ? { context } : {}),
            mode: (rawMode as 'async' | 'sync' | undefined) ?? 'async',
          },
          ctx.signal,
        )
        return {
          text: JSON.stringify(res, null, 2),
          ...(res.ok ? {} : { isError: true }),
        }
      },
    })
  }

  return tools
}
