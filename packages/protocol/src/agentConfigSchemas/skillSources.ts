import { z } from 'zod'

import {
  nonEmptyStringSchema,
  safeRelativePathSchema,
  sha256HexSchema,
  timestampSchema,
} from '../common.js'
import {
  MAX_AGENT_BLOB_CHUNK_BYTES,
  MAX_BASE64_CHUNK_CHARS,
  MAX_CHAT_TEXT_CHARS,
} from '../constants.js'
import { SYSTEM_SKILLS } from '../systemSkills.js'
import type { EffectiveAgentConfig } from './effective.js'
export { isAllowedSkillRepoUrl } from './skillSourceModel.js'
import {
  agentTextSchema,
  skillFileSchema,
  skillRepoRefSchema,
  skillRepoUrlSchema,
  type AgentConfig,
  type AgentText,
  type EngineUseMap,
  type Skill,
  type SkillFile,
  type SkillRepoSyncResult,
} from './model.js'

/**
 * agentConfig.v5/v6：声明式 Git Skill 仓库源的纯合并逻辑、REST/Mesh DTO 与向后兼容投影。
 */

/** POST /api/agent-config/skill-sources/:id/sync 响应体。 */
export const agentConfigSkillSourceSyncResponseSchema = z
  .object({
    sourceId: nonEmptyStringSchema.max(128),
    ok: z.boolean(),
    rev: z.number().int().nonnegative(),
    updatedAt: timestampSchema,
    changed: z.boolean(),
    commit: nonEmptyStringSchema.max(128).optional(),
    syncedByDeviceId: nonEmptyStringSchema.max(128).optional(),
    added: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    skillIds: z.array(nonEmptyStringSchema.max(128)),
    error: z.string().max(2000).optional(),
  })
  .strict()

export type AgentConfigSkillSourceSyncResponse = z.infer<
  typeof agentConfigSkillSourceSyncResponseSchema
>

/** agentConfig.v6 Mesh RPC：转发到目标 trusted/root 节点执行仓库源同步。 */
export const agentConfigSyncSkillSourceBodySchema = z
  .object({
    sourceId: nonEmptyStringSchema.max(128),
  })
  .strict()

export type AgentConfigSyncSkillSourceBody = z.infer<typeof agentConfigSyncSkillSourceBodySchema>

/** agentConfig.v6 Mesh RPC：扫描出的单条仓库 Skill 元数据。 */
export const scannedRepoSkillSchema = z
  .object({
    relDir: safeRelativePathSchema,
    name: nonEmptyStringSchema.max(128),
    description: z.string().max(2000),
    body: agentTextSchema,
    files: z.array(skillFileSchema),
  })
  .strict()

