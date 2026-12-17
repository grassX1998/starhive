import {
  ENGINE_NAMES,
  safeRelativePathSchema,
  skillRepoRefSchema,
  skillRepoSourceSchema,
  skillRepoUrlSchema,
  type AgentConfig,
  type AgentConfigSkillSourceSyncResponse,
  type EngineName,
  type EngineUseMap,
  type SkillRepoSource,
} from '@starhive/protocol'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'

const SKILL_SOURCE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/i
const MAX_CAS_RETRIES = 3

export interface SkillSourcesAdminDeps {
  getWorkspaceAgentConfig?: () => WorkspaceAgentConfigService | null
  onAgentConfigChanged?: (rev: number) => void
}

export interface SkillSourceView {
  id: string
  name: string
  url: string
  ref?: string
  subdir?: string
  authType: 'ssh' | 'token'
  tokenSecretId?: string
  defaultEngines: EngineUseMap
  enabled: boolean
  autoSyncIntervalMin?: number
  pullMode: 'any_trusted_node'
  lastSync?: {
    commit?: string
    syncedAt: string
    skillCount: number
    skillIds: string[]
    error?: string
  }
}

export interface ListSkillSourcesResult {
  rev: number
  updatedAt: string
  canWrite: boolean
  currentDeviceId: string
  pullModeNote: string
  sources: SkillSourceView[]
}

export interface UpsertSkillSourceInput {
  id?: string
  name?: string
  repoUrl?: string
  url?: string
  branch?: string
  ref?: string
  subdir?: string
  authType?: 'ssh' | 'token'
  tokenSecretId?: string
  enabled?: boolean
  defaultEngines?: Partial<Record<EngineName, boolean>>
  autoSyncIntervalMin?: number | null
  pullNode?: string
  syncNow?: boolean
}

export interface UpsertSkillSourceResult {
  ok: true
  created: boolean
  rev: number
  updatedAt: string
  source: SkillSourceView
  sync?: AgentConfigSkillSourceSyncResponse
  warnings?: string[]
}

export interface DeleteSkillSourceResult {
  ok: true
  deletedSourceId: string
  removedSkillsCount: number
  rev: number
  updatedAt: string
}

function requireService(deps: SkillSourcesAdminDeps): WorkspaceAgentConfigService {
  const service = deps.getWorkspaceAgentConfig?.() ?? null
  if (service === null) {
    throw new Error('当前节点未启用 Zero-Hub Workspace 配置同步服务，无法访问 Skills 订阅源')
  }
  return service
}

function makeAllEngines(enabled: boolean): EngineUseMap {
  return {
    claude: { enabled },
    codex: { enabled },
    opencode: { enabled },
    agy: { enabled },
    dsh: { enabled },
  }
}

function mergeDefaultEngines(
  base: EngineUseMap,
  enabledAll?: boolean,
  overrides?: Partial<Record<EngineName, boolean>>,
): EngineUseMap {
  const seed: EngineUseMap =
    enabledAll !== undefined
      ? makeAllEngines(enabledAll)
      : {
          claude: { ...base.claude },
          codex: { ...base.codex },
          opencode: { ...base.opencode },
          agy: base.agy !== undefined ? { ...base.agy } : { enabled: true },
          dsh: base.dsh !== undefined ? { ...base.dsh } : { enabled: true },
        }
  if (overrides === undefined) return seed
  const next: EngineUseMap = {
    claude: { ...seed.claude },
    codex: { ...seed.codex },
    opencode: { ...seed.opencode },
    agy: seed.agy !== undefined ? { ...seed.agy } : { enabled: true },
  }
  for (const engine of ENGINE_NAMES) {
    const val = overrides[engine]
    if (typeof val === 'boolean') {
      next[engine] = { enabled: val }
    }
  }
  return next
}

function toSkillSourceView(source: SkillRepoSource): SkillSourceView {
  const enabled = ENGINE_NAMES.some(engine => source.defaultEngines[engine]?.enabled ?? (engine === 'agy'))
  return {
    id: source.id,
    name: source.name,
    url: source.url,
    ...(source.ref !== undefined ? { ref: source.ref } : {}),
    ...(source.subdir !== undefined ? { subdir: source.subdir } : {}),
    authType: source.auth?.type ?? 'ssh',
    ...(source.auth?.type === 'token' ? { tokenSecretId: source.auth.secret.secretId } : {}),
    defaultEngines: source.defaultEngines,
    enabled,
    ...(source.autoSyncIntervalMin !== undefined
      ? { autoSyncIntervalMin: source.autoSyncIntervalMin }
      : {}),
    pullMode: 'any_trusted_node',
    ...(source.lastSync !== undefined
      ? {
          lastSync: {
            ...(source.lastSync.commit !== undefined ? { commit: source.lastSync.commit } : {}),
            syncedAt: source.lastSync.syncedAt,
            skillCount: source.lastSync.skillIds.length,
            skillIds: source.lastSync.skillIds,
            ...(source.lastSync.error !== undefined ? { error: source.lastSync.error } : {}),
          },
        }
      : {}),
  }
}

