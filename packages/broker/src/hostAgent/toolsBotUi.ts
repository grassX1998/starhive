import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  type BotUiPageDefinition,
  type EngineName,
} from '@starhive/protocol'

import { formatEngineParamDescription } from './engineGuard.js'

import {
  BOT_UI_TOOL_DEFAULT_HISTORY_LIMIT,
  BOT_UI_TOOL_MAX_HISTORY_LIMIT,
  BOT_UI_TOOL_MAX_READ_BYTES,
  createHostBotUiBridge,
  isBotUiWorkspaceDir,
  type BotUiCreateTaskInput,
  type BotUiCreateTaskResult,
  type BotUiManageTabsInput,
  type BotUiManageTabsResult,
  type BotUiReadFileResult,
  type BotUiTabUpdateInput,
  type BotUiWriteDataResult,
  type BotUiWritePageInput,
  type BotUiWritePageResult,
  type CreateHostBotUiBridgeDeps,
  type HostBotUiBridge,
} from './botUiBridge.js'
import type { HostToolDefinition, HostToolExecutionContext } from './types.js'

export {
  BOT_UI_TOOL_DEFAULT_HISTORY_LIMIT,
  BOT_UI_TOOL_MAX_HISTORY_LIMIT,
  BOT_UI_TOOL_MAX_READ_BYTES,
  createHostBotUiBridge,
  isBotUiWorkspaceDir,
  type BotUiCreateTaskInput,
  type BotUiCreateTaskResult,
  type BotUiManageTabsInput,
  type BotUiManageTabsResult,
  type BotUiReadFileResult,
  type BotUiTabUpdateInput,
  type BotUiWriteDataResult,
  type BotUiWritePageInput,
  type BotUiWritePageResult,
  type CreateHostBotUiBridgeDeps,
  type HostBotUiBridge,
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asEngine(value: unknown): EngineName | undefined {
  return typeof value === 'string' && (ENGINE_NAMES as readonly string[]).includes(value)
    ? (value as EngineName)
    : undefined
}

/**
 * 纵深二次安全门禁（配合 loop.ts isToolAllowed 物理拦截）：
 * 所有 6 个 Bot UI 写工具在 execute 入口强制拒绝非用户轮次或携带外部污点的轮次。
 */
function guardBotUiMutation(
  ctx: HostToolExecutionContext,
): { text: string; isError: true } | null {
  if (ctx.origin !== 'user') {
    return {
      text: '权限拒绝：Bot 自定义 UI 写操作仅允许在用户直连对话轮次（origin="user"）执行，后台事件轮次禁止修改页面或数据。',
      isError: true,
    }
  }
  if ((ctx.taintSources?.length ?? 0) > 0) {
    return {
      text: `权限拒绝：当前轮次携带外部不可信污点来源（${ctx.taintSources!.join(', ')}），禁止执行 Bot 自定义 UI 写操作。`,
      isError: true,
    }
  }
  return null
}

function formatError(err: unknown): { text: string; isError: true } {
  return { text: err instanceof Error ? err.message : String(err), isError: true }
}

/**
 * 构建 9 个受控 Bot UI 自举工具：
 * - 3 个只读快照（`resultKind: 'snapshot'`, `allowInEventTurn: true`）；
 * - 6 个写变更工具（`resultKind: 'mutation'`, `allowInEventTurn: false` + execute 入口纵深污点校验）。
 * 工具 Schema 在 user/event 轮次完全一致以保护 Prompt Cache。
 */
export function buildBotUiTools(backend: {
  botUi?: HostBotUiBridge
  getDefaultEngine?: () => EngineName
}): HostToolDefinition[] {
  if (backend.botUi === undefined) return []
  const bridge = backend.botUi
  const engineParamDescription = formatEngineParamDescription(
    backend.getDefaultEngine?.() ?? DEFAULT_ENGINE,
  )

  return [
    {
      name: 'bot_ui_list',
      description: '列出 Bot 自定义页面清单与 rev。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async () => {
        try {
          return { text: JSON.stringify(await bridge.listPages(), null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'bot_ui_read',
      description: '读取 Bot UI 工作区 ui/ 或 data/ 文件（≤256KiB）。',
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: '如 ui/pages.json、data/metrics.json' },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const relPath = asString(input.path)
        if (relPath === undefined) return { text: '缺少必填参数 path', isError: true }
        try {
          return { text: JSON.stringify(await bridge.readFile(relPath), null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'bot_ui_history',
      description: '查看 Bot UI 工作区 Git 快照历史。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: `默认 ${BOT_UI_TOOL_DEFAULT_HISTORY_LIMIT}，上限 ${BOT_UI_TOOL_MAX_HISTORY_LIMIT}`,
          },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        try {
          return { text: JSON.stringify(await bridge.history(asNumber(input.limit)), null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'bot_ui_write_page',
      description: '写入/更新 Bot 自定义页面并提交推送（禁止 pageId="overview"）。',
      inputSchema: {
        type: 'object',
        required: ['pageId', 'files'],
        properties: {
          pageId: { type: 'string', description: '/^[a-z0-9][a-z0-9-]{0,47}$/，禁 overview' },
          title: { type: 'string' },
          icon: { type: 'string' },
          entry: { type: 'string', description: '默认 index.html' },
          order: { type: 'number' },
          pinned: { type: 'boolean' },
          badgeDataKey: { type: 'string' },
          dataSubscriptions: { type: 'array', items: { type: 'string' } },
          files: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: '相对 ui/<pageId>/ 的文件映射',
          },
          message: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const denied = guardBotUiMutation(ctx)
        if (denied !== null) return denied
        const pageId = asString(input.pageId)
        if (pageId === undefined) return { text: '缺少必填参数 pageId', isError: true }
        if (input.files === null || typeof input.files !== 'object' || Array.isArray(input.files)) {
          return { text: '缺少必填参数 files（需为路径到文本内容的对象映射）', isError: true }
        }
        const files: Record<string, string> = {}
        for (const [k, v] of Object.entries(input.files as Record<string, unknown>)) {
          if (typeof v !== 'string') return { text: `files["${k}"] 必须为字符串内容`, isError: true }
          files[k] = v
        }
        const dataSubscriptions = Array.isArray(input.dataSubscriptions)
          ? input.dataSubscriptions.filter((x): x is string => typeof x === 'string')
          : undefined
        try {
          const res = await bridge.writePage({
            pageId,
            files,
            ...(asString(input.title) !== undefined ? { title: asString(input.title)! } : {}),
            ...(asString(input.icon) !== undefined ? { icon: asString(input.icon)! } : {}),
            ...(asString(input.entry) !== undefined ? { entry: asString(input.entry)! } : {}),
            ...(asNumber(input.order) !== undefined ? { order: Math.floor(asNumber(input.order)!) } : {}),
            ...(typeof input.pinned === 'boolean' ? { pinned: input.pinned } : {}),
            ...(asString(input.badgeDataKey) !== undefined ? { badgeDataKey: asString(input.badgeDataKey)! } : {}),
            ...(dataSubscriptions !== undefined ? { dataSubscriptions } : {}),
            ...(asString(input.message) !== undefined ? { message: asString(input.message)! } : {}),
          })
          return { text: JSON.stringify(res, null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'bot_ui_manage_tabs',
      description: '调整 Bot 自定义页面 Tab 清单并推送（pages/updates 二选一）。',
      inputSchema: {
        type: 'object',
        properties: {
          pages: { type: 'array', items: { type: 'object' } },
          updates: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id'],
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                icon: { type: ['string', 'null'] },
                order: { type: 'number' },
                pinned: { type: 'boolean' },
                badgeDataKey: { type: ['string', 'null'] },
                dataSubscriptions: { type: ['array', 'null'], items: { type: 'string' } },
              },
              additionalProperties: false,
            },
          },
          message: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const denied = guardBotUiMutation(ctx)
        if (denied !== null) return denied
        try {
          const res = await bridge.manageTabs({
            ...(Array.isArray(input.pages) ? { pages: input.pages as BotUiPageDefinition[] } : {}),
            ...(Array.isArray(input.updates) ? { updates: input.updates as BotUiTabUpdateInput[] } : {}),
            ...(asString(input.message) !== undefined ? { message: asString(input.message)! } : {}),
          })
          return { text: JSON.stringify(res, null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'bot_ui_delete_page',
      description: '删除 Bot 自定义页面（禁删 "overview"）。',
      inputSchema: {
        type: 'object',
        required: ['pageId'],
        properties: { pageId: { type: 'string' } },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const denied = guardBotUiMutation(ctx)
        if (denied !== null) return denied
        const pageId = asString(input.pageId)
        if (pageId === undefined) return { text: '缺少必填参数 pageId', isError: true }
        try {
          return { text: JSON.stringify(await bridge.deletePage(pageId), null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'bot_ui_write_data',
      description: '写入 data/*.{json,md,csv,txt}（≤1MiB）并推送刷新。',
      inputSchema: {
        type: 'object',
        required: ['key', 'content'],
        properties: {
          key: { type: 'string', description: '如 metrics.json' },
          content: { type: 'string' },
          message: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const denied = guardBotUiMutation(ctx)
        if (denied !== null) return denied
        const key = asString(input.key)
        if (key === undefined) return { text: '缺少必填参数 key', isError: true }
        if (typeof input.content !== 'string') return { text: '缺少必填参数 content（需为字符串）', isError: true }
        try {
          return { text: JSON.stringify(await bridge.writeData(key, input.content, asString(input.message)), null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'bot_ui_rollback',
      description: '将 Bot UI 工作区回滚至指定 commit 或 lastKnownGoodCommit。',
      inputSchema: {
        type: 'object',
        properties: {
          commit: { type: 'string' },
          toLastKnownGood: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const denied = guardBotUiMutation(ctx)
        if (denied !== null) return denied
        const commit = asString(input.commit)
        const toLastKnownGood = input.toLastKnownGood === true
        if (commit === undefined && !toLastKnownGood) {
          return { text: '缺少回滚目标：请指定 commit 或传入 toLastKnownGood=true', isError: true }
        }
        try {
          return {
            text: JSON.stringify(
              await bridge.rollback({
                ...(commit !== undefined ? { commit } : {}),
                ...(toLastKnownGood ? { toLastKnownGood: true } : {}),
              }),
              null,
              2,
            ),
          }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'create_bot_ui_task',
      description: '在 Bot UI 工作区派发 Coding Agent 开发自定义页面。',
      inputSchema: {
        type: 'object',
        required: ['title', 'prompt'],
        properties: {
          title: { type: 'string' },
          prompt: { type: 'string', description: '页面目标、数据契约与验收' },
          engine: { type: 'string', enum: [...ENGINE_NAMES], description: engineParamDescription },
          model: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const denied = guardBotUiMutation(ctx)
        if (denied !== null) return denied
        const title = asString(input.title)
        const prompt = asString(input.prompt)
        if (title === undefined || prompt === undefined) {
          return { text: '缺少必填参数 title/prompt', isError: true }
        }
        try {
          const res = await bridge.createUiTask({
            title,
            prompt,
            ...(asEngine(input.engine) !== undefined ? { engine: asEngine(input.engine)! } : {}),
            ...(asString(input.model) !== undefined ? { model: asString(input.model)! } : {}),
          })
          return { text: JSON.stringify(res, null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
  ]
}
