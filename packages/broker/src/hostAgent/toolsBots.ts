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
      description: '列出集群可用 Bot、职责、Scope 与在线态。',
      inputSchema: {
        type: 'object',
        properties: {
          includeBuiltinHosts: { type: 'boolean', description: '含内置 Host Bot（默认 true）' },
          kind: { type: 'string', enum: ['starhive', 'scenario', 'host'] },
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
      description: '将需求携上下文转发给指定 Bot 执行（默认 async 异步回调，可选 sync 等待）。',
      inputSchema: {
        type: 'object',
        required: ['botId', 'instruction'],
        properties: {
          botId: { type: 'string', description: '目标 Bot ID（见 list_bots）' },
          instruction: { type: 'string', description: '自包含需求说明' },
          context: { type: 'string', description: '补充上下文' },
          mode: { type: 'string', enum: ['async', 'sync'], description: '默认 async' },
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
