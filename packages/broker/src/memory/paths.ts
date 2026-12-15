import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

import {
  MEMORY_SLUG_PATTERN,
  isTargetAllowedForBot,
  type BotKind,
  type BotScope,
  type BotTagsRecord,
  type MemoryScopeKind,
} from '@starhive/protocol'

export type MemoryScopeRef =
  | { kind: 'global' }
  | { kind: 'project'; projectPath: string }
  | { kind: 'bot'; botId: string }

export interface MemoryActor {
  kind: 'device_host' | BotKind
  botId?: string
  hostDeviceId?: string
  botScope?: BotScope
  getBotTags?: () => BotTagsRecord
  listManagedProjects: () => readonly string[]
}

export function normalizeMemoryProjectPath(projectPath: string): string {
  const resolved = resolve(projectPath)
  if (resolved === '/' || /^[a-zA-Z]:[\\/]?$/.test(resolved)) {
    return resolved
  }
  return resolved.replace(/[\\/]+$/, '')
}

export function projectMemoryHash(projectPath: string): string {
  const normalized = normalizeMemoryProjectPath(projectPath)
  const hashInput = process.platform === 'win32' ? normalized.toLowerCase() : normalized
  return createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 16)
}

/** 与 BotInstanceStore.dirFor 保持一致的跨平台安全目录名。 */
export function safeBotMemoryDirName(botId: string): string {
  const cleaned = botId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const hash = createHash('sha256').update(botId).digest('hex').slice(0, 8)
  return `${cleaned.slice(0, 48)}-${hash}`
}

export function isValidMemorySlug(slug: string): boolean {
  return MEMORY_SLUG_PATTERN.test(slug)
}

export function sanitizeMemorySlug(raw: string, fallback = 'notes'): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (isValidMemorySlug(cleaned)) return cleaned
  return fallback
}

export function memoryRootDir(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'memory')
}

export function resolveMemoryScopeDir(brokerRoot: string, scope: MemoryScopeRef): string {
  const root = memoryRootDir(brokerRoot)
  if (scope.kind === 'global') return join(root, 'global')
  if (scope.kind === 'project') {
    return join(root, 'projects', projectMemoryHash(scope.projectPath))
  }
  return join(root, 'bots', safeBotMemoryDirName(scope.botId))
}

export function resolveProjectHashDir(brokerRoot: string, hash: string): string {
  if (!/^[a-f0-9]{16}$/.test(hash)) {
    throw new Error(`非法的项目记忆目录哈希: "${hash}"`)
  }
  return join(memoryRootDir(brokerRoot), 'projects', hash)
}

export function formatMemoryUri(scope: MemoryScopeRef, slug: string): string {
  if (!isValidMemorySlug(slug)) {
    throw new Error(`非法的记忆 slug "${slug}"：须匹配 ^[a-z0-9][a-z0-9-]{1,47}$`)
  }
  if (scope.kind === 'global') return `global/${slug}`
  if (scope.kind === 'bot') return `bot/${slug}`
  return `project:${normalizeMemoryProjectPath(scope.projectPath)}/${slug}`
}

export interface ParsedMemoryUri {
  scope: MemoryScopeRef
  slug: string
}

/**
 * 解析记忆 URI：
 * - `global/<slug>`
 * - `bot/<slug>`（需提供 callerBotId）
 * - `project:<projectPath>/<slug>`
 */
export function parseMemoryUri(uri: string, callerBotId?: string): ParsedMemoryUri {
  const trimmed = uri.trim()
  if (trimmed.startsWith('global/')) {
    const slug = trimmed.slice('global/'.length)
    if (!isValidMemorySlug(slug)) {
      throw new Error(`非法的记忆 URI "${uri}"：slug 不合法`)
    }
    return { scope: { kind: 'global' }, slug }
  }
  if (trimmed.startsWith('bot/')) {
    if (callerBotId === undefined || callerBotId.trim().length === 0) {
      throw new Error('当前主体并非 Bot，无法访问 bot/* 记忆作用域')
    }
    const slug = trimmed.slice('bot/'.length)
    if (!isValidMemorySlug(slug)) {
      throw new Error(`非法的记忆 URI "${uri}"：slug 不合法`)
    }
    return { scope: { kind: 'bot', botId: callerBotId }, slug }
  }
  if (trimmed.startsWith('project:')) {
    const rest = trimmed.slice('project:'.length)
    const lastSlash = rest.lastIndexOf('/')
    if (lastSlash <= 0) {
      throw new Error(`非法的项目记忆 URI "${uri}"：格式应为 project:<projectPath>/<slug>`)
    }
    const rawProjectPath = rest.slice(0, lastSlash)
    const slug = rest.slice(lastSlash + 1)
    if (!isValidMemorySlug(slug)) {
      throw new Error(`非法的记忆 URI "${uri}"：slug 不合法`)
    }
    return {
      scope: { kind: 'project', projectPath: normalizeMemoryProjectPath(rawProjectPath) },
      slug,
    }
  }
  throw new Error(`不支持的记忆 URI "${uri}"：应以 global/、bot/ 或 project: 开头`)
}

