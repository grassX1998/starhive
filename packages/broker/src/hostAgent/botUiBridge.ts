import { existsSync } from 'node:fs'
import { lstat, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'

import {
  BOT_UI_ALLOWED_DATA_EXTENSIONS,
  BOT_UI_MAX_DATA_FILE_BYTES,
  BOT_UI_MAX_PAGES,
  BOT_UI_RESERVED_PAGE_IDS,
  botUiDataKeySchema,
  botUiPageDefinitionSchema,
  botUiPageIdSchema,
  botUiPagesManifestSchema,
  type BotUiDeletePageResponse,
  type BotUiHistoryResponse,
  type BotUiListPagesResponse,
  type BotUiPageDefinition,
  type BotUiPageKind,
  type BotUiPagesManifest,
  type BotUiRollbackPayload,
  type BotUiRollbackResponse,
  type EngineName,
  type HostAgentStreamEvent,
  type SourceTrust,
  type TaskRecyclePolicy,
} from '@starhive/protocol'

import { BotUiWorkspace } from '../bot/uiWorkspace.js'
import {
  assertPathAllowed,
  defaultSensitiveRoots,
  isInsideSensitiveRoot,
  resolveWithNearestExistingRealpath,
} from '../shared/sensitivePaths.js'
import { isBotUiWorkspaceDir } from './storeHelpers.js'
import { mergeTaskSourceTrust } from './taskBridgeHelpers.js'
import type { DelegatedCreatedTask, DelegatedTurnContext } from './types.js'

export { isBotUiWorkspaceDir }

/** `bot_ui_read` 单次读取最大字节数（256 KiB）。 */
export const BOT_UI_TOOL_MAX_READ_BYTES = 256 * 1024
/** `bot_ui_history` 默认与上限条数。 */
export const BOT_UI_TOOL_DEFAULT_HISTORY_LIMIT = 10
export const BOT_UI_TOOL_MAX_HISTORY_LIMIT = 30

const ALLOWED_DATA_EXT_SET = new Set<string>(BOT_UI_ALLOWED_DATA_EXTENSIONS)

export interface BotUiReadFileResult {
  path: string
  content: string
  sizeBytes: number
  updatedAt: string
}

export interface BotUiWritePageInput {
  pageId: string
  files: Record<string, string>
  title?: string
  icon?: string
  kind?: BotUiPageKind
  proxyTargets?: string[]
  entry?: string
  order?: number
  pinned?: boolean
  badgeDataKey?: string
  dataSubscriptions?: string[]
  message?: string
}

export interface BotUiWritePageResult {
  pageId: string
  commit: string
  fileCount: number
  totalBytes: number
  page: BotUiPageDefinition
}

export interface BotUiTabUpdateInput {
  id: string
  title?: string
  icon?: string | null
  kind?: BotUiPageKind | null
  proxyTargets?: string[] | null
  order?: number
  pinned?: boolean
  badgeDataKey?: string | null
  dataSubscriptions?: string[] | null
}

export interface BotUiManageTabsInput {
  pages?: BotUiPageDefinition[]
  updates?: BotUiTabUpdateInput[]
  message?: string
}

export interface BotUiManageTabsResult {
  commit: string
  pages: BotUiPageDefinition[]
}

export interface BotUiWriteDataResult {
  key: string
  commit: string
  sizeBytes: number
}

export interface BotUiCreateTaskInput {
  title: string
  prompt: string
  engine?: EngineName
  model?: string
}

export interface BotUiCreateTaskResult {
  chatId: string
  projectPath: string
  workspaceMode?: string
  branch?: string
}

export interface HostBotUiBridge {
  readonly botId: string
  readonly workspaceDir: string
  listPages(): Promise<BotUiListPagesResponse>
  readFile(relPath: string): Promise<BotUiReadFileResult>
  history(limit?: number): Promise<BotUiHistoryResponse>
  writePage(input: BotUiWritePageInput): Promise<BotUiWritePageResult>
  manageTabs(input: BotUiManageTabsInput): Promise<BotUiManageTabsResult>
  deletePage(pageId: string): Promise<BotUiDeletePageResponse>
  writeData(key: string, content: string, message?: string): Promise<BotUiWriteDataResult>
  rollback(input: BotUiRollbackPayload): Promise<BotUiRollbackResponse>
  createUiTask(input: BotUiCreateTaskInput): Promise<BotUiCreateTaskResult>
}

export interface CreateHostBotUiBridgeDeps {
  brokerRoot: string
  homeDir?: string
  botId: string
  selfDeviceId: string
  taskBridge: {
    createTask(input: {
      projectPath: string
      title: string
      prompt: string
      taskIntent?: 'execute'
      workspaceMode?: 'inplace'
      allowSharedInplace?: boolean
      recyclePolicy?: TaskRecyclePolicy
      engine?: EngineName
      model?: string
      sourceTrust?: SourceTrust
      taintSources?: string[]
      delegation?: DelegatedTurnContext
    }): Promise<BotUiCreateTaskResult>
  }
  publishBotEvent: (event: HostAgentStreamEvent) => void
  delegationContext?: DelegatedTurnContext
  onTaskCreated?: (task: DelegatedCreatedTask) => void
  now?: () => Date
}

function normalizeReadRelPath(rawPath: string): string {
  const cleaned = rawPath.trim().replaceAll('\\', '/').replace(/^\.\//, '')
  if (cleaned.length === 0 || cleaned.includes('\0') || cleaned.startsWith('/')) {
    throw new Error('非法路径：请提供工作区内的相对路径（如 ui/pages.json、ui/<pageId>/index.html 或 data/<file>）')
  }
  const segments = cleaned.split('/')
  if (segments.some(seg => seg.length === 0 || seg === '.' || seg === '..')) {
    throw new Error('非法路径：禁止包含空段、"." 或 ".."')
  }
  if (segments[0] !== 'ui' && segments[0] !== 'data') {
    throw new Error('权限拒绝：仅允许读取工作区内 ui/ 或 data/ 目录下的文件')
  }
  return segments.join('/')
}

function normalizeDataKey(rawKey: string): string {
  const trimmed = rawKey.trim().replaceAll('\\', '/').replace(/^\.\//, '')
  const stripped = trimmed.startsWith('data/') ? trimmed.slice('data/'.length) : trimmed
  const parsed = botUiDataKeySchema.safeParse(stripped)
  if (!parsed.success) {
    throw new Error(`非法数据文件路径 "${rawKey}"：${parsed.error.issues[0]?.message ?? parsed.error.message}`)
  }
  const ext = extname(parsed.data).toLowerCase()
  if (!ALLOWED_DATA_EXT_SET.has(ext)) {
    throw new Error(`不支持的数据文件扩展名 "${ext || '(无)'}"，仅允许 data/*.{json,md,csv,txt}`)
  }
  return parsed.data
}

function assertNotReservedPageId(pageId: string): string {
  const trimmed = pageId.trim()
  if (BOT_UI_RESERVED_PAGE_IDS.has(trimmed)) {
    throw new Error(`禁止操作保留页面 ID "${trimmed}"（系统内置默认状态页不可覆写或删除）`)
  }
  const parsed = botUiPageIdSchema.safeParse(trimmed)
  if (!parsed.success) {
    throw new Error(`非法 pageId "${pageId}"：${parsed.error.issues[0]?.message ?? parsed.error.message}`)
  }
  return parsed.data
}

/**
 * 为 `starhive` / `scenario` / 单机 `host`（`bot:host:<selfDeviceId>`）三类 HostAgentManager
 * 构建统一的受控 Bot UI 自举工作区桥接。
 */
export function createHostBotUiBridge(deps: CreateHostBotUiBridgeDeps): HostBotUiBridge {
  const workspace = new BotUiWorkspace({
    brokerRoot: deps.brokerRoot,
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
  })
  const now = deps.now ?? (() => new Date())
  const deniedRoots = defaultSensitiveRoots(deps.homeDir ?? homedir(), [
    join(deps.brokerRoot, 'state'),
  ])
  const wsDir = workspace.dirFor(deps.botId)

  return {
    botId: deps.botId,
    workspaceDir: wsDir,

    async listPages(): Promise<BotUiListPagesResponse> {
      return workspace.listPages(deps.botId)
    },

    async readFile(rawPath: string): Promise<BotUiReadFileResult> {
      const relPath = normalizeReadRelPath(rawPath)
      const rootLexical = resolve(wsDir)
      const targetLexical = resolve(rootLexical, relPath)
      if (!isInsideSensitiveRoot(rootLexical, targetLexical)) {
        throw new Error('权限拒绝：目标路径超出 Bot UI 工作区范围')
      }
      if (!existsSync(targetLexical)) {
        throw new Error(`未找到文件：${relPath}`)
      }
      const rootCanonical = await resolveWithNearestExistingRealpath(rootLexical)
      const targetCanonical = await resolveWithNearestExistingRealpath(targetLexical)
      if (!isInsideSensitiveRoot(rootCanonical, targetCanonical)) {
        throw new Error('权限拒绝：检测到符号链接逃逸，已阻断读取')
      }
      await assertPathAllowed(targetLexical, deniedRoots, {
        createError: msg => new Error(msg),
      })
      const ls = await lstat(targetLexical)
      const st = ls.isSymbolicLink() ? await stat(targetLexical) : ls
      if (!st.isFile()) {
        throw new Error(`目标 "${relPath}" 不是常规文件`)
      }
      if (st.size > BOT_UI_TOOL_MAX_READ_BYTES) {
        throw new Error(
          `文件 "${relPath}" 大小为 ${st.size} 字节，超过 bot_ui_read 单次 256 KiB（${BOT_UI_TOOL_MAX_READ_BYTES} 字节）读取上限`,
        )
      }
      const content = await readFile(targetLexical, 'utf8')
      return {
        path: relPath,
        content,
        sizeBytes: Buffer.byteLength(content, 'utf8'),
        updatedAt: st.mtime.toISOString(),
      }
    },

    async history(limit?: number): Promise<BotUiHistoryResponse> {
      const effective =
        limit === undefined
          ? BOT_UI_TOOL_DEFAULT_HISTORY_LIMIT
          : Math.min(BOT_UI_TOOL_MAX_HISTORY_LIMIT, Math.max(1, Math.floor(limit)))
      return workspace.history(deps.botId, effective)
    },

    async writePage(input: BotUiWritePageInput): Promise<BotUiWritePageResult> {
      const pageId = assertNotReservedPageId(input.pageId)
      if (Object.keys(input.files).length === 0) {
        throw new Error('files 不能为空，至少需要提供页面入口文件（如 index.html）')
      }
      const current = await workspace.listPages(deps.botId)
      const existing = current.pages.find(p => p.id === pageId)
      const nextOrder =
        input.order ??
        existing?.order ??
        (current.pages.length > 0 ? Math.max(...current.pages.map(p => p.order)) + 1 : 0)
      const candidatePage: BotUiPageDefinition = botUiPageDefinitionSchema.parse({
        id: pageId,
        title: input.title ?? existing?.title ?? pageId,
        entry: input.entry ?? existing?.entry ?? 'index.html',
        order: nextOrder,
        ...(input.icon !== undefined ? { icon: input.icon } : existing?.icon !== undefined ? { icon: existing.icon } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : existing?.kind !== undefined ? { kind: existing.kind } : {}),
        ...(input.proxyTargets !== undefined
          ? { proxyTargets: input.proxyTargets }
          : existing?.proxyTargets !== undefined
            ? { proxyTargets: existing.proxyTargets }
            : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : existing?.pinned !== undefined ? { pinned: existing.pinned } : {}),
        ...(input.badgeDataKey !== undefined
          ? { badgeDataKey: input.badgeDataKey }
          : existing?.badgeDataKey !== undefined
            ? { badgeDataKey: existing.badgeDataKey }
            : {}),
        ...(input.dataSubscriptions !== undefined
          ? { dataSubscriptions: input.dataSubscriptions }
          : existing?.dataSubscriptions !== undefined
            ? { dataSubscriptions: existing.dataSubscriptions }
            : {}),
      })
      const nextPages = existing
        ? current.pages.map(p => (p.id === pageId ? candidatePage : p))
        : [...current.pages, candidatePage]
      if (nextPages.length > BOT_UI_MAX_PAGES) {
        throw new Error(`页面数量超出上限（最多 ${BOT_UI_MAX_PAGES} 页）`)
      }
      const manifest: BotUiPagesManifest = botUiPagesManifestSchema.parse({
        schemaVersion: 1,
        pages: nextPages,
      })

      const writeRes = await workspace.writePageFiles(
        deps.botId,
        pageId,
        input.files,
        input.message ?? `feat(bot-ui): write page ${pageId}`,
      )
      const manifestRes = await workspace.writePagesManifest(
        deps.botId,
        manifest,
        input.message ?? `feat(bot-ui): register page ${pageId}`,
      )
      deps.publishBotEvent({
        type: 'ui_pages_changed',
        rev: manifestRes.commit,
        changedPageIds: [pageId],
      })
      return {
        pageId,
        commit: manifestRes.commit,
        fileCount: writeRes.fileCount,
        totalBytes: writeRes.totalBytes,
        page: candidatePage,
      }
    },

    async manageTabs(input: BotUiManageTabsInput): Promise<BotUiManageTabsResult> {
      const current = await workspace.listPages(deps.botId)
      let nextPages: BotUiPageDefinition[]

      if (input.pages !== undefined) {
        const existingById = new Map<string, BotUiPageDefinition>(current.pages.map(p => [p.id, p]))
        for (const p of input.pages) assertNotReservedPageId(p.id)
        nextPages = input.pages.map((p, idx) => {
          const existing = existingById.get(p.id)
          return botUiPageDefinitionSchema.parse({
            ...(existing?.kind !== undefined && p.kind === undefined ? { kind: existing.kind } : {}),
            ...(existing?.proxyTargets !== undefined && p.proxyTargets === undefined
              ? { proxyTargets: existing.proxyTargets }
              : {}),
            ...p,
            order: p.order ?? idx,
          })
        })
      } else if (input.updates !== undefined && input.updates.length > 0) {
        const byId = new Map<string, BotUiPageDefinition>(current.pages.map(p => [p.id, { ...p }]))
        for (const upd of input.updates) {
          const id = assertNotReservedPageId(upd.id)
          const existing = byId.get(id)
          if (existing === undefined) {
            throw new Error(`未找到页面 "${id}"，无法更新其 Tab 元数据`)
          }
          const merged: Record<string, unknown> = {
            ...existing,
            ...(upd.title !== undefined ? { title: upd.title } : {}),
            ...(upd.order !== undefined ? { order: upd.order } : {}),
            ...(upd.pinned !== undefined ? { pinned: upd.pinned } : {}),
          }
          if (upd.icon === null) delete merged.icon
          else if (upd.icon !== undefined) merged.icon = upd.icon
          if (upd.kind === null) delete merged.kind
          else if (upd.kind !== undefined) merged.kind = upd.kind
          if (upd.proxyTargets === null) delete merged.proxyTargets
          else if (upd.proxyTargets !== undefined) merged.proxyTargets = upd.proxyTargets
          if (upd.badgeDataKey === null) delete merged.badgeDataKey
          else if (upd.badgeDataKey !== undefined) merged.badgeDataKey = upd.badgeDataKey
          if (upd.dataSubscriptions === null) delete merged.dataSubscriptions
          else if (upd.dataSubscriptions !== undefined) merged.dataSubscriptions = upd.dataSubscriptions
          byId.set(id, botUiPageDefinitionSchema.parse(merged))
        }
        nextPages = [...byId.values()].sort((a, b) => a.order - b.order)
      } else {
        throw new Error('请提供 pages（完整页面列表）或 updates（按 pageId 局部更新列表）')
      }

      const manifest = botUiPagesManifestSchema.parse({ schemaVersion: 1, pages: nextPages })
      const res = await workspace.writePagesManifest(
        deps.botId,
        manifest,
        input.message ?? 'chore(bot-ui): manage tabs',
      )
      const changedPageIds = manifest.pages.map(p => p.id)
      deps.publishBotEvent({
        type: 'ui_pages_changed',
        rev: res.commit,
        ...(changedPageIds.length > 0 ? { changedPageIds } : {}),
      })
      return { commit: res.commit, pages: res.manifest.pages }
    },

    async deletePage(rawPageId: string): Promise<BotUiDeletePageResponse> {
      const pageId = assertNotReservedPageId(rawPageId)
      const res = await workspace.deletePage(deps.botId, pageId)
      if (res.deleted) {
        deps.publishBotEvent({
          type: 'ui_pages_changed',
          rev: res.rev,
          changedPageIds: [pageId],
        })
      }
      return res
    },

    async writeData(rawKey: string, content: string, message?: string): Promise<BotUiWriteDataResult> {
      const key = normalizeDataKey(rawKey)
      const sizeBytes = Buffer.byteLength(content, 'utf8')
      if (sizeBytes > BOT_UI_MAX_DATA_FILE_BYTES) {
        throw new Error(
          `数据文件 data/${key} 大小为 ${sizeBytes} 字节，超过 1 MiB（${BOT_UI_MAX_DATA_FILE_BYTES} 字节）上限`,
        )
      }
      if (extname(key).toLowerCase() === '.json') {
        try {
          JSON.parse(content)
        } catch {
          throw new Error(`数据文件 data/${key} 不是合法的 JSON 字符串`)
        }
      }
      const res = await workspace.writeDataFile(deps.botId, key, content, message)
      deps.publishBotEvent({
        type: 'ui_data_changed',
        keys: [key],
        at: now().toISOString(),
      })
      return { key, commit: res.commit, sizeBytes: res.sizeBytes }
    },

    async rollback(input: BotUiRollbackPayload): Promise<BotUiRollbackResponse> {
      const res = await workspace.rollback(deps.botId, input)
      deps.publishBotEvent({
        type: 'ui_pages_changed',
        rev: res.rev,
      })
      return res
    },

    async createUiTask(input: BotUiCreateTaskInput): Promise<BotUiCreateTaskResult> {
      const ensuredDir = await workspace.ensureWorkspace(deps.botId)
      const mergedTrust = mergeTaskSourceTrust({
        ...(deps.delegationContext !== undefined ? { delegation: deps.delegationContext } : {}),
      })
      const created = await deps.taskBridge.createTask({
        projectPath: ensuredDir,
        title: input.title,
        prompt: input.prompt,
        taskIntent: 'execute',
        workspaceMode: 'inplace',
        allowSharedInplace: true,
        recyclePolicy: 'on_idle_grace',
        ...(input.engine !== undefined ? { engine: input.engine } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...mergedTrust,
        ...(deps.delegationContext !== undefined ? { delegation: deps.delegationContext } : {}),
      })
      deps.onTaskCreated?.({
        chatId: created.chatId,
        projectPath: created.projectPath,
        title: input.title,
        ...(input.engine !== undefined ? { engine: input.engine } : {}),
        deviceId: deps.selfDeviceId,
      })
      return created
    },
  }
}
