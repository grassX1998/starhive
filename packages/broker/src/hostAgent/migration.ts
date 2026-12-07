import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { hostProposalSchema, type HostProposal } from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import type { DismissedFingerprintRecord, ProposalStore } from './proposalStore.js'
import type { HostAgentStore } from './store.js'
import {
  DEVICE_HOST_ID,
  hostIdForScope,
  normalizeProjectPath,
  parseArchiveDigestRecord,
  parseHostAgentMetaRecord,
  type ArchiveDigestRecord,
} from './storeHelpers.js'

export interface SingleHostMigrationReport {
  alreadyMigrated: boolean
  migratedAt: string
  migratedProjectMemories: number
  migratedProposals: number
  migratedDismissed: number
  migratedArchiveDigests: number
}

const MARKER_FILENAME = '.single-host-migrated.json'

function readJsonArray(file: string): unknown[] {
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * 存量 Project Host Agent → 单机单 Host Agent 幂等非破坏性迁移：
 * - 合并旧 state/proposals/project-<hash> 下的提案与永久忽略指纹至统一提案池；
 * - 复制旧 state/host-agents/project-<hash>/memory.md 到分层项目记忆目录；
 * - 按时间归并旧项目 archive-digest.jsonl（附 [projectName] 前缀）；
 * - 绝不拼接或删除旧 project-<hash> 目录，保留只读归档供 search_history 检索。
 */
export function runSingleHostMigrationIfNeeded(input: {
  store: HostAgentStore
  proposals: ProposalStore
  nowIso: string
}): SingleHostMigrationReport {
  const { store, proposals, nowIso } = input
  const markerPath = join(store.baseDir, MARKER_FILENAME)
  if (existsSync(markerPath)) {
    return {
      alreadyMigrated: true,
      migratedAt: nowIso,
      migratedProjectMemories: 0,
      migratedProposals: 0,
      migratedDismissed: 0,
      migratedArchiveDigests: 0,
    }
  }

  let migratedProjectMemories = 0
  let migratedArchiveDigests = 0

  // 1. 迁移旧项目 memory.md 与 archive-digest.jsonl
  if (existsSync(store.baseDir)) {
    let dirNames: string[] = []
    try {
      dirNames = readdirSync(store.baseDir)
    } catch {
      dirNames = []
    }
    const collectedDigests: ArchiveDigestRecord[] = []
    for (const dirName of dirNames) {
      if (!dirName.startsWith('project-')) continue
      const dir = join(store.baseDir, dirName)
      const metaFile = join(dir, 'meta.json')
      let projectPath: string | undefined
      if (existsSync(metaFile)) {
        try {
          const meta = parseHostAgentMetaRecord(JSON.parse(readFileSync(metaFile, 'utf8')))
          if (meta?.scope.kind === 'project') {
            projectPath = normalizeProjectPath(meta.scope.projectPath)
          }
        } catch {
          // 忽略损坏 meta
        }
      }

      if (projectPath !== undefined) {
        const legacyMemFile = join(dir, 'memory.md')
        if (existsSync(legacyMemFile) && store.readProjectMemory(projectPath).length === 0) {
          try {
            const rawMem = readFileSync(legacyMemFile, 'utf8').trim()
            if (rawMem.length > 0) {
              store.writeProjectMemory(projectPath, rawMem)
              migratedProjectMemories += 1
            }
          } catch {
            // 忽略单文件读取失败
          }
        }
      }

      const legacyDigestFile = join(dir, 'archive-digest.jsonl')
      if (existsSync(legacyDigestFile)) {
        try {
          const projLabel = projectPath !== undefined ? basename(projectPath) : dirName
          const lines = readFileSync(legacyDigestFile, 'utf8').split('\n')
          for (const line of lines) {
            const trimmed = line.trim()
            if (trimmed.length === 0) continue
            const rec = parseArchiveDigestRecord(JSON.parse(trimmed))
            if (rec === null) continue
            const prefixedLine = rec.line.startsWith(`[${projLabel}]`)
              ? rec.line
              : `[${projLabel}] ${rec.line}`
            collectedDigests.push({
              ...rec,
              line: prefixedLine,
              ...(projectPath !== undefined ? { projectPath } : {}),
            })
          }
        } catch {
          // 忽略损坏 digest
        }
      }
    }

    collectedDigests.sort((a, b) => a.at.localeCompare(b.at))
    for (const rec of collectedDigests) {
      store.appendArchiveDigest(DEVICE_HOST_ID, rec)
      migratedArchiveDigests += 1
    }
  }

  // 2. 合并旧项目 proposals 与 dismissed
  let migratedProposals = 0
  let migratedDismissed = 0
  if (existsSync(proposals.baseDir)) {
    let dirNames: string[] = []
    try {
      dirNames = readdirSync(proposals.baseDir)
    } catch {
      dirNames = []
    }
    const legacyProposals: HostProposal[] = []
    const legacyDismissed: DismissedFingerprintRecord[] = []
    for (const dirName of dirNames) {
      if (!dirName.startsWith('project-')) continue
      const dir = join(proposals.baseDir, dirName)
      const rawProps = readJsonArray(join(dir, 'proposals.json'))
      let inferredScopeKey: string | undefined
      for (const item of rawProps) {
        const parsed = hostProposalSchema.safeParse(item)
        if (!parsed.success) continue
        inferredScopeKey ??= hostIdForScope(parsed.data.scope)
        legacyProposals.push(parsed.data)
      }
      const rawDismissed = readJsonArray(join(dir, 'dismissed.json'))
      for (const item of rawDismissed) {
        if (item === null || typeof item !== 'object') continue
        const rec = item as Partial<DismissedFingerprintRecord>
        if (
          typeof rec.fingerprint !== 'string' ||
          typeof rec.title !== 'string' ||
          typeof rec.dismissedAt !== 'string'
        ) {
          continue
        }
        legacyDismissed.push({
          fingerprint: rec.fingerprint,
          title: rec.title,
          dismissedAt: rec.dismissedAt,
          ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
          ...(rec.scopeKey !== undefined
            ? { scopeKey: rec.scopeKey }
            : inferredScopeKey !== undefined
              ? { scopeKey: inferredScopeKey }
              : { scopeKey: dirName.replace(/^project-/, 'project:') }),
        })
      }
    }
    const imported = proposals.importLegacy(legacyProposals, legacyDismissed)
    migratedProposals = imported.addedProposals
    migratedDismissed = imported.addedDismissed
  }

  const report: SingleHostMigrationReport = {
    alreadyMigrated: false,
    migratedAt: nowIso,
    migratedProjectMemories,
    migratedProposals,
    migratedDismissed,
    migratedArchiveDigests,
  }
  mkdirSync(store.baseDir, { recursive: true, mode: 0o700 })
  atomicWriteJsonSync(markerPath, report)
  return report
}