function inferRepoNameFromUrl(url: string): string {
  const cleaned = url.trim().replace(/\/+$/, '')
  const tail = cleaned.split(/[/:]/).filter(Boolean).pop() ?? ''
  return tail.replace(/\.git$/i, '').trim()
}

function slugifySourceId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 64)
  return slug.length > 0 ? slug : 'skills-repo'
}

function nextUniqueSourceId(config: AgentConfig, baseRaw: string): string {
  const base = slugifySourceId(baseRaw)
  const existing = new Set((config.skillSources ?? []).map(item => item.id))
  if (!existing.has(base)) return base
  let seq = 2
  while (existing.has(`${base}-${seq}`)) seq += 1
  return `${base}-${seq}`
}

function withoutSkillSourceConfig(
  config: AgentConfig,
  sourceId: string,
): { nextConfig: AgentConfig; removedSkillsCount: number } {
  const remaining = (config.skillSources ?? []).filter(item => item.id !== sourceId)
  const removedSkillIds = new Set(
    config.skills.filter(skill => skill.source?.sourceId === sourceId).map(skill => skill.id),
  )
  const nextSkills =
    removedSkillIds.size > 0
      ? config.skills.filter(skill => !removedSkillIds.has(skill.id))
      : config.skills

  let nextDeviceOverrides = config.deviceOverrides
  if (removedSkillIds.size > 0) {
    const cleaned: AgentConfig['deviceOverrides'] = {}
    for (const [deviceId, overrides] of Object.entries(config.deviceOverrides)) {
      const entries = Object.entries(overrides).filter(([key]) => {
        if (!key.startsWith('skill:')) return true
        return !removedSkillIds.has(key.slice('skill:'.length))
      })
      if (entries.length > 0) {
        cleaned[deviceId] = Object.fromEntries(entries)
      }
    }
    nextDeviceOverrides = cleaned
  }

  if (remaining.length === 0) {
    const { skillSources: _removed, ...rest } = config
    return {
      nextConfig: { ...rest, skills: nextSkills, deviceOverrides: nextDeviceOverrides },
      removedSkillsCount: removedSkillIds.size,
    }
  }
  return {
    nextConfig: {
      ...config,
      skills: nextSkills,
      deviceOverrides: nextDeviceOverrides,
      skillSources: remaining,
    },
    removedSkillsCount: removedSkillIds.size,
  }
}

export function listSkillSourcesAdmin(deps: SkillSourcesAdminDeps): ListSkillSourcesResult {
  const service = requireService(deps)
  const config = service.getConfig()
  return {
    rev: config.rev,
    updatedAt: config.updatedAt,
    canWrite: service.canWrite(),
    currentDeviceId: service.deviceId,
    pullModeNote: 'Zero-Hub 架构下由任意 Root/Trusted 管理节点拉取仓库并经 NS2 CRDT 自动同步至全网设备',
    sources: (config.skillSources ?? []).map(toSkillSourceView),
  }
}

