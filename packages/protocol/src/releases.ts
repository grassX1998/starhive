import { z } from 'zod'

import { artifactKindSchema } from './artifacts.js'
import { httpUrlSchema, nonEmptyStringSchema, proxyUrlSchema, timestampSchema } from './common.js'

/** GitHub 仓库标识：`owner/repo`。 */
export const githubRepoSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'repo must be in owner/name format')

export const DEFAULT_GITHUB_RELEASE_REPO = 'grassX1998/starhive'
export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com'
export const DEFAULT_RELEASE_POLL_INTERVAL_MS = 15 * 60 * 1000
export const MIN_RELEASE_POLL_INTERVAL_MS = 60 * 1000
export const MAX_RELEASE_POLL_INTERVAL_MS = 24 * 60 * 60 * 1000

/** 对外返回的 GitHub 发布源配置（绝不回显明文 token）。 */
export const releaseSourceConfigSchema = z
  .object({
    enabled: z.boolean(),
    repo: githubRepoSchema,
    apiBaseUrl: httpUrlSchema,
    pollIntervalMs: z
      .number()
      .int()
      .min(MIN_RELEASE_POLL_INTERVAL_MS)
      .max(MAX_RELEASE_POLL_INTERVAL_MS),
    includePrerelease: z.boolean(),
    proxyUrl: proxyUrlSchema.optional(),
    fallbackProxyUrls: z.array(proxyUrlSchema).max(4).optional(),
    hasToken: z.boolean(),
  })
  .strict()

export type ReleaseSourceConfig = z.infer<typeof releaseSourceConfigSchema>

/** PUT /api/releases/source：部分更新发布源配置；token/proxyUrl 传空串表示清除。 */
export const releaseSourceUpdateRequestSchema = z
  .object({
    enabled: z.boolean().optional(),
    repo: githubRepoSchema.optional(),
    apiBaseUrl: httpUrlSchema.optional(),
    pollIntervalMs: z
      .number()
      .int()
      .min(MIN_RELEASE_POLL_INTERVAL_MS)
      .max(MAX_RELEASE_POLL_INTERVAL_MS)
      .optional(),
    includePrerelease: z.boolean().optional(),
    proxyUrl: z.union([z.literal(''), proxyUrlSchema]).optional(),
    fallbackProxyUrls: z.array(proxyUrlSchema).max(4).optional(),
    token: z.string().max(1024).optional(),
  })
  .strict()

export type ReleaseSourceUpdateRequest = z.infer<typeof releaseSourceUpdateRequestSchema>

export const releaseSourceUpdateResponseSchema = z
  .object({
    source: releaseSourceConfigSchema,
  })
  .strict()

export type ReleaseSourceUpdateResponse = z.infer<typeof releaseSourceUpdateResponseSchema>

/** GitHub Release 中可识别的制品三件套摘要。 */
export const githubReleaseAssetSummarySchema = z
  .object({
    kind: artifactKindSchema,
    platform: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    sizeBytes: z.number().int().nonnegative(),
    downloaded: z.boolean(),
  })
  .strict()

export type GitHubReleaseAssetSummary = z.infer<typeof githubReleaseAssetSummarySchema>

/** 单条 GitHub Release（含 Changelog Markdown 正文与三件套状态）。 */
export const githubReleaseItemSchema = z
  .object({
    tagName: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    name: nonEmptyStringSchema,
    body: z.string(),
    htmlUrl: httpUrlSchema,
    publishedAt: timestampSchema,
    prerelease: z.boolean(),
    assets: z.array(githubReleaseAssetSummarySchema),
  })
  .strict()

export type GitHubReleaseItem = z.infer<typeof githubReleaseItemSchema>

/** Hub 与各设备的自动更新开关状态（默认均为 false）。 */
export const autoUpdatePolicyStateSchema = z
  .object({
    gateway: z.boolean(),
    devices: z.record(nonEmptyStringSchema, z.boolean()),
  })
  .strict()

export type AutoUpdatePolicyState = z.infer<typeof autoUpdatePolicyStateSchema>

/** GET /api/releases/github 响应：发布源 + 同步状态 + Release/Changelog 列表 + 自动更新开关。 */
export const githubReleasesResponseSchema = z
  .object({
    source: releaseSourceConfigSchema,
    syncing: z.boolean(),
    lastSyncedAt: timestampSchema.optional(),
    lastError: z.string().optional(),
    releases: z.array(githubReleaseItemSchema),
    autoUpdate: autoUpdatePolicyStateSchema,
  })
  .strict()

export type GitHubReleasesResponse = z.infer<typeof githubReleasesResponseSchema>

/** POST /api/releases/sync 请求体（均可选）。 */
export const githubSyncRequestSchema = z
  .object({
    force: z.boolean().optional(),
    version: nonEmptyStringSchema.optional(),
  })
  .strict()

export type GitHubSyncRequest = z.infer<typeof githubSyncRequestSchema>

/** POST /api/releases/sync 响应：同步后的完整快照 + 本次新入库制品数。 */
export const githubSyncResponseSchema = z
  .object({
    importedCount: z.number().int().nonnegative(),
    notModified: z.boolean(),
    state: githubReleasesResponseSchema,
  })
  .strict()

export type GitHubSyncResponse = z.infer<typeof githubSyncResponseSchema>

/** PUT /api/releases/auto-update：设置 gateway 或指定设备的自动更新开关。 */
export const autoUpdateSetRequestSchema = z
  .object({
    target: nonEmptyStringSchema,
    enabled: z.boolean(),
  })
  .strict()

export type AutoUpdateSetRequest = z.infer<typeof autoUpdateSetRequestSchema>

export const autoUpdateSetResponseSchema = z
  .object({
    autoUpdate: autoUpdatePolicyStateSchema,
  })
  .strict()

export type AutoUpdateSetResponse = z.infer<typeof autoUpdateSetResponseSchema>
