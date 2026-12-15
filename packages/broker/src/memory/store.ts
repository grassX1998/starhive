import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import { basename, join } from 'node:path'

import {
  BOT_MEMORY_BUNDLE_V2_MAX_BYTES,
  MEMORY_CORE_RULES_MAX_COUNT,
  MEMORY_CORE_RULE_MAX_CHARS,
  MEMORY_INBOX_DAILY_MAX_BYTES,
  MEMORY_INBOX_ENTRY_MAX_BYTES,
  MEMORY_INBOX_NOTE_MAX_CHARS,
  MEMORY_TOPIC_MAX_BYTES,
  botMemoryBundleV2Schema,
  memoryInboxEntrySchema,
  memoryProjectMetaSchema,
  memoryScopeStatsSchema,
  type BotMemoryBundleV2,
  type BotMemorySnapshot,
  type MemoryInboxEntry,
  type MemoryProjectMeta,
  type MemoryScopeStats,
  type MemoryTopicMeta,
  type MemoryTopicOrigin,
  type MemoryTopicRecord,
} from '@starhive/protocol'

import { atomicWriteFileSync, atomicWriteJsonSync } from '../shared/atomicFs.js'
import { parseTopicDocument, serializeTopicDocument } from './frontmatter.js'
import {
  renderScopeIndexMd,
  sortTopicsDeterministically,
  type ProjectMemoryOverview,
} from './indexRenderer.js'
import {
  isValidMemorySlug,
  normalizeMemoryProjectPath,
  resolveMemoryScopeDir,
  type MemoryScopeRef,
} from './paths.js'

export interface UpsertMemoryTopicInput {
  slug: string
  title: string
  summary: string
  origin: MemoryTopicOrigin
  confidence?: number
  updatedAt?: string
  ttlDays?: number | null
  body: string
}

export interface AppendInboxNoteInput {
  content: string
  topicHint?: string
  explicit?: boolean
  source?: string
}

export interface ForgetMemoryResult {
  trashedTopics: string[]
  removedInboxEntries: number
  indexRebuilt: boolean
}

export class HierarchicalMemoryStore {
  private readonly now: () => Date

  constructor(
    readonly brokerRoot: string,
    opts: { now?: () => Date } = {},
  ) {
    this.now = opts.now ?? (() => new Date())
  }

  scopeDir(scope: MemoryScopeRef): string {
    return resolveMemoryScopeDir(this.brokerRoot, scope)
  }

  private topicsDir(scope: MemoryScopeRef): string {
    return join(this.scopeDir(scope), 'topics')
  }

  private inboxDir(scope: MemoryScopeRef): string {
    return join(this.scopeDir(scope), 'inbox')
  }

  private dreamDir(scope: MemoryScopeRef): string {
    return join(this.scopeDir(scope), '.dream')
  }

  private trashDir(scope: MemoryScopeRef): string {
    return join(this.dreamDir(scope), '.trash')
  }

  private indexPath(scope: MemoryScopeRef): string {
    return join(this.scopeDir(scope), 'INDEX.md')
  }

  private statsPath(scope: MemoryScopeRef): string {
    return join(this.dreamDir(scope), 'stats.json')
  }

  private coreRulesPath(scope: MemoryScopeRef): string {
    return join(this.dreamDir(scope), 'core-rules.json')
  }

  private projectMetaPath(scope: Extract<MemoryScopeRef, { kind: 'project' }>): string {
    return join(this.scopeDir(scope), 'meta.json')
  }

  private ensureDir(dir: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  readIndex(scope: MemoryScopeRef): string {
    const file = this.indexPath(scope)
    if (!existsSync(file)) return ''
    try {
      return readFileSync(file, 'utf8').trim()
    } catch {
      return ''
    }
  }

  readCoreRules(scope: MemoryScopeRef): string[] {
    const file = this.coreRulesPath(scope)
    if (!existsSync(file)) return []
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (!Array.isArray(parsed)) return []
      return parsed
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map(item => item.trim().slice(0, MEMORY_CORE_RULE_MAX_CHARS))
        .slice(0, MEMORY_CORE_RULES_MAX_COUNT)
    } catch {
      return []
    }
  }