export async function upsertSkillSourceAdmin(
  deps: SkillSourcesAdminDeps,
  input: UpsertSkillSourceInput,
): Promise<UpsertSkillSourceResult> {
  const service = requireService(deps)
  if (!service.canWrite()) {
    throw new Error(
      '当前节点非管理角色（untrusted），无权修改 Skills 订阅源；请在 Root / Trusted 管理节点执行',
    )
  }

  const rawUrl = (input.repoUrl ?? input.url)?.trim()
  if (rawUrl !== undefined && rawUrl.length > 0) {
    const urlCheck = skillRepoUrlSchema.safeParse(rawUrl)
    if (!urlCheck.success) {
      throw new Error(`仓库地址无效：${urlCheck.error.issues[0]?.message ?? rawUrl}`)
    }
  }

  const rawRef = input.branch !== undefined ? input.branch : input.ref
  if (rawRef !== undefined && rawRef.trim().length > 0) {
    const refCheck = skillRepoRefSchema.safeParse(rawRef.trim())
    if (!refCheck.success) {
      throw new Error(`分支/引用名无效：${refCheck.error.issues[0]?.message ?? rawRef}`)
    }
  }

  if (input.subdir !== undefined && input.subdir.trim().length > 0) {
    const subdirCheck = safeRelativePathSchema.safeParse(input.subdir.trim())
    if (!subdirCheck.success) {
      throw new Error(`子目录路径无效：${subdirCheck.error.issues[0]?.message ?? input.subdir}`)
    }
  }

  if (
    input.autoSyncIntervalMin !== undefined &&
    input.autoSyncIntervalMin !== null &&
    input.autoSyncIntervalMin !== 0
  ) {
    if (
      !Number.isInteger(input.autoSyncIntervalMin) ||
      input.autoSyncIntervalMin < 5 ||
      input.autoSyncIntervalMin > 10080
    ) {
      throw new Error('autoSyncIntervalMin 必须为 5..10080 之间的整数（或传 null/0 关闭定时同步）')
    }
  }

  if (input.id !== undefined && !SKILL_SOURCE_ID_RE.test(input.id.trim())) {
    throw new Error(`非法 source id "${input.id}"：仅允许字母、数字、下划线与连字符，且以字母或数字开头`)
  }

  const warnings: string[] = []
  if (input.pullNode !== undefined && input.pullNode.trim().length > 0) {
    warnings.push(
      `当前 Zero-Hub 架构不绑定固定 pullNode（已忽略 "${input.pullNode.trim()}"）；任意 Root/Trusted 管理节点均可拉取并经 NS2 CRDT 同步至全网设备`,
    )
  }

  let savedSource: SkillRepoSource | null = null
  let created = false
  let committedRev = 0
  let committedUpdatedAt = ''

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const current = service.getConfig()
    const list = current.skillSources ?? []
    const requestedId = input.id?.trim()
    const existing =
      requestedId !== undefined && requestedId.length > 0
        ? list.find(item => item.id === requestedId)
        : rawUrl !== undefined && rawUrl.length > 0
          ? list.find(item => item.url.trim() === rawUrl)
          : undefined

    if (existing === undefined) {
      if (rawUrl === undefined || rawUrl.length === 0) {
        throw new Error('新增 Skills 订阅源时必须提供合法的 repoUrl（https://、ssh:// 或 user@host:path）')
      }
      const inferredName = inferRepoNameFromUrl(rawUrl)
      const id =
        requestedId !== undefined && requestedId.length > 0
          ? requestedId
          : nextUniqueSourceId(current, input.name?.trim() || inferredName || 'skills-repo')
      const name = input.name?.trim() || inferredName || id
      const subdir =
        input.subdir === undefined
          ? 'skills'
          : input.subdir.trim().length > 0
            ? input.subdir.trim()
            : undefined
      const auth =
        input.authType === 'token'
          ? {
              type: 'token' as const,
              secret: { secretId: input.tokenSecretId?.trim() || `skill-source.${id}.token` },
            }
          : { type: 'ssh' as const }
      const defaultEngines = mergeDefaultEngines(
        makeAllEngines(input.enabled ?? true),
        input.enabled,
        input.defaultEngines,
      )
      const draft: SkillRepoSource = {
        id,
        name,
        url: rawUrl,
        ...(rawRef !== undefined && rawRef.trim().length > 0 ? { ref: rawRef.trim() } : {}),
        ...(subdir !== undefined ? { subdir } : {}),
        auth,
        defaultEngines,
        ...(typeof input.autoSyncIntervalMin === 'number' && input.autoSyncIntervalMin >= 5
          ? { autoSyncIntervalMin: input.autoSyncIntervalMin }
          : {}),
      }
      const parsed = skillRepoSourceSchema.safeParse(draft)
      if (!parsed.success) {
        throw new Error(`Skills 订阅源配置校验失败：${parsed.error.issues[0]?.message ?? 'invalid source'}`)
      }
      const nextConfig: AgentConfig = {
        ...current,
        skillSources: [...list, parsed.data],
      }
      const res = await service.put({ rev: current.rev, config: nextConfig })
      if (!res.ok) continue
      savedSource = parsed.data
      created = true
      committedRev = res.rev
      committedUpdatedAt = res.updatedAt
      deps.onAgentConfigChanged?.(res.rev)
      break
    }

    // 更新既有源：未传入的字段严格保留原值
    const nextUrl = rawUrl !== undefined && rawUrl.length > 0 ? rawUrl : existing.url
    const nextName = input.name !== undefined && input.name.trim().length > 0 ? input.name.trim() : existing.name
    const nextRef =
      rawRef === undefined ? existing.ref : rawRef.trim().length > 0 ? rawRef.trim() : undefined
    const nextSubdir =
      input.subdir === undefined
        ? existing.subdir
        : input.subdir.trim().length > 0
          ? input.subdir.trim()
          : undefined
    const nextAuth =
      input.authType === undefined
        ? existing.auth
        : input.authType === 'token'
          ? {
              type: 'token' as const,
              secret: {
                secretId:
                  input.tokenSecretId?.trim() ||
                  (existing.auth?.type === 'token'
                    ? existing.auth.secret.secretId
                    : `skill-source.${existing.id}.token`),
              },
            }
          : { type: 'ssh' as const }
    const nextDefaultEngines = mergeDefaultEngines(
      existing.defaultEngines,
      input.enabled,
      input.defaultEngines,
    )
    const nextAutoSync =
      input.autoSyncIntervalMin === undefined
        ? existing.autoSyncIntervalMin
        : input.autoSyncIntervalMin === null || input.autoSyncIntervalMin === 0
          ? undefined
          : input.autoSyncIntervalMin

    const draft: SkillRepoSource = {
      id: existing.id,
      name: nextName,
      url: nextUrl,
      ...(nextRef !== undefined ? { ref: nextRef } : {}),
      ...(nextSubdir !== undefined ? { subdir: nextSubdir } : {}),
      ...(nextAuth !== undefined ? { auth: nextAuth } : {}),
      defaultEngines: nextDefaultEngines,
      ...(nextAutoSync !== undefined ? { autoSyncIntervalMin: nextAutoSync } : {}),
      ...(existing.lastSync !== undefined ? { lastSync: existing.lastSync } : {}),
    }
    const parsed = skillRepoSourceSchema.safeParse(draft)
    if (!parsed.success) {
      throw new Error(`Skills 订阅源配置校验失败：${parsed.error.issues[0]?.message ?? 'invalid source'}`)
    }
    const nextConfig: AgentConfig = {
      ...current,
      skillSources: list.map(item => (item.id === existing.id ? parsed.data : item)),
    }
    const res = await service.put({ rev: current.rev, config: nextConfig })
    if (!res.ok) continue
    savedSource = parsed.data
    created = false
    committedRev = res.rev
    committedUpdatedAt = res.updatedAt
    deps.onAgentConfigChanged?.(res.rev)
    break
  }

  if (savedSource === null) {
    throw new Error('保存 Skills 订阅源时发生并发版本冲突，请重试')
  }

  let sync: AgentConfigSkillSourceSyncResponse | undefined
  if (input.syncNow === true) {
    sync = await service.syncSkillSource(savedSource.id)
    if (sync.changed) {
      committedRev = sync.rev
      committedUpdatedAt = sync.updatedAt
      deps.onAgentConfigChanged?.(sync.rev)
    }
    const refreshed = (service.getConfig().skillSources ?? []).find(item => item.id === savedSource!.id)
    if (refreshed !== undefined) savedSource = refreshed
  }

  return {
    ok: true,
    created,
    rev: committedRev,
    updatedAt: committedUpdatedAt,
    source: toSkillSourceView(savedSource),
    ...(sync !== undefined ? { sync } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export async function syncSkillSourceAdmin(
  deps: SkillSourcesAdminDeps,
  sourceId: string,
): Promise<AgentConfigSkillSourceSyncResponse> {
  const service = requireService(deps)
  const cleanId = sourceId.trim()
  if (cleanId.length === 0) throw new Error('缺少必填参数 sourceId')
  const res = await service.syncSkillSource(cleanId)
  if (res.changed) deps.onAgentConfigChanged?.(res.rev)
  return res
}

export async function deleteSkillSourceAdmin(
  deps: SkillSourcesAdminDeps,
  sourceId: string,
): Promise<DeleteSkillSourceResult> {
  const service = requireService(deps)
  if (!service.canWrite()) {
    throw new Error(
      '当前节点非管理角色（untrusted），无权删除 Skills 订阅源；请在 Root / Trusted 管理节点执行',
    )
  }
  const cleanId = sourceId.trim()
  if (cleanId.length === 0) throw new Error('缺少必填参数 sourceId')

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const current = service.getConfig()
    const exists = (current.skillSources ?? []).some(item => item.id === cleanId)
    if (!exists) {
      throw new Error(`未找到 Skill 仓库源：${cleanId}`)
    }
    const { nextConfig, removedSkillsCount } = withoutSkillSourceConfig(current, cleanId)
    const res = await service.put({ rev: current.rev, config: nextConfig })
    if (!res.ok) continue
    deps.onAgentConfigChanged?.(res.rev)
    return {
      ok: true,
      deletedSourceId: cleanId,
      removedSkillsCount,
      rev: res.rev,
      updatedAt: res.updatedAt,
    }
  }
  throw new Error('删除 Skills 订阅源时发生并发版本冲突，请重试')
}
