import { z } from 'zod'

import { filePathSchema, nonEmptyStringSchema, timestampSchema } from './common.js'

/**
 * Bot 多页自定义 UI 工作区与 L2a/L2b 只读数据 RPC 契约。
 *
 * - Manifest：`ui/pages.json`（`schemaVersion: 1`，最多 12 页，严禁保留页 ID `'overview'`）；
 * - L2a：`data/` 下的受控数据文件（白名单 `.json` / `.md` / `.csv` / `.txt`，单文件 ≤ 1 MiB）；
 * - L2b：宿主已纳管项目的受控只读文件列举与读取（单文件 ≤ 512 KiB，目录 ≤ 200 项，单 Bot 60 req/min）。
 */

export const BOT_UI_MAX_PAGES = 12
export const BOT_UI_MAX_DATA_SUBSCRIPTIONS = 16
export const BOT_UI_MAX_BUNDLE_FILE_BYTES = 2 * 1024 * 1024
export const BOT_UI_MAX_BUNDLE_TOTAL_BYTES = 8 * 1024 * 1024
export const BOT_UI_MAX_BUNDLE_FILES = 32
export const BOT_UI_MAX_DATA_FILE_BYTES = 1 * 1024 * 1024
export const BOT_UI_ALLOWED_DATA_EXTENSIONS = ['.json', '.md', '.csv', '.txt'] as const
export type BotUiAllowedDataExt = (typeof BOT_UI_ALLOWED_DATA_EXTENSIONS)[number]

export const BOT_UI_MAX_PROJECT_FILE_BYTES = 512 * 1024
export const BOT_UI_MAX_PROJECT_DIR_ENTRIES = 200
export const BOT_UI_PROJECT_DATA_RATE_LIMIT_PER_MIN = 60

export const BOT_UI_PAGE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
export const BOT_UI_RESERVED_PAGE_IDS: ReadonlySet<string> = new Set(['overview'])

export function isValidBotUiPageId(value: string): boolean {
  return BOT_UI_PAGE_ID_PATTERN.test(value) && !BOT_UI_RESERVED_PAGE_IDS.has(value)
}

export const botUiPageIdSchema = z
  .string()
  .regex(BOT_UI_PAGE_ID_PATTERN, 'page id must match /^[a-z0-9][a-z0-9-]{0,47}$/')
  .refine(id => !BOT_UI_RESERVED_PAGE_IDS.has(id), 'page id "overview" is reserved')
export type BotUiPageId = z.infer<typeof botUiPageIdSchema>

function isSafeRelativeSubpath(value: string): boolean {
  if (value.length === 0 || value.includes('\0') || value.includes('\\')) return false
  if (value.startsWith('/') || value.endsWith('/')) return false
  const segments = value.split('/')
  return segments.every(seg => seg.length > 0 && seg !== '.' && seg !== '..')
}

export const botUiPageEntrySchema = nonEmptyStringSchema
  .max(256)
  .refine(isSafeRelativeSubpath, 'entry must be a safe relative path without ".." or leading "/"')
export type BotUiPageEntry = z.infer<typeof botUiPageEntrySchema>

export const botUiDataKeySchema = nonEmptyStringSchema
  .max(128)
  .refine(isSafeRelativeSubpath, 'data key must be a safe relative path without ".." or leading "/"')
export type BotUiDataKey = z.infer<typeof botUiDataKeySchema>

export const BOT_UI_MAX_PROXY_TARGETS = 16
export const botUiPageKindSchema = z.enum(['sandbox', 'proxy-embed'])
export type BotUiPageKind = z.infer<typeof botUiPageKindSchema>

export const botUiPageDefinitionSchema = z
  .object({
    id: botUiPageIdSchema,
    title: z.string().trim().min(1).max(32),
    icon: z.string().max(8).optional(),
    kind: botUiPageKindSchema.optional(),
    proxyTargets: z
      .array(
        z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,47}$/, 'proxy target id must match /^[a-z0-9][a-z0-9-]{0,47}$/'),
      )
      .max(BOT_UI_MAX_PROXY_TARGETS)
      .optional(),
    entry: botUiPageEntrySchema.default('index.html'),
    order: z.number().int(),
    pinned: z.boolean().optional(),
    badgeDataKey: botUiDataKeySchema.optional(),
    dataSubscriptions: z.array(botUiDataKeySchema).max(BOT_UI_MAX_DATA_SUBSCRIPTIONS).optional(),
  })
  .strict()
export type BotUiPageDefinition = z.infer<typeof botUiPageDefinitionSchema>

