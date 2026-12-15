import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'

import {
  MEMORY_SCOPE_MAX_BYTES,
  MEMORY_SCOPE_MAX_TOPICS,
  memoryProjectMetaSchema,
  type HostAgentMemoryClearScopeResponse,
  type HostAgentMemoryDeleteTopicResponse,
  type HostAgentMemoryInspectResponse,
  type HostAgentMemoryReadTopicResponse,
  type MemoryInspectScope,
  type MemoryScopeTarget,
} from '@starhive/protocol'

import { readDreamLog, readDreamWatermark } from './dreamState.js'
import {
  memoryRootDir,
  normalizeMemoryProjectPath,
  resolveMemoryScopeDir,
  type MemoryScopeRef,
} from './paths.js'
import type { HierarchicalMemoryStore } from './store.js'

const MAX_RECENT_DREAMS_IN_INSPECT = 5

function toScopeRef(target: MemoryScopeTarget): MemoryScopeRef {
  if (target.kind === 'global') return { kind: 'global' }
  if (target.kind === 'project') {
    return { kind: 'project', projectPath: normalizeMemoryProjectPath(target.projectPath) }
  }
  return { kind: 'bot', botId: target.botId }
}

function labelForScope(target: MemoryScopeTarget, displayName?: string): string {
  if (target.kind === 'global') return '设备全局记忆'
  if (target.kind === 'project') {
    const name = displayName ?? (basename(target.projectPath) || target.projectPath)
    return `项目 · ${name}`
  }
  return `Bot · ${target.botId}`
}

function discoverProjectPaths(brokerRoot: string, managedProjects: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (raw: string): void => {
    const norm = normalizeMemoryProjectPath(raw)
    if (norm.length === 0 || seen.has(norm)) return
    seen.add(norm)
    out.push(norm)
  }
  for (const p of managedProjects) add(p)

  const projectsRoot = join(memoryRootDir(brokerRoot), 'projects')
  if (existsSync(projectsRoot)) {
    try {
      for (const dirName of readdirSync(projectsRoot)) {
        const metaFile = join(projectsRoot, dirName, 'meta.json')
        if (!existsSync(metaFile)) continue
        try {
          const parsed = memoryProjectMetaSchema.safeParse(JSON.parse(readFileSync(metaFile, 'utf8')))
          if (parsed.success) add(parsed.data.projectPath)
        } catch {
          // 忽略损坏的 meta.json
        }
      }
    } catch {
      // 忽略目录读取错误
    }
  }
  return out.sort((a, b) => a.localeCompare(b))
}

