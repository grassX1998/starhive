import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

import type { BotMemoryBundleV2, BotMemorySnapshot } from '@starhive/protocol'

import { atomicWriteFileSync, atomicWriteJsonSync } from '../shared/atomicFs.js'
import { serializeTopicDocument } from './frontmatter.js'
import { renderScopeIndexMd } from './indexRenderer.js'
import {
  memoryRootDir,
  normalizeMemoryProjectPath,
  projectMemoryHash,
  resolveProjectHashDir,
  safeBotMemoryDirName,
} from './paths.js'
import { HierarchicalMemoryStore } from './store.js'

export interface LegacyMemoryMigrationReport {
  skipped: boolean
  globalMigrated: boolean
  projectsMigrated: number
  botsMigrated: number
  migratedBotIds: string[]
}

const MIGRATION_MARKER_NAME = '.migrated-v2'

function readTrimmedFile(filePath: string): string {
  if (!existsSync(filePath)) return ''
  try {
    return readFileSync(filePath, 'utf8').trim()
  } catch {
    return ''
  }
}

function backupLegacyFile(filePath: string): void {
  if (!existsSync(filePath)) return
  const bakPath = `${filePath}.migrated.bak`
  try {
    renameSync(filePath, bakPath)
  } catch {
    // 备份重命名失败不阻断迁移完成
  }
}