export const botUiPagesManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    pages: z
      .array(botUiPageDefinitionSchema)
      .max(BOT_UI_MAX_PAGES)
      .refine(
        pages => new Set(pages.map(p => p.id)).size === pages.length,
        'duplicate page ids are not allowed in pages manifest',
      ),
  })
  .strict()
export type BotUiPagesManifest = z.infer<typeof botUiPagesManifestSchema>

export const botUiBundleFileSchema = z
  .object({
    path: nonEmptyStringSchema.max(256).refine(isSafeRelativeSubpath, 'bundle file path must be safe relative'),
    mimeType: nonEmptyStringSchema.max(128),
    encoding: z.enum(['utf8', 'base64']),
    content: z.string(),
    sizeBytes: z.number().int().nonnegative().max(BOT_UI_MAX_BUNDLE_FILE_BYTES),
  })
  .strict()
export type BotUiBundleFile = z.infer<typeof botUiBundleFileSchema>

export const botUiPageBundleSchema = z
  .object({
    page: botUiPageDefinitionSchema,
    rev: nonEmptyStringSchema.max(128),
    entry: botUiPageEntrySchema,
    files: z.array(botUiBundleFileSchema).max(BOT_UI_MAX_BUNDLE_FILES),
    totalBytes: z.number().int().nonnegative().max(BOT_UI_MAX_BUNDLE_TOTAL_BYTES),
  })
  .strict()
export type BotUiPageBundle = z.infer<typeof botUiPageBundleSchema>

export const botUiHistoryEntrySchema = z
  .object({
    commit: nonEmptyStringSchema.max(64),
    message: z.string().max(500),
    at: timestampSchema,
    author: z.string().max(128).optional(),
    isLastKnownGood: z.boolean().optional(),
  })
  .strict()
export type BotUiHistoryEntry = z.infer<typeof botUiHistoryEntrySchema>

export const botUiProjectFileEntrySchema = z
  .object({
    name: nonEmptyStringSchema.max(256),
    path: nonEmptyStringSchema.max(512),
    kind: z.enum(['file', 'dir']),
    sizeBytes: z.number().int().nonnegative().optional(),
    updatedAt: timestampSchema.optional(),
  })
  .strict()
export type BotUiProjectFileEntry = z.infer<typeof botUiProjectFileEntrySchema>

/* ── 8 个 ui.* RPC Payload 与 Response Schema ───────────────────────────────── */

export const botUiListPagesPayloadSchema = z.object({}).strict()
export type BotUiListPagesPayload = z.infer<typeof botUiListPagesPayloadSchema>

export const botUiListPagesResponseSchema = z
  .object({
    schemaVersion: z.literal(1),
    rev: z.string().max(128),
    lastKnownGoodCommit: z.string().max(64).nullable().optional(),
    pages: z.array(botUiPageDefinitionSchema).max(BOT_UI_MAX_PAGES),
  })
  .strict()
export type BotUiListPagesResponse = z.infer<typeof botUiListPagesResponseSchema>

export const botUiReadPageBundlePayloadSchema = z
  .object({
    pageId: botUiPageIdSchema,
  })
  .strict()
export type BotUiReadPageBundlePayload = z.infer<typeof botUiReadPageBundlePayloadSchema>

export const botUiReadPageBundleResponseSchema = z
  .object({
    bundle: botUiPageBundleSchema,
  })
  .strict()
export type BotUiReadPageBundleResponse = z.infer<typeof botUiReadPageBundleResponseSchema>

export const botUiReadDataPayloadSchema = z
  .object({
    key: botUiDataKeySchema,
  })
  .strict()
export type BotUiReadDataPayload = z.infer<typeof botUiReadDataPayloadSchema>

export const botUiReadDataResponseSchema = z
  .object({
    key: botUiDataKeySchema,
    ext: z.enum(BOT_UI_ALLOWED_DATA_EXTENSIONS),
    content: z.string(),
    json: z.unknown().optional(),
    sizeBytes: z.number().int().nonnegative().max(BOT_UI_MAX_DATA_FILE_BYTES),
    updatedAt: timestampSchema,
  })
  .strict()
export type BotUiReadDataResponse = z.infer<typeof botUiReadDataResponseSchema>

export const botUiListProjectFilesPayloadSchema = z
  .object({
    projectPath: filePathSchema,
    dir: z.string().max(512).optional(),
  })
  .strict()
export type BotUiListProjectFilesPayload = z.infer<typeof botUiListProjectFilesPayloadSchema>