/** agentConfig.v6 Mesh RPC：两段式代理拉取请求（由 trusted/root 节点委托 untrusted 节点只读拉取）。 */
export const agentConfigFetchSkillSourceBodySchema = z
  .object({
    sourceId: nonEmptyStringSchema.max(128).regex(/^[a-z0-9][a-z0-9_-]*$/i, 'invalid skill source id'),
    url: skillRepoUrlSchema,
    ref: skillRepoRefSchema.optional(),
    subdir: safeRelativePathSchema.optional(),
    authType: z.enum(['ssh', 'token']).optional(),
    /** 仅内存传输并经临时 GIT_ASKPASS 使用，绝不落盘或写日志。 */
    token: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export type AgentConfigFetchSkillSourceBody = z.infer<typeof agentConfigFetchSkillSourceBodySchema>

/** agentConfig.v6 Mesh RPC：两段式代理拉取响应（小体积 blob 内联回传，大体积按 fetchId 分块拉取）。 */
export const agentConfigFetchSkillSourceResponseSchema = z
  .object({
    commit: nonEmptyStringSchema.max(128),
    skills: z.array(scannedRepoSkillSchema).max(512),
    blobs: z.record(sha256HexSchema, z.string().max(MAX_BASE64_CHUNK_CHARS)).optional(),
    fetchId: nonEmptyStringSchema.max(128).optional(),
    missingBlobs: z.array(sha256HexSchema).max(2000).optional(),
  })
  .strict()

export type AgentConfigFetchSkillSourceResponse = z.infer<
  typeof agentConfigFetchSkillSourceResponseSchema
>

/** agentConfig.v6 Mesh RPC：分块拉取代理拉取会话中的大体积 blob。 */
export const agentConfigFetchSkillBlobBodySchema = z
  .object({
    fetchId: nonEmptyStringSchema.max(128),
    sha256: sha256HexSchema,
    offset: z.number().int().nonnegative(),
    length: z.number().int().positive().max(MAX_AGENT_BLOB_CHUNK_BYTES),
  })
  .strict()

export type AgentConfigFetchSkillBlobBody = z.infer<typeof agentConfigFetchSkillBlobBodySchema>

/** 收集全部 Skill 仓库源引用的 secretId（供控制面列出密钥状态）。 */
export function collectSkillSourceSecretRefs(
  config: Pick<AgentConfig, 'skillSources'>,
): string[] {
  const ids = new Set<string>()
  for (const source of config.skillSources ?? []) {
    if (source.auth?.type === 'token') {
      ids.add(source.auth.secret.secretId)
    }
  }
  return [...ids].sort()
}

export interface ScannedRepoSkill {
  /** 相对于仓库扫描根目录的目录路径（例如 `my-skill` 或 `team/my-skill`）。 */
  relDir: string
  name: string
  description: string
  body: AgentText
  files: SkillFile[]
}

export interface MergeSkillRepoSyncOutcome {
  ok: true
  nextConfig: AgentConfig
  changed: boolean
  added: number
  updated: number
  removed: number
  skillIds: string[]
}

export interface MergeSkillRepoSyncConflict {
  ok: false
  error: string
}

export type MergeSkillRepoSyncResult = MergeSkillRepoSyncOutcome | MergeSkillRepoSyncConflict

function safeSlug(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64)
  return normalized.length > 0 ? normalized : 'skill'
}

function normalizeDefaultEngines(engines: EngineUseMap): EngineUseMap {
  return {
    claude: { ...engines.claude },
    codex: { ...engines.codex },
    opencode: { ...engines.opencode },
    agy: engines.agy !== undefined ? { ...engines.agy } : { enabled: true },
  }
}

function makeManagedSkillId(
  sourceId: string,
  relDir: string,
  name: string,
  usedIds: ReadonlySet<string>,
): string {
  const base = `repo-${safeSlug(sourceId)}-${safeSlug(name || relDir)}`.slice(0, 120)
  if (!usedIds.has(base)) return base
  let seq = 2
  while (usedIds.has(`${base}-${seq}`.slice(0, 128))) seq += 1
  return `${base}-${seq}`.slice(0, 128)
}

function equalJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * 将单次 Git Skill 仓库扫描结果合并回 `AgentConfig`（纯函数）：
 * - 同源新增条目使用 `source.defaultEngines`（若未显式写 `agy` 则默认开启）；
 * - 同源既有条目更新 name/description/body/files/source，严格保留用户调整过的 `engines` 与 `onlyDevice`；
 * - 仓库中已删除或重命名的旧同源条目自动清理（同时清理 `deviceOverrides` 中的残留引用）；
 * - 与手工 Skill 或其他仓库源重名时拒绝覆盖并返回清晰错误；
 * - 仅当技能内容/列表、commit 或错误状态发生实质变化时 `changed=true`，避免定时轮询引发空 rev 递增。
 */
export function mergeSkillRepoSyncResult(
  config: AgentConfig,
  sourceId: string,
  scanned: readonly ScannedRepoSkill[],
  meta: { commit: string; syncedAt: string; syncedByDeviceId?: string },
): MergeSkillRepoSyncResult {
  const sources = config.skillSources ?? []
  const source = sources.find(item => item.id === sourceId)
  if (source === undefined) {
    return { ok: false, error: `skill source ${sourceId} not found` }
  }

  // 1. 校验仓库内部自身是否存在重复 Skill 名称或与内置系统 Skill 重名
  const systemSkillNames = new Set<string>()
  for (const sysSkill of SYSTEM_SKILLS) {
    systemSkillNames.add(sysSkill.id.trim().toLowerCase())
    systemSkillNames.add(sysSkill.name.trim().toLowerCase())
  }
  const seenNamesInRepo = new Map<string, string>()
  for (const item of scanned) {
    const key = item.name.trim().toLowerCase()
    if (key.length === 0) {
      return { ok: false, error: `仓库目录 ${item.relDir} 中的 Skill 缺少有效名称` }
    }
    if (systemSkillNames.has(key)) {
      return {
        ok: false,
        error: `Skill「${item.name}」与内置系统 Skill 重名，已取消覆盖`,
      }
    }
    const prevDir = seenNamesInRepo.get(key)
    if (prevDir !== undefined) {
      return {
        ok: false,
        error: `仓库内存在重名 Skill「${item.name}」（目录 ${prevDir} 与 ${item.relDir}）`,
      }
    }
    seenNamesInRepo.set(key, item.relDir)
  }

  // 2. 分离非本源 Skill 与本源既有 Skill，并检查是否与手工/他源 Skill 重名
  const nonOwnedSkills: Skill[] = []
  const ownedByRelDir = new Map<string, Skill>()
  const ownedByName = new Map<string, Skill>()
  const nonOwnedNames = new Map<string, Skill>()
  const usedIds = new Set<string>()

  for (const existing of config.skills) {
    if (existing.source?.sourceId === sourceId) {
      ownedByRelDir.set(existing.source.relDir, existing)
      ownedByName.set(existing.name.trim().toLowerCase(), existing)
    } else {
      nonOwnedSkills.push(existing)
      nonOwnedNames.set(existing.name.trim().toLowerCase(), existing)
      usedIds.add(existing.id)
    }
  }

  for (const item of scanned) {
    const conflict = nonOwnedNames.get(item.name.trim().toLowerCase())
    if (conflict !== undefined) {
      const ownerLabel =
        conflict.source !== undefined
          ? `另一仓库源（${conflict.source.sourceId}）`
          : '手工配置的 Skill'
      return {
        ok: false,
        error: `Skill「${item.name}」与现有${ownerLabel}重名，已取消覆盖`,
      }
    }
  }

  // 3. 构造更新后的本源 Skill 列表
  const defaultEngines = normalizeDefaultEngines(source.defaultEngines)
  const matchedOldIds = new Set<string>()
  const nextOwnedSkills: Skill[] = []
  let added = 0
  let updated = 0

  for (const item of scanned) {
    const prev =
      ownedByRelDir.get(item.relDir) ?? ownedByName.get(item.name.trim().toLowerCase())
    if (prev !== undefined && !matchedOldIds.has(prev.id)) {
      matchedOldIds.add(prev.id)
      usedIds.add(prev.id)
      const nextSkill: Skill = {
        id: prev.id,
        name: item.name,
        description: item.description,
        body: item.body,
        files: item.files,
        engines: prev.engines,
        ...(prev.onlyDevice !== undefined ? { onlyDevice: prev.onlyDevice } : {}),
        ...(prev.onlyDevices !== undefined ? { onlyDevices: prev.onlyDevices } : {}),
        ...(prev.env !== undefined ? { env: prev.env } : {}),
        source: {
          sourceId,
          relDir: item.relDir,
          commit: meta.commit,
        },
      }
      const prevWithoutCommit = {
        ...prev,
        source:
          prev.source !== undefined
            ? { sourceId: prev.source.sourceId, relDir: prev.source.relDir }
            : undefined,
      }
      const nextWithoutCommit = {
        ...nextSkill,
        source: { sourceId, relDir: item.relDir },
      }
      if (!equalJson(prevWithoutCommit, nextWithoutCommit)) {
        updated += 1
      }
      nextOwnedSkills.push(nextSkill)
    } else {
      const id = makeManagedSkillId(sourceId, item.relDir, item.name, usedIds)
      usedIds.add(id)
      added += 1
      nextOwnedSkills.push({
        id,
        name: item.name,
        description: item.description,
        body: item.body,
        files: item.files,
        engines: defaultEngines,
        source: {
          sourceId,
          relDir: item.relDir,
          commit: meta.commit,
        },
      })
    }
  }

  const removedIds = new Set<string>()
  for (const prev of ownedByRelDir.values()) {
    if (!matchedOldIds.has(prev.id)) removedIds.add(prev.id)
  }
  const removed = removedIds.size

  // 清理已删除同源 Skill 在 deviceOverrides 里的残留覆盖
  const nextDeviceOverrides: AgentConfig['deviceOverrides'] = {}
  for (const [deviceId, map] of Object.entries(config.deviceOverrides)) {
    const filteredEntries = Object.entries(map).filter(([key]) => {
      if (!key.startsWith('skill:')) return true
      return !removedIds.has(key.slice('skill:'.length))
    })
    if (filteredEntries.length > 0) {
      nextDeviceOverrides[deviceId] = Object.fromEntries(filteredEntries)
    }
  }

  const nextSkills = [...nonOwnedSkills, ...nextOwnedSkills]
  const skillIds = nextOwnedSkills.map(item => item.id)

  const prevLastSync = source.lastSync
  const nextLastSync: SkillRepoSyncResult = {
    commit: meta.commit,
    syncedAt: meta.syncedAt,
    skillIds,
    ...(meta.syncedByDeviceId !== undefined ? { syncedByDeviceId: meta.syncedByDeviceId } : {}),
  }

  const skillsContentChanged =
    added > 0 || updated > 0 || removed > 0 || !equalJson(config.skills, nextSkills)
  const syncStateChanged =
    prevLastSync === undefined ||
    prevLastSync.commit !== meta.commit ||
    prevLastSync.error !== undefined ||
    !equalJson(prevLastSync.skillIds, skillIds)

  const changed = skillsContentChanged || syncStateChanged

  const nextSources = sources.map(item =>
    item.id === sourceId
      ? {
          ...item,
          ...(changed
            ? { lastSync: nextLastSync }
            : prevLastSync !== undefined
              ? { lastSync: prevLastSync }
              : {}),
        }
      : item,
  )

  return {
    ok: true,
    nextConfig: {
      ...config,
      skills: nextSkills,
      deviceOverrides: nextDeviceOverrides,
      skillSources: nextSources,
    },
    changed,
    added,
    updated,
    removed,
    skillIds,
  }
}

/** 记录某 Skill 仓库源的同步失败状态（仅在错误信息变化时标记 changed=true，避免空转递增 rev）。 */
export function recordSkillRepoSyncError(
  config: AgentConfig,
  sourceId: string,
  errorMessage: string,
  syncedAt: string,
  syncedByDeviceId?: string,
): { nextConfig: AgentConfig; changed: boolean } {
  const sources = config.skillSources ?? []
  const source = sources.find(item => item.id === sourceId)
  if (source === undefined) return { nextConfig: config, changed: false }
  const normalizedError = errorMessage.trim().slice(0, 2000) || '同步失败'
  if (
    source.lastSync?.error === normalizedError &&
    source.lastSync?.syncedByDeviceId === syncedByDeviceId
  ) {
    return { nextConfig: config, changed: false }
  }
  const nextLastSync: SkillRepoSyncResult = {
    ...(source.lastSync?.commit !== undefined ? { commit: source.lastSync.commit } : {}),
    syncedAt,
    skillIds: source.lastSync?.skillIds ?? [],
    error: normalizedError,
    ...(syncedByDeviceId !== undefined ? { syncedByDeviceId } : {}),
  }
  return {
    changed: true,
    nextConfig: {
      ...config,
      skillSources: sources.map(item =>
        item.id === sourceId ? { ...item, lastSync: nextLastSync } : item,
      ),
    },
  }
}

// ---------------------------------------------------------------------------
// agentConfig.v5 向后兼容投影与保留
// ---------------------------------------------------------------------------

/** 未协商 agentConfig.v5 的 Web GET：剥离顶层 skillSources 与 skills[*].source。 */
export function projectAgentConfigWithoutV5(config: AgentConfig): AgentConfig {
  const hasSources = config.skillSources !== undefined
  const hasSkillSource = config.skills.some(skill => skill.source !== undefined)
  if (!hasSources && !hasSkillSource) return config
  const { skillSources: _skillSources, ...rest } = config
  const skills = hasSkillSource
    ? rest.skills.map(skill => {
        if (skill.source === undefined) return skill
        const { source: _source, ...skillRest } = skill
        return skillRest
      })
    : rest.skills
  return { ...rest, skills }
}

/** 未协商 agentConfig.v5 的 broker：剥离 effective.skills[*].source。 */
export function projectEffectiveAgentConfigWithoutV5(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  const hasSkillSource = config.skills.some(skill => skill.source !== undefined)
  if (!hasSkillSource) return config
  return {
    ...config,
    skills: config.skills.map(skill => {
      if (skill.source === undefined) return skill
      const { source: _source, ...skillRest } = skill
      return skillRest
    }),
  }
}

/** 未协商 agentConfig.v5 的 Web PUT：从磁盘保留 skillSources 与已有同 id Skill 的 source 字段。 */
export function preserveAgentConfigV5OnLegacyPut(
  incoming: AgentConfig,
  stored: AgentConfig,
): AgentConfig {
  let next: AgentConfig = { ...incoming }
  if (stored.skillSources !== undefined) {
    next = { ...next, skillSources: stored.skillSources }
  }
  const storedSourceById = new Map<string, Skill['source']>()
  for (const skill of stored.skills) {
    if (skill.source !== undefined) storedSourceById.set(skill.id, skill.source)
  }
  if (storedSourceById.size > 0) {
    next = {
      ...next,
      skills: next.skills.map(skill => {
        if (skill.source !== undefined) return skill
        const preserved = storedSourceById.get(skill.id)
        return preserved !== undefined ? { ...skill, source: preserved } : skill
      }),
    }
  }
  return next
}