function discoverBotIds(brokerRoot: string, activeBotIds: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (id: string): void => {
    const trimmed = id.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  for (const id of activeBotIds) add(id)

  const botsRoot = join(memoryRootDir(brokerRoot), 'bots')
  if (existsSync(botsRoot)) {
    try {
      for (const dirName of readdirSync(botsRoot)) {
        if (dirName.length === 0 || dirName.startsWith('.')) continue
        add(dirName)
      }
    } catch {
      // 忽略目录读取错误
    }
  }
  return out.sort((a, b) => a.localeCompare(b))
}

function inspectSingleScope(
  store: HierarchicalMemoryStore,
  target: MemoryScopeTarget,
): MemoryInspectScope {
  const ref = toScopeRef(target)
  const topics = store.listTopics(ref)
  const coreRules = store.readCoreRules(ref)
  const indexMd = store.readIndex(ref)
  const inboxCount = store.readInboxEntries(ref).length
  const watermark = readDreamWatermark(store.brokerRoot, ref)
  const recentDreams = readDreamLog(store.brokerRoot, ref, MAX_RECENT_DREAMS_IN_INSPECT).reverse()
  const totalBytes = topics.reduce((sum, topic) => sum + topic.bytes, 0)
  const projectMeta = ref.kind === 'project' ? store.readProjectMeta(ref) : null
  const lastDreamAt = watermark.lastDreamAt ?? recentDreams[0]?.at

  return {
    target,
    label: labelForScope(target, projectMeta?.displayName),
    indexMd,
    coreRules,
    topics,
    topicCount: topics.length,
    maxTopics: MEMORY_SCOPE_MAX_TOPICS[ref.kind],
    totalBytes,
    maxBytes: MEMORY_SCOPE_MAX_BYTES[ref.kind],
    inboxCount,
    ...(lastDreamAt !== undefined ? { lastDreamAt } : {}),
    recentDreams,
  }
}

function isScopeNonEmpty(scope: MemoryInspectScope): boolean {
  return (
    scope.topicCount > 0 ||
    scope.coreRules.length > 0 ||
    scope.inboxCount > 0 ||
    scope.recentDreams.length > 0
  )
}

export function inspectMemoryScopes(input: {
  store: HierarchicalMemoryStore
  managedProjects?: readonly string[]
  activeBotIds?: readonly string[]
  scope?: MemoryScopeTarget
}): HostAgentMemoryInspectResponse {
  const scopes: MemoryInspectScope[] = []
  if (input.scope !== undefined) {
    scopes.push(inspectSingleScope(input.store, input.scope))
  } else {
    scopes.push(inspectSingleScope(input.store, { kind: 'global' }))
    const projectPaths = discoverProjectPaths(input.store.brokerRoot, input.managedProjects ?? [])
    for (const projectPath of projectPaths) {
      const inspected = inspectSingleScope(input.store, { kind: 'project', projectPath })
      if (isScopeNonEmpty(inspected)) scopes.push(inspected)
    }
    const botIds = discoverBotIds(input.store.brokerRoot, input.activeBotIds ?? [])
    for (const botId of botIds) {
      const inspected = inspectSingleScope(input.store, { kind: 'bot', botId })
      if (isScopeNonEmpty(inspected)) scopes.push(inspected)
    }
  }

  let totalTopics = 0
  let totalBytes = 0
  let lastDreamAt: string | undefined
  for (const scope of scopes) {
    totalTopics += scope.topicCount
    totalBytes += scope.totalBytes
    if (
      scope.lastDreamAt !== undefined &&
      (lastDreamAt === undefined || scope.lastDreamAt > lastDreamAt)
    ) {
      lastDreamAt = scope.lastDreamAt
    }
  }

  return {
    scopes,
    totalTopics,
    totalBytes,
    ...(lastDreamAt !== undefined ? { lastDreamAt } : {}),
  }
}

export function readMemoryTopicForOps(
  store: HierarchicalMemoryStore,
  target: MemoryScopeTarget,
  slug: string,
): HostAgentMemoryReadTopicResponse {
  const ref = toScopeRef(target)
  const topic = store.readTopic(ref, slug)
  const stats = store.readStats(ref)[slug]
  return {
    topic,
    hits: stats?.hits ?? 0,
    ...(stats?.lastReadAt !== undefined ? { lastReadAt: stats.lastReadAt } : {}),
  }
}

export function deleteMemoryTopicForOps(
  store: HierarchicalMemoryStore,
  target: MemoryScopeTarget,
  slug: string,
): HostAgentMemoryDeleteTopicResponse {
  const ref = toScopeRef(target)
  const deleted = store.deleteTopicToTrash(ref, slug, { rebuildIndex: true })
  return { deleted }
}

export function clearMemoryScopeForOps(
  store: HierarchicalMemoryStore,
  target: MemoryScopeTarget,
): HostAgentMemoryClearScopeResponse {
  const ref = toScopeRef(target)
  const topics = store.listTopics(ref)
  let clearedTopics = 0
  for (const topic of topics) {
    if (store.deleteTopicToTrash(ref, topic.slug, { rebuildIndex: false })) {
      clearedTopics += 1
    }
  }

  let clearedInboxFiles = 0
  const inboxDir = join(resolveMemoryScopeDir(store.brokerRoot, ref), 'inbox')
  if (existsSync(inboxDir)) {
    try {
      for (const fileName of readdirSync(inboxDir)) {
        if (!fileName.endsWith('.jsonl')) continue
        try {
          unlinkSync(join(inboxDir, fileName))
          clearedInboxFiles += 1
        } catch {
          // 忽略并发删除错误
        }
      }
    } catch {
      // 忽略目录读取错误
    }
  }

  store.writeCoreRules(ref, [])
  store.rebuildIndex(ref, [])
  return { clearedTopics, clearedInboxFiles }
}
