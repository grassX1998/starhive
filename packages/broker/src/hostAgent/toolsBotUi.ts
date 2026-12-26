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
      description: '列出当前 Bot 展示区全部自定义页面清单（ui/pages.json）、当前 rev 与 lastKnownGoodCommit。',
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
      description: '只读获取当前 Bot UI 工作区内 ui/ 或 data/ 下的单个文件内容（上限 256 KiB）。',
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          path: {
            type: 'string',
            description: '相对路径，例如 ui/pages.json、ui/dashboard/index.html 或 data/metrics.json',
          },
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
      description: '查看当前 Bot UI 工作区的 Git 快照提交历史（默认 10 条，上限 30 条）与 lastKnownGoodCommit。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: `返回条数（默认 ${BOT_UI_TOOL_DEFAULT_HISTORY_LIMIT}，上限 ${BOT_UI_TOOL_MAX_HISTORY_LIMIT}）`,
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
      description:
        '写入或更新单个 Bot 自定义页面（自动更新 ui/pages.json、提交 Git 快照并实时推送 ui_pages_changed；严禁使用保留 ID "overview"）。',
      inputSchema: {
        type: 'object',
        required: ['pageId', 'files'],
        properties: {
          pageId: { type: 'string', description: '页面 ID（匹配 /^[a-z0-9][a-z0-9-]{0,47}$/，禁止 "overview"）' },
          title: { type: 'string', description: 'Tab 显示标题（1-32 字符）' },
          icon: { type: 'string', description: '可选图标（≤8 字符，如 emoji）' },
          entry: { type: 'string', description: '入口文件相对路径（默认 index.html）' },
          order: { type: 'number', description: 'Tab 排序权重（整数）' },
          pinned: { type: 'boolean', description: '是否置顶' },
          badgeDataKey: { type: 'string', description: '可选 Tab 角标绑定的 data/ 文件名' },
          dataSubscriptions: {
            type: 'array',
            items: { type: 'string' },
            description: '可选订阅零重载推送的 data/ 文件名列表（最多 16 项）',
          },
          files: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: '页面文件映射（相对 ui/<pageId>/，如 {"index.html": "...", "app.js": "..."}）',
          },
          message: { type: 'string', description: '可选 Git 快照提交说明' },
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
      description:
        '调整 Bot 自定义页面 Tab 清单（重排、改标题/图标/置顶/badgeDataKey/dataSubscriptions），自动提交 Git 快照并推送 ui_pages_changed。',
      inputSchema: {
        type: 'object',
        properties: {
          pages: { type: 'array', description: '完整页面定义数组（与 updates 二选一）', items: { type: 'object' } },
          updates: {
            type: 'array',
            description: '按 pageId 局部更新数组（与 pages 二选一，传 null 可清除可选字段）',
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
          message: { type: 'string', description: '可选 Git 快照提交说明' },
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
      description: '删除指定 Bot 自定义页面及其目录，自动提交 Git 快照并推送 ui_pages_changed（严禁删除 "overview"）。',
      inputSchema: {
        type: 'object',
        required: ['pageId'],
        properties: { pageId: { type: 'string', description: '待删除的页面 ID（禁止 "overview"）' } },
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
      description:
        '写入 Bot 展示区 L2a 数据文件（仅限 data/*.{json,md,csv,txt} 且 ≤ 1 MiB），自动提交 Git 快照并推送 ui_data_changed 实现零重载刷新。',
      inputSchema: {
        type: 'object',
        required: ['key', 'content'],
        properties: {
          key: { type: 'string', description: '数据文件名（如 metrics.json 或 data/metrics.json，仅限 .json/.md/.csv/.txt）' },
          content: { type: 'string', description: 'UTF-8 文件内容（≤ 1 MiB）' },
          message: { type: 'string', description: '可选 Git 快照提交说明' },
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
      description:
        '将 Bot 展示区工作区审计保留式回滚至指定 Git 提交或 lastKnownGoodCommit，并实时推送 ui_pages_changed 恢复页面。',
      inputSchema: {
        type: 'object',
        properties: {
          commit: { type: 'string', description: '目标 Git commit SHA（7-40 位十六进制）' },
          toLastKnownGood: { type: 'boolean', description: 'true 时回滚到最近健康快照 lastKnownGoodCommit' },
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
      description:
        '将当前 Bot 的受控 UI 工作区（<brokerRoot>/bot-workspaces/<safeBotId>）作为 Git 工作区派发 Coding Agent 开发复杂自定义页面。',
      inputSchema: {
        type: 'object',
        required: ['title', 'prompt'],
        properties: {
          title: { type: 'string', description: '任务标题' },
          prompt: { type: 'string', description: '自包含的页面设计目标、数据契约与验收要求' },
          engine: { type: 'string', enum: [...ENGINE_NAMES], description: engineParamDescription },
          model: { type: 'string', description: '可选模型覆盖' },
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