/** 按行去重合并多来源旧 memory.md（保持首次出现顺序，合并连续空行）。 */
export function mergeDeduplicatedLines(sources: readonly string[]): string {
  const seen = new Set<string>()
  const out: string[] = []
  let prevBlank = true

  for (const src of sources) {
    const normalized = src.replace(/\r\n/g, '\n').trim()
    if (normalized.length === 0) continue
    for (const rawLine of normalized.split('\n')) {
      const trimmed = rawLine.trim()
      if (trimmed.length === 0) {
        if (!prevBlank) {
          out.push('')
          prevBlank = true
        }
        continue
      }
      if (seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(rawLine.trimEnd())
      prevBlank = false
    }
    if (!prevBlank) {
      out.push('')
      prevBlank = true
    }
  }
  return out.join('\n').trim()
}

function writeDirectHashProjectLegacyTopic(
  brokerRoot: string,
  hash: string,
  content: string,
  today: string,
): void {
  const dir = resolveProjectHashDir(brokerRoot, hash)
  const topicsDir = join(dir, 'topics')
  mkdirSync(topicsDir, { recursive: true, mode: 0o700 })
  const title = '历史项目记忆'
  const summary = '从旧版项目 memory.md 自动迁移的长期约定与经验'
  const doc = serializeTopicDocument({
    title,
    summary,
    origin: 'explicit',
    confidence: 0.9,
    updatedAt: today,
    ttlDays: null,
    body: content,
  })
  atomicWriteFileSync(join(topicsDir, 'legacy-notes.md'), doc)
  const indexMd = renderScopeIndexMd({
    scopeKind: 'project',
    topics: [
      {
        slug: 'legacy-notes',
        title,
        summary,
        origin: 'explicit',
        confidence: 0.9,
        updatedAt: today,
        ttlDays: null,
        bytes: Buffer.byteLength(doc, 'utf8'),
      },
    ],
  })
  if (indexMd.length > 0) {
    atomicWriteFileSync(join(dir, 'INDEX.md'), `${indexMd}\n`)
  }
}

/**
 * 一次性幂等迁移器：
 * 1. Device 全局 `state/host-agents/device-self/memory.md` → `state/memory/global/topics/legacy-notes.md`
 * 2. 项目记忆 `state/host-agents/device-self/projects/<hash>.memory.md` → `state/memory/projects/<hash>/topics/legacy-notes.md`
 * 3. Bot 双路径去重合并（`state/bots/<dir>/memory.md` + `state/bots/<dir>/agent/device-self/memory.md` + NS2 快照）→ `state/memory/bots/<dir>/topics/legacy-notes.md`
 * 原文件改名 `.migrated.bak`，完成后写入 `state/memory/.migrated-v2` 标记。
 */
export function migrateLegacyMemoryOnce(input: {
  brokerRoot: string
  managedProjects?: readonly string[]
  botIds?: readonly string[]
  readBotNs2Snapshot?: (botId: string) => BotMemorySnapshot | undefined
  onBotMigrated?: (botId: string, bundle: BotMemoryBundleV2) => void
  now?: () => Date
}): LegacyMemoryMigrationReport {
  const root = memoryRootDir(input.brokerRoot)
  const markerPath = join(root, MIGRATION_MARKER_NAME)
  if (existsSync(markerPath)) {
    return {
      skipped: true,
      globalMigrated: false,
      projectsMigrated: 0,
      botsMigrated: 0,
      migratedBotIds: [],
    }
  }

  const now = input.now ?? (() => new Date())
  const today = now().toISOString().slice(0, 10)
  const store = new HierarchicalMemoryStore(input.brokerRoot, { now })

  let globalMigrated = false
  let projectsMigrated = 0
  const migratedBotIds: string[] = []

  // 1. Device 全局记忆
  const legacyDeviceDir = join(input.brokerRoot, 'state', 'host-agents', 'device-self')
  const legacyGlobalFile = join(legacyDeviceDir, 'memory.md')
  const legacyGlobalContent = readTrimmedFile(legacyGlobalFile)
  if (legacyGlobalContent.length > 0) {
    store.upsertTopic(
      { kind: 'global' },
      {
        slug: 'legacy-notes',
        title: '历史全局记忆',
        summary: '从旧版设备全局 memory.md 自动迁移的长期规则与偏好',
        origin: 'explicit',
        confidence: 0.9,
        updatedAt: today,
        body: legacyGlobalContent,
      },
    )
    backupLegacyFile(legacyGlobalFile)
    globalMigrated = true
  } else if (existsSync(legacyGlobalFile)) {
    backupLegacyFile(legacyGlobalFile)
  }

  // 2. 项目记忆
  const hashToProjectPath = new Map<string, string>()
  for (const rawPath of input.managedProjects ?? []) {
    const norm = normalizeMemoryProjectPath(rawPath)
    hashToProjectPath.set(projectMemoryHash(norm), norm)
  }
  const legacyProjectsDir = join(legacyDeviceDir, 'projects')
  if (existsSync(legacyProjectsDir)) {
    let entries: string[] = []
    try {
      entries = readdirSync(legacyProjectsDir)
    } catch {
      entries = []
    }
    for (const fileName of entries) {
      if (!fileName.endsWith('.memory.md')) continue
      const hash = fileName.slice(0, -'.memory.md'.length)
      const filePath = join(legacyProjectsDir, fileName)
      const content = readTrimmedFile(filePath)
      if (content.length > 0) {
        const mappedPath = hashToProjectPath.get(hash)
        if (mappedPath !== undefined) {
          store.upsertTopic(
            { kind: 'project', projectPath: mappedPath },
            {
              slug: 'legacy-notes',
              title: '历史项目记忆',
              summary: '从旧版项目 memory.md 自动迁移的长期约定与经验',
              origin: 'explicit',
              confidence: 0.9,
              updatedAt: today,
              body: content,
            },
          )
          projectsMigrated += 1
        } else if (/^[a-f0-9]{16}$/.test(hash)) {
          writeDirectHashProjectLegacyTopic(input.brokerRoot, hash, content, today)
          projectsMigrated += 1
        }
      }
      backupLegacyFile(filePath)
    }
  }

  // 3. Bot 记忆双路径去重合并
  const botIdByDir = new Map<string, string>()
  for (const botId of input.botIds ?? []) {
    botIdByDir.set(safeBotMemoryDirName(botId), botId)
  }
  const legacyBotsDir = join(input.brokerRoot, 'state', 'bots')
  if (existsSync(legacyBotsDir)) {
    let dirs: string[] = []
    try {
      dirs = readdirSync(legacyBotsDir)
    } catch {
      dirs = []
    }
    for (const dirName of dirs) {
      if (botIdByDir.has(dirName)) continue
      const metaFile = join(legacyBotsDir, dirName, 'meta.json')
      if (existsSync(metaFile)) {
        try {
          const parsed = JSON.parse(readFileSync(metaFile, 'utf8')) as { botId?: unknown }
          if (typeof parsed.botId === 'string' && parsed.botId.length > 0) {
            botIdByDir.set(dirName, parsed.botId)
          }
        } catch {
          // 忽略损坏 meta.json
        }
      }
    }
  }

  for (const [dirName, botId] of botIdByDir.entries()) {
    const botDir = join(legacyBotsDir, dirName)
    const primaryFile = join(botDir, 'memory.md')
    const nestedFile = join(botDir, 'agent', 'device-self', 'memory.md')
    const primaryContent = readTrimmedFile(primaryFile)
    const nestedContent = readTrimmedFile(nestedFile)
    const ns2Snap = input.readBotNs2Snapshot?.(botId)

    if (ns2Snap?.version === 2 && primaryContent.length === 0 && nestedContent.length === 0) {
      if (store.importBotMemorySnapshot(botId, ns2Snap)) {
        migratedBotIds.push(botId)
      }
      continue
    }

    const ns2Text = ns2Snap?.version === 1 ? ns2Snap.memory : ''
    const merged = mergeDeduplicatedLines([primaryContent, nestedContent, ns2Text])
    if (merged.length > 0) {
      store.upsertTopic(
        { kind: 'bot', botId },
        {
          slug: 'legacy-notes',
          title: '历史 Bot 记忆',
          summary: '从旧版 Bot 双路径 memory.md 去重合并迁移的长期偏好',
          origin: 'explicit',
          confidence: 0.9,
          updatedAt: today,
          body: merged,
        },
      )
      migratedBotIds.push(botId)
      const bundle = store.exportBotMemoryBundleV2(botId)
      input.onBotMigrated?.(botId, bundle)
    }
    backupLegacyFile(primaryFile)
    backupLegacyFile(nestedFile)
  }

  mkdirSync(root, { recursive: true, mode: 0o700 })
  atomicWriteJsonSync(markerPath, {
    version: 2,
    migratedAt: now().toISOString(),
    globalMigrated,
    projectsMigrated,
    botsMigrated: migratedBotIds.length,
  })

  return {
    skipped: false,
    globalMigrated,
    projectsMigrated,
    botsMigrated: migratedBotIds.length,
    migratedBotIds,
  }
}