export const botUiListProjectFilesResponseSchema = z
  .object({
    projectPath: filePathSchema,
    dir: z.string().max(512),
    entries: z.array(botUiProjectFileEntrySchema).max(BOT_UI_MAX_PROJECT_DIR_ENTRIES),
    truncated: z.boolean(),
  })
  .strict()
export type BotUiListProjectFilesResponse = z.infer<typeof botUiListProjectFilesResponseSchema>

export const botUiReadProjectFilePayloadSchema = z
  .object({
    projectPath: filePathSchema,
    filePath: nonEmptyStringSchema.max(512),
  })
  .strict()
export type BotUiReadProjectFilePayload = z.infer<typeof botUiReadProjectFilePayloadSchema>

export const botUiReadProjectFileResponseSchema = z
  .object({
    projectPath: filePathSchema,
    filePath: nonEmptyStringSchema.max(512),
    content: z.string(),
    sizeBytes: z.number().int().nonnegative().max(BOT_UI_MAX_PROJECT_FILE_BYTES),
    updatedAt: timestampSchema,
  })
  .strict()
export type BotUiReadProjectFileResponse = z.infer<typeof botUiReadProjectFileResponseSchema>

export const botUiHistoryPayloadSchema = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict()
export type BotUiHistoryPayload = z.infer<typeof botUiHistoryPayloadSchema>

export const botUiHistoryResponseSchema = z
  .object({
    entries: z.array(botUiHistoryEntrySchema).max(100),
    lastKnownGoodCommit: z.string().max(64).nullable(),
  })
  .strict()
export type BotUiHistoryResponse = z.infer<typeof botUiHistoryResponseSchema>

export const botUiRollbackPayloadSchema = z
  .object({
    commit: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/i, 'commit must be a valid git hex sha')
      .optional(),
    toLastKnownGood: z.boolean().optional(),
  })
  .strict()
  .refine(
    v => v.commit !== undefined || v.toLastKnownGood === true,
    'either commit or toLastKnownGood=true must be provided',
  )
export type BotUiRollbackPayload = z.infer<typeof botUiRollbackPayloadSchema>

export const botUiRollbackResponseSchema = z
  .object({
    commit: nonEmptyStringSchema.max(64),
    targetCommit: nonEmptyStringSchema.max(64),
    rev: nonEmptyStringSchema.max(128),
  })
  .strict()
export type BotUiRollbackResponse = z.infer<typeof botUiRollbackResponseSchema>

export const botUiDeletePagePayloadSchema = z
  .object({
    pageId: botUiPageIdSchema,
  })
  .strict()
export type BotUiDeletePagePayload = z.infer<typeof botUiDeletePagePayloadSchema>

export const botUiDeletePageResponseSchema = z
  .object({
    deleted: z.boolean(),
    pageId: botUiPageIdSchema,
    commit: z.string().max(64).nullable(),
    rev: z.string().max(128),
  })
  .strict()
export type BotUiDeletePageResponse = z.infer<typeof botUiDeletePageResponseSchema>

export const BOT_UI_RPC_ACTIONS = [
  'ui.listPages',
  'ui.readPageBundle',
  'ui.readData',
  'ui.listProjectFiles',
  'ui.readProjectFile',
  'ui.history',
  'ui.rollback',
  'ui.deletePage',
] as const
export type BotUiRpcAction = (typeof BOT_UI_RPC_ACTIONS)[number]
export const botUiRpcActionSchema = z.enum(BOT_UI_RPC_ACTIONS)

export const botUiRpcPayloadSchemas = {
  'ui.listPages': botUiListPagesPayloadSchema,
  'ui.readPageBundle': botUiReadPageBundlePayloadSchema,
  'ui.readData': botUiReadDataPayloadSchema,
  'ui.listProjectFiles': botUiListProjectFilesPayloadSchema,
  'ui.readProjectFile': botUiReadProjectFilePayloadSchema,
  'ui.history': botUiHistoryPayloadSchema,
  'ui.rollback': botUiRollbackPayloadSchema,
  'ui.deletePage': botUiDeletePagePayloadSchema,
} as const

export const botUiRpcResponseSchemas = {
  'ui.listPages': botUiListPagesResponseSchema,
  'ui.readPageBundle': botUiReadPageBundleResponseSchema,
  'ui.readData': botUiReadDataResponseSchema,
  'ui.listProjectFiles': botUiListProjectFilesResponseSchema,
  'ui.readProjectFile': botUiReadProjectFileResponseSchema,
  'ui.history': botUiHistoryResponseSchema,
  'ui.rollback': botUiRollbackResponseSchema,
  'ui.deletePage': botUiDeletePageResponseSchema,
} as const