  writeCoreRules(scope: MemoryScopeRef, rules: readonly string[]): string[] {
    const cleaned = rules
      .map(r => r.replace(/[\r\n]+/g, ' ').trim().slice(0, MEMORY_CORE_RULE_MAX_CHARS))
      .filter(r => r.length > 0)
      .slice(0, MEMORY_CORE_RULES_MAX_COUNT)
    this.ensureDir(this.dreamDir(scope))
    atomicWriteJsonSync(this.coreRulesPath(scope), cleaned)
    return cleaned
  }

  readProjectMeta(scope: Extract<MemoryScopeRef, { kind: 'project' }>): MemoryProjectMeta | null {
    const file = this.projectMetaPath(scope)
    if (!existsSync(file)) return null
    try {
      const parsed = memoryProjectMetaSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  private touchProjectMeta(scope: Extract<MemoryScopeRef, { kind: 'project' }>): void {
    const norm = normalizeMemoryProjectPath(scope.projectPath)
    const meta: MemoryProjectMeta = {
      projectPath: norm,
      displayName: basename(norm) || norm,
      updatedAt: this.now().toISOString(),
    }
    this.ensureDir(this.scopeDir(scope))
    atomicWriteJsonSync(this.projectMetaPath(scope), meta)
  }

  listTopics(scope: MemoryScopeRef): MemoryTopicMeta[] {
    const dir = this.topicsDir(scope)
    if (!existsSync(dir)) return []
    let files: string[]
    try {
      files = readdirSync(dir)
    } catch {
      return []
    }
    const today = this.now().toISOString().slice(0, 10)
    const topics: MemoryTopicMeta[] = []
    for (const fileName of files) {
      if (!fileName.endsWith('.md')) continue
      const slug = fileName.slice(0, -3)
      if (!isValidMemorySlug(slug)) continue
      try {
        const raw = readFileSync(join(dir, fileName), 'utf8')
        const rec = parseTopicDocument(raw, slug, today)
        topics.push({
          slug: rec.slug,
          title: rec.title,
          summary: rec.summary,
          origin: rec.origin,
          confidence: rec.confidence,
          updatedAt: rec.updatedAt,
          ttlDays: rec.ttlDays,
          bytes: rec.bytes,
        })
      } catch {
        // 忽略单个损坏文件，避免阻断其他主题读取
      }
    }
    return sortTopicsDeterministically(topics)
  }

  readTopic(scope: MemoryScopeRef, slug: string): MemoryTopicRecord | null {
    if (!isValidMemorySlug(slug)) {
      throw new Error(`非法的记忆 slug "${slug}"`)
    }
    const file = join(this.topicsDir(scope), `${slug}.md`)
    if (!existsSync(file)) return null
    try {
      const raw = readFileSync(file, 'utf8')
      return parseTopicDocument(raw, slug, this.now().toISOString().slice(0, 10))
    } catch {
      return null
    }
  }

  upsertTopic(
    scope: MemoryScopeRef,
    input: UpsertMemoryTopicInput,
    opts: { rebuildIndex?: boolean } = {},
  ): MemoryTopicRecord {
    if (!isValidMemorySlug(input.slug)) {
      throw new Error(`非法的记忆 slug "${input.slug}"`)
    }
    const nowIso = this.now().toISOString()
    const updatedAt = input.updatedAt ?? nowIso.slice(0, 10)
    const serialized = serializeTopicDocument(
      {
        title: input.title,
        summary: input.summary,
        origin: input.origin,
        confidence: input.confidence ?? (input.origin === 'explicit' ? 0.95 : 0.8),
        updatedAt,
        ttlDays: input.ttlDays ?? null,
        body: input.body,
      },
      MEMORY_TOPIC_MAX_BYTES,
    )
    this.ensureDir(this.topicsDir(scope))
    atomicWriteFileSync(join(this.topicsDir(scope), `${input.slug}.md`), serialized)

    if (scope.kind === 'project') {
      this.touchProjectMeta(scope)
    }

    const stats = this.readStats(scope)
    if (stats[input.slug] === undefined) {
      stats[input.slug] = {
        hits: 0,
        createdAt: nowIso,
        origin: input.origin,
      }
      this.writeStats(scope, stats)
    } else if (stats[input.slug]!.origin !== input.origin) {
      stats[input.slug] = { ...stats[input.slug]!, origin: input.origin }
      this.writeStats(scope, stats)
    }

    if (opts.rebuildIndex !== false) {
      this.rebuildIndex(scope)
    }
    return parseTopicDocument(serialized, input.slug, updatedAt)
  }

  deleteTopicToTrash(
    scope: MemoryScopeRef,
    slug: string,
    opts: { rebuildIndex?: boolean } = {},
  ): boolean {
    if (!isValidMemorySlug(slug)) {
      throw new Error(`非法的记忆 slug "${slug}"`)
    }
    const src = join(this.topicsDir(scope), `${slug}.md`)
    if (!existsSync(src)) return false
    this.ensureDir(this.trashDir(scope))
    const stamp = this.now().getTime()
    const dst = join(this.trashDir(scope), `${slug}.${stamp}.md`)
    renameSync(src, dst)
    if (opts.rebuildIndex !== false) {
      this.rebuildIndex(scope)
    }
    return true
  }

  rebuildIndex(
    scope: MemoryScopeRef,
    coreRulesOverride?: readonly string[],
    opts: { orderedTopics?: readonly MemoryTopicMeta[] } = {},
  ): string {
    const coreRules =
      coreRulesOverride !== undefined
        ? this.writeCoreRules(scope, coreRulesOverride)
        : this.readCoreRules(scope)
    const topics = opts.orderedTopics ?? this.listTopics(scope)
    const rendered = renderScopeIndexMd({
      scopeKind: scope.kind,
      coreRules,
      topics,
      ...(opts.orderedTopics !== undefined ? { preserveOrder: true } : {}),
    })
    const idxFile = this.indexPath(scope)
    if (rendered.length === 0) {
      if (existsSync(idxFile)) {
        try {
          unlinkSync(idxFile)
        } catch {
          atomicWriteFileSync(idxFile, '')
        }
      }
      return ''
    }
    this.ensureDir(this.scopeDir(scope))
    atomicWriteFileSync(idxFile, `${rendered}\n`)
    return rendered
  }

  readStats(scope: MemoryScopeRef): MemoryScopeStats {
    const file = this.statsPath(scope)
    if (!existsSync(file)) return {}
    try {
      const parsed = memoryScopeStatsSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
      return parsed.success ? { ...parsed.data } : {}
    } catch {
      return {}
    }
  }

  private writeStats(scope: MemoryScopeRef, stats: MemoryScopeStats): void {
    this.ensureDir(this.dreamDir(scope))
    atomicWriteJsonSync(this.statsPath(scope), stats)
  }

  /** 前台 memory_read 命中时递增 hits 与 lastReadAt；绝不触碰 INDEX.md，零 Cache 失效。 */
  recordHit(scope: MemoryScopeRef, slug: string, origin: MemoryTopicOrigin = 'inferred'): void {
    if (!isValidMemorySlug(slug)) return
    const nowIso = this.now().toISOString()
    const stats = this.readStats(scope)
    const prev = stats[slug]
    stats[slug] = {
      hits: (prev?.hits ?? 0) + 1,
      lastReadAt: nowIso,
      createdAt: prev?.createdAt ?? nowIso,
      origin: prev?.origin ?? origin,
    }
    this.writeStats(scope, stats)
  }

  /** 前台 memory_note 仅追加写入 L2 inbox/YYYY-MM-DD.jsonl；绝不修改 INDEX.md。 */
  appendInboxNote(scope: MemoryScopeRef, input: AppendInboxNoteInput): MemoryInboxEntry {
    const nowIso = this.now().toISOString()
    const dateKey = nowIso.slice(0, 10)
    const cleanContent = input.content.trim().slice(0, MEMORY_INBOX_NOTE_MAX_CHARS)
    const entry: MemoryInboxEntry = memoryInboxEntrySchema.parse({
      id: randomUUID().slice(0, 16),
      at: nowIso,
      content: cleanContent,
      ...(input.topicHint !== undefined && input.topicHint.trim().length > 0
        ? { topicHint: input.topicHint.trim().slice(0, 80) }
        : {}),
      explicit: input.explicit === true,
      ...(input.source !== undefined && input.source.trim().length > 0
        ? { source: input.source.trim().slice(0, 64) }
        : {}),
    })
    const line = `${JSON.stringify(entry)}\n`
    if (Buffer.byteLength(line, 'utf8') > MEMORY_INBOX_ENTRY_MAX_BYTES) {
      throw new Error(`记忆笔记单条超过 ${MEMORY_INBOX_ENTRY_MAX_BYTES} 字节上限`)
    }
    this.ensureDir(this.inboxDir(scope))
    const file = join(this.inboxDir(scope), `${dateKey}.jsonl`)
    const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
    if (Buffer.byteLength(existing, 'utf8') + Buffer.byteLength(line, 'utf8') > MEMORY_INBOX_DAILY_MAX_BYTES) {
      throw new Error(`当日记忆暂存已达 ${MEMORY_INBOX_DAILY_MAX_BYTES} 字节上限，请待空闲整理后再记录`)
    }
    atomicWriteFileSync(file, `${existing}${line}`)
    if (scope.kind === 'project') {
      this.touchProjectMeta(scope)
    }
    return entry
  }

  readInboxEntries(scope: MemoryScopeRef): MemoryInboxEntry[] {
    const dir = this.inboxDir(scope)
    if (!existsSync(dir)) return []
    let files: string[]
    try {
      files = readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort()
    } catch {
      return []
    }
    const out: MemoryInboxEntry[] = []
    for (const fileName of files) {
      try {
        const raw = readFileSync(join(dir, fileName), 'utf8')
        for (const line of raw.split('\n')) {
          const trimmed = line.trim()
          if (trimmed.length === 0) continue
          const parsed = memoryInboxEntrySchema.safeParse(JSON.parse(trimmed))
          if (parsed.success) out.push(parsed.data)
        }
      } catch {
        // 忽略损坏单行或文件
      }
    }
    return out
  }

  forgetByMatch(
    scope: MemoryScopeRef,
    input: { slug?: string; keyword?: string },
  ): ForgetMemoryResult {
    const trashedTopics: string[] = []
    let removedInboxEntries = 0

    if (input.slug !== undefined) {
      if (this.deleteTopicToTrash(scope, input.slug, { rebuildIndex: false })) {
        trashedTopics.push(input.slug)
      }
    }

    const kw = input.keyword?.trim().toLowerCase()
    if (kw !== undefined && kw.length > 0) {
      for (const meta of this.listTopics(scope)) {
        if (trashedTopics.includes(meta.slug)) continue
        const full = this.readTopic(scope, meta.slug)
        if (full === null) continue
        const haystack = `${full.slug}\n${full.title}\n${full.summary}\n${full.body}`.toLowerCase()
        if (haystack.includes(kw)) {
          if (this.deleteTopicToTrash(scope, meta.slug, { rebuildIndex: false })) {
            trashedTopics.push(meta.slug)
          }
        }
      }

      // 同步清理 L2 inbox 中的匹配条目
      const dir = this.inboxDir(scope)
      if (existsSync(dir)) {
        for (const fileName of readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
          const filePath = join(dir, fileName)
          try {
            const raw = readFileSync(filePath, 'utf8')
            const keptLines: string[] = []
            let changed = false
            for (const line of raw.split('\n')) {
              const trimmed = line.trim()
              if (trimmed.length === 0) continue
              if (trimmed.toLowerCase().includes(kw)) {
                removedInboxEntries += 1
                changed = true
              } else {
                keptLines.push(trimmed)
              }
            }
            if (changed) {
              if (keptLines.length === 0) {
                unlinkSync(filePath)
              } else {
                atomicWriteFileSync(filePath, `${keptLines.join('\n')}\n`)
              }
            }
          } catch {
            // 忽略单个 inbox 文件错误
          }
        }
      }
    }

    const indexRebuilt = trashedTopics.length > 0
    if (indexRebuilt) {
      this.rebuildIndex(scope)
    }
    return { trashedTopics, removedInboxEntries, indexRebuilt }
  }

  listProjectOverviews(managedProjects: readonly string[]): ProjectMemoryOverview[] {
    const out: ProjectMemoryOverview[] = []
    const seen = new Set<string>()
    for (const raw of managedProjects) {
      const norm = normalizeMemoryProjectPath(raw)
      if (seen.has(norm)) continue
      seen.add(norm)
      const topics = this.listTopics({ kind: 'project', projectPath: norm })
      if (topics.length === 0) continue
      out.push({
        projectPath: norm,
        topicSlugs: topics.map(t => t.slug),
        totalBytes: topics.reduce((sum, t) => sum + t.bytes, 0),
      })
    }
    return out.sort((a, b) => a.projectPath.localeCompare(b.projectPath))
  }

  /** 读取供 Cron Scout 使用的全局 + 项目 L0 索引组合文本。 */
  readCombinedIndexForScout(projectPath?: string): string {
    const globalIdx = this.readIndex({ kind: 'global' })
    const projIdx =
      projectPath !== undefined
        ? this.readIndex({ kind: 'project', projectPath: normalizeMemoryProjectPath(projectPath) })
        : ''
    if (globalIdx.length > 0 && projIdx.length > 0) {
      return `### 设备全局规范索引\n${globalIdx}\n\n### 项目专属规范索引 (${normalizeMemoryProjectPath(projectPath!)})\n${projIdx}`
    }
    return projIdx.length > 0 ? projIdx : globalIdx
  }

  /** 将 `bots/<botId>/` 打包为 NS2 `BotMemoryBundleV2`（严格 ≤ 24KB）。 */
  exportBotMemoryBundleV2(botId: string): BotMemoryBundleV2 {
    const scope: MemoryScopeRef = { kind: 'bot', botId }
    const coreRules = this.readCoreRules(scope)
    const metas = this.listTopics(scope)
    const indexMd = this.readIndex(scope)
    const updatedAt = this.now().getTime()

    const topics: BotMemoryBundleV2['topics'] = []
    for (const meta of metas) {
      const full = this.readTopic(scope, meta.slug)
      if (full === null) continue
      const candidate: BotMemoryBundleV2['topics'][number] = {
        slug: full.slug,
        title: full.title,
        summary: full.summary,
        origin: full.origin,
        confidence: full.confidence,
        updatedAt: full.updatedAt,
        ttlDays: full.ttlDays,
        body: full.body,
      }
      const probe: BotMemoryBundleV2 = {
        version: 2,
        botId,
        indexMd,
        coreRules,
        topics: [...topics, candidate],
        updatedAt,
      }
      if (Buffer.byteLength(JSON.stringify(probe), 'utf8') > BOT_MEMORY_BUNDLE_V2_MAX_BYTES) {
        break
      }
      topics.push(candidate)
    }

    return botMemoryBundleV2Schema.parse({
      version: 2,
      botId,
      indexMd,
      coreRules,
      topics,
      updatedAt,
    })
  }

  /**
   * 从 NS2 快照（兼容 v1 与 v2）预热 Bot 本地分层记忆。
   * 仅当本地该 Bot 尚无 topic 且无 coreRules 时导入（或 `force=true`）。
   */
  importBotMemorySnapshot(
    botId: string,
    snapshot: BotMemorySnapshot,
    opts: { force?: boolean } = {},
  ): boolean {
    const scope: MemoryScopeRef = { kind: 'bot', botId }
    if (opts.force !== true) {
      if (this.listTopics(scope).length > 0 || this.readCoreRules(scope).length > 0) {
        return false
      }
    }
    if (snapshot.version === 1) {
      const trimmed = snapshot.memory.trim()
      if (trimmed.length === 0) return false
      this.upsertTopic(scope, {
        slug: 'legacy-notes',
        title: '历史 Bot 记忆',
        summary: '从旧版 Bot 记忆快照自动迁移的长期约束与偏好',
        origin: 'explicit',
        confidence: 0.9,
        body: trimmed,
      })
      return true
    }

    if (snapshot.coreRules.length === 0 && snapshot.topics.length === 0) {
      return false
    }
    if (snapshot.coreRules.length > 0) {
      this.writeCoreRules(scope, snapshot.coreRules)
    }
    for (const topic of snapshot.topics) {
      this.upsertTopic(
        scope,
        {
          slug: topic.slug,
          title: topic.title,
          summary: topic.summary,
          origin: topic.origin,
          confidence: topic.confidence,
          updatedAt: topic.updatedAt,
          ttlDays: topic.ttlDays,
          body: topic.body,
        },
        { rebuildIndex: false },
      )
    }
    this.rebuildIndex(scope)
    return true
  }
}
