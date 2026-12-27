import {
  botUiDeletePagePayloadSchema,
  botUiHistoryPayloadSchema,
  botUiListPagesPayloadSchema,
  botUiListProjectFilesPayloadSchema,
  botUiReadDataPayloadSchema,
  botUiReadPageBundlePayloadSchema,
  botUiReadProjectFilePayloadSchema,
  botUiRollbackPayloadSchema,
  type BotDefinition,
  type BotRpcAction,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import type { BotUiProjectDataService } from './uiProjectData.js'
import type { BotUiWorkspace } from './uiWorkspace.js'

export interface BotUiRpcDeps {
  workspace: BotUiWorkspace
  projectData: BotUiProjectDataService
}

interface SafeParseSchema<T> {
  safeParse(input: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> } }
}

function parsePayload<T>(schema: SafeParseSchema<T>, payload: Record<string, unknown>, action: string): T {
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `${action} 参数校验失败：${parsed.error.issues.map(i => `${i.path.map(String).join('.') || 'payload'}: ${i.message}`).join('; ')}`,
    )
  }
  return parsed.data
}

/**
 * 统一处理 Bot `ui.*` 控制面 RPC（覆盖 `starhive` / `scenario` / `host` 三类托管 Bot）：
 * - 工作区只读与版本治理：`ui.listPages` / `ui.readPageBundle` / `ui.readData` / `ui.history` / `ui.rollback` / `ui.deletePage`
 * - L2b 受控已纳管项目只读：`ui.listProjectFiles` / `ui.readProjectFile`
 */
export class BotUiRpcHandler {
  constructor(private readonly deps: BotUiRpcDeps) {}

  ensureWorkspace(botId: string): Promise<string> {
    return this.deps.workspace.ensureWorkspace(botId)
  }

  async dispatch(
    bot: BotDefinition,
    action: BotRpcAction,
    payload: Record<string, unknown> = {},
  ): Promise<unknown> {
    switch (action) {
      case 'ui.listPages': {
        parsePayload(botUiListPagesPayloadSchema, payload, action)
        return this.deps.workspace.listPages(bot.id)
      }
      case 'ui.readPageBundle': {
        const parsed = parsePayload(botUiReadPageBundlePayloadSchema, payload, action)
        return this.deps.workspace.readPageBundle(bot.id, parsed.pageId)
      }
      case 'ui.readData': {
        const parsed = parsePayload(botUiReadDataPayloadSchema, payload, action)
        return this.deps.workspace.readData(bot.id, parsed.key)
      }
      case 'ui.listProjectFiles': {
        const parsed = parsePayload(botUiListProjectFilesPayloadSchema, payload, action)
        return this.deps.projectData.listProjectFiles(bot, parsed)
      }
      case 'ui.readProjectFile': {
        const parsed = parsePayload(botUiReadProjectFilePayloadSchema, payload, action)
        return this.deps.projectData.readProjectFile(bot, parsed)
      }
      case 'ui.history': {
        const parsed = parsePayload(botUiHistoryPayloadSchema, payload, action)
        return this.deps.workspace.history(bot.id, parsed.limit)
      }
      case 'ui.rollback': {
        const parsed = parsePayload(botUiRollbackPayloadSchema, payload, action)
        return this.deps.workspace.rollback(bot.id, parsed)
      }
      case 'ui.deletePage': {
        const parsed = parsePayload(botUiDeletePagePayloadSchema, payload, action)
        return this.deps.workspace.deletePage(bot.id, parsed.pageId)
      }
      default:
        throw new BrokerRequestError('BAD_REQUEST', `unsupported ui action: ${action}`)
    }
  }
}