export function resolveScopeRefForActor(
  actor: MemoryActor,
  scopeKind: MemoryScopeKind,
  projectPath?: string,
): MemoryScopeRef {
  if (scopeKind === 'global') return { kind: 'global' }
  if (scopeKind === 'bot') {
    if (actor.kind === 'device_host' || actor.botId === undefined) {
      throw new Error('设备级 HostAgent 没有独立的 bot 作用域，请使用 global 或 project')
    }
    return { kind: 'bot', botId: actor.botId }
  }
  if (projectPath === undefined || projectPath.trim().length === 0) {
    throw new Error('scope="project" 时必须提供 projectPath')
  }
  return { kind: 'project', projectPath: normalizeMemoryProjectPath(projectPath) }
}

function isManagedProjectForActor(actor: MemoryActor, projectPath: string): boolean {
  const target = normalizeMemoryProjectPath(projectPath)
  return actor.listManagedProjects().some(p => normalizeMemoryProjectPath(p) === target)
}

/**
 * 跨作用域读写权限矩阵校验：
 * - Device HostAgent：global 读写、本机托管 project 读写、禁止 bot；
 * - Meta-Bot (`starhive`) / Host-Bot (`host`)：global 读写、本机托管 project 读写、自身 bot 读写；
 * - Scenario-Bot (`scenario`)：global **仅只读**、project 依 `enforceScope` 校验（且须为本机托管）、自身 bot 读写。
 */
export function assertMemoryAccess(
  actor: MemoryActor,
  scope: MemoryScopeRef,
  mode: 'read' | 'write',
): void {
  if (scope.kind === 'global') {
    if (mode === 'write' && actor.kind === 'scenario') {
      throw new Error('Scenario Bot 对全局记忆仅拥有只读权限，禁止写入 global 作用域')
    }
    return
  }

  if (scope.kind === 'bot') {
    if (actor.kind === 'device_host' || actor.botId === undefined) {
      throw new Error('设备级 HostAgent 禁止访问 Bot 专属记忆作用域')
    }
    if (scope.botId !== actor.botId) {
      throw new Error(`禁止跨 Bot 访问记忆：当前主体为 "${actor.botId}"，目标为 "${scope.botId}"`)
    }
    return
  }

  // project scope
  const norm = normalizeMemoryProjectPath(scope.projectPath)
  if (!isManagedProjectForActor(actor, norm)) {
    throw new Error(`项目路径 "${scope.projectPath}" 不在当前设备已托管项目白名单中`)
  }
  if (actor.kind === 'scenario' && actor.botScope !== undefined) {
    const allowed = isTargetAllowedForBot(
      { hostDeviceId: actor.hostDeviceId ?? 'local', scope: actor.botScope },
      { deviceId: actor.hostDeviceId ?? 'local', projectPath: norm },
      actor.getBotTags?.(),
    )
    if (!allowed) {
      throw new Error(`项目 "${norm}" 超出当前 Scenario Bot 的领地范围（enforceScope=true）`)
    }
  }
}

export function listAccessibleManagedProjects(actor: MemoryActor): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of actor.listManagedProjects()) {
    const norm = normalizeMemoryProjectPath(raw)
    if (seen.has(norm)) continue
    seen.add(norm)
    if (actor.kind === 'scenario' && actor.botScope !== undefined) {
      const allowed = isTargetAllowedForBot(
        { hostDeviceId: actor.hostDeviceId ?? 'local', scope: actor.botScope },
        { deviceId: actor.hostDeviceId ?? 'local', projectPath: norm },
        actor.getBotTags?.(),
      )
      if (!allowed) continue
    }
    out.push(norm)
  }
  return out.sort((a, b) => a.localeCompare(b))
}
