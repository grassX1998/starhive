/**
 * `MemoryService` — file-authoritative facts, rebuildable MEMORY.md index,
 * candidate queue, watermarks and archive extraction (docs/21 §1.1, §3, §4.6;
 * docs/16 §1; 需求#10).
 *
 * Design invariants:
 *
 * 1. **Files are authoritative.** Every confirmed/superseded fact is one JSON
 *    file under `STARHIVE_HOME/memory/<scope>/`, written through core-store's
 *    `publishFile()` intent protocol. `MEMORY.md` is derived and can be rebuilt
 *    at any time (`rebuildIndex()`).
 * 2. **Candidates never overwrite facts.** Same content hash → duplicate;
 *    same topic/conflict key with different content → `conflict` candidate,
 *    keeping the confirmed fact untouched (B4/P10).
 * 3. **Low-risk auto-confirm.** Only `kind=fact` outside the `user` scope is
 *    filed directly; user preferences and rules go to the confirmation queue.
 * 4. **Watermark moves only after success.** Extraction reads from
 *    `watermark.archivedEventSeq + 1`, writes candidates/facts, and only then
 *    advances `archivedEventSeq + contentHash`. A failure leaves the old seq,
 *    so the same window is re-scanned. Watermarks never move backwards.
 * 5. **Archive-driven, with periodic backfill.** `findStaleConversations()`
 *    compares each archived boundary with its watermark; the `memory_maint`
 *    flow definition is the wiring point for LLM extraction (P1), while the M4
 *    rule extractor is the deterministic baseline.
 *
 * @module @starhive/control/memory/service
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  agentIdSchema,
  conversationIdSchema,
  deviceIdSchema,
  flowTriggerSchema,
  memoryCandidateSchema,
  memoryFactSchema,
  memoryIndexEntrySchema,
  memoryKindSchema,
  memoryScopeIdSchema,
  memoryScopePath,
  memoryScopeSchema,
  memoryWatermarkSchema,
  newMemoryId,
  type FlowDefinitionDto,
  type MemoryCandidateStatus,
  type MemoryFact,
  type MemoryIndexEntry,
  type MemoryKind,
  type MemoryScope,
  type MemoryWatermark,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import type { PublishFlowDefinitionInput } from '../flow/index.js'
import { MemoryError } from './errors.js'
import {
  conflictKeyFor,
  extractRuleCandidates,
  hashContent,
  normalizeContent,
  redactSecrets,
} from './extraction.js'
import {
  MEMORY_MIGRATIONS,
  MEMORY_REPOSITORY,
  MEMORY_STATEMENTS,
} from './repository.js'
import type {
  ExtractFromArchiveInput,
  ExtractionReport,
  MaintenanceDefinitionInput,
  MaintenanceReport,
  MemoryCandidateFilter,
  MemoryCandidateView,
  MemoryFactFilter,
  MemoryServiceOptions,
  MemoryTranscriptPort,
  RawMemoryCandidate,
  StaleConversation,
  SupersedeFactInput,
  SupersedeResult,
} from './types.js'

type MemoryRepository = RepositoryHandle<typeof MEMORY_STATEMENTS>

export const DEFAULT_FACT_LIST_LIMIT = 500
export const DEFAULT_CANDIDATE_LIST_LIMIT = 200
export const MEMORY_INDEX_PATH = 'memory/MEMORY.md'

export const MEMORY_MAINTENANCE_PROMPT = [
  'You are the memory-maintenance agent.',
  'Read the archived conversation window you are given and extract durable facts only.',
  'Emit JSON: {"candidates":[{"scope":"user"|"scenario"|"project"|"agent"|"shared","scopeId":string?,"kind":"fact"|"preference"|"rule"|"behavior_constraint","content":string,"key":string?}]}',
  'Never emit credentials or secrets; memory must not store them.',
  'The rule-based extractor is the deterministic fallback; this flow is the LLM extraction wiring point (P1).',
].join('\n')

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new MemoryError('invalid_request', `memory row has a non-string "${key}"`)
  }
  return value
}

function nullableStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' ? value : undefined
}

function nullableNum(row: Row, key: string): number | undefined {
  const value = row[key]
  return typeof value === 'number' ? value : undefined
}

function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    throw new MemoryError('invalid_request', `stored ${label} is not valid JSON`)
  }
}

function issueMessage(prefix: string, issues: readonly { path: (string | number)[]; message: string }[]): string {
  return `${prefix}: ${issues
    .map((issue) => `${issue.path.join('.') || '<memory>'}: ${issue.message}`)
    .join('; ')}`
}

/** Validate explicit extraction overrides (the marker grammar validates itself). */
function extractionOverrides(input: ExtractFromArchiveInput): {
  scope?: MemoryScope
  scopeId?: string
  kind?: MemoryKind
} {
  const scope = input.scope === undefined ? undefined : memoryScopeSchema.safeParse(input.scope)
  const scopeId =
    input.scopeId === undefined ? undefined : memoryScopeIdSchema.safeParse(input.scopeId)
  const kind = input.kind === undefined ? undefined : memoryKindSchema.safeParse(input.kind)
  if (scope !== undefined && !scope.success) {
    throw new MemoryError('invalid_request', 'scope is not a valid memory scope')
  }
  if (scopeId !== undefined && !scopeId.success) {
    throw new MemoryError('invalid_request', 'scopeId must be filesystem-safe')
  }
  if (kind !== undefined && !kind.success) {
    throw new MemoryError('invalid_request', 'kind is not a valid memory kind')
  }
  return {
    ...(scope === undefined ? {} : { scope: scope.data }),
    ...(scopeId === undefined ? {} : { scopeId: scopeId.data }),
    ...(kind === undefined ? {} : { kind: kind.data }),
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function fileHash(events: readonly { seq: number; type: string; data?: unknown; time?: number }[]): string {
  return sha256(JSON.stringify(events.map((event) => ({
    seq: event.seq,
    type: event.type,
    time: event.time ?? null,
    data: event.data ?? null,
  }))))
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/')
}

interface ScannedFact {
  readonly fact: MemoryFact
  readonly relPath: string
}

interface ConfirmedFactIndex {
  readonly byHash: Map<string, MemoryFact>
  readonly byConflictKey: Map<string, { fact: MemoryFact; hash: string }>
}

/** Walk `memory/` and parse every fact JSON file. */
function scanFactFiles(home: string): ScannedFact[] {
  const root = path.join(home, 'memory')
  if (!existsSync(root)) return []
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        files.push(full)
      }
    }
  }
  walk(root)
  return files.map((file) => {
    const relPath = toPosix(path.relative(home, file))
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      throw new MemoryError('invalid_fact_file', `fact file is not valid JSON: ${relPath}`)
    }
    const fact = memoryFactSchema.safeParse(parsed)
    if (!fact.success) {
      throw new MemoryError(
        'invalid_fact_file',
        issueMessage(`fact file is invalid (${relPath})`, fact.error.issues),
        { path: relPath, issues: fact.error.issues },
      )
    }
    return { fact: fact.data, relPath }
  })
}

export class MemoryService {
  readonly store: StoreService
  readonly memoryRoot: string

  readonly #flow: MemoryServiceOptions['flow']
  readonly #tasks: MemoryServiceOptions['tasks']
  readonly #todo: MemoryServiceOptions['todo']
  #transcript: MemoryTranscriptPort | undefined
  readonly #repo: MemoryRepository
  readonly #now: () => number

  constructor(options: MemoryServiceOptions) {
    this.store = options.store
    this.memoryRoot = path.join(options.store.home, 'memory')
    this.#flow = options.flow
    this.#tasks = options.tasks
    this.#todo = options.todo
    this.#transcript = options.transcript
    this.#now = options.now ?? Date.now
    this.#repo = options.store.registerRepository(MEMORY_REPOSITORY, {
      migrations: MEMORY_MIGRATIONS,
      statements: MEMORY_STATEMENTS,
    })
  }

  /** Injected transcript adapter (tests may replace it at runtime). */
  setTranscriptPort(port: MemoryTranscriptPort | undefined): void {
    this.#transcript = port
  }

  // -------------------------------------------------------------------------
  // facts (files are authoritative)
  // -------------------------------------------------------------------------

  listFacts(filter: MemoryFactFilter = {}): MemoryFact[] {
    const limit = filter.limit ?? DEFAULT_FACT_LIST_LIMIT
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new MemoryError('invalid_request', 'fact list limit must be a positive integer')
    }
    return scanFactFiles(this.store.home)
      .map((entry) => entry.fact)
      .filter(
        (fact) =>
          (filter.scope === undefined || fact.scope === filter.scope) &&
          (filter.kind === undefined || fact.kind === filter.kind) &&
          (filter.status === undefined || fact.status === filter.status),
      )
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
      .slice(0, limit)
  }

  getFact(factId: string): MemoryFact | undefined {
    return scanFactFiles(this.store.home).find((entry) => entry.fact.id === factId)?.fact
  }

  /**
   * Rebuild `MEMORY.md` from fact files. Only `confirmed` facts enter the
   * index; `superseded` files stay readable but drop out of the active view.
   */
  async rebuildIndex(): Promise<MemoryIndexEntry[]> {
    const facts = scanFactFiles(this.store.home)
      .map((entry) => entry.fact)
      .filter((fact) => fact.status === 'confirmed')
    const groups = new Map<string, MemoryFact[]>()
    for (const fact of facts) {
      const dir = memoryScopePath(fact.scope, fact.scopeId)
      const bucket = groups.get(dir)
      if (bucket === undefined) groups.set(dir, [fact])
      else bucket.push(fact)
    }
    const entries: MemoryIndexEntry[] = [...groups.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([dir, group]) => {
        const sorted = [...group].sort((left, right) => left.id.localeCompare(right.id))
        const first = sorted[0] as MemoryFact
        return memoryIndexEntrySchema.parse({
          path: dir,
          oneLineSummary: `${sorted.length} fact(s): ${normalizeContent(first.content).slice(0, 80)}`,
          factIds: sorted.map((fact) => fact.id),
        })
      })

    const lines = [
      '# MEMORY',
      '',
      '> Generated by starhive-memory. Rebuild with `memory/index/rebuild`.',
      '> Facts are authoritative; this index is a derived projection.',
      '',
    ]
    for (const entry of entries) {
      lines.push(
        `- [${entry.path}](${entry.path}) — ${entry.oneLineSummary} [${entry.factIds.join(', ')}]`,
      )
    }
    if (entries.length === 0) lines.push('- (no confirmed facts)')
    lines.push('')
    await this.store.publishFile(MEMORY_INDEX_PATH, (tmpPath) => {
      writeFileSync(tmpPath, lines.join('\n'))
    })
    return entries
  }

  // -------------------------------------------------------------------------
  // candidate queue
  // -------------------------------------------------------------------------

  listCandidates(filter: MemoryCandidateFilter = {}): MemoryCandidateView[] {
    const limit = filter.limit ?? DEFAULT_CANDIDATE_LIST_LIMIT
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new MemoryError('invalid_request', 'candidate list limit must be a positive integer')
    }
    return this.#repo
      .all('list_candidates')
      .map((row) => this.#candidateView(row))
      .filter(
        (candidate) =>
          (filter.status === undefined || candidate.status === filter.status) &&
          (filter.conversationId === undefined ||
            candidate.conversationId === filter.conversationId),
      )
      .slice(0, limit)
  }

  /** Promote a queued candidate into a confirmed fact file. */
  async confirmCandidate(candidateId: string, decidedBy = 'user'): Promise<MemoryFact> {
    const row = this.#repo.get('get_candidate', candidateId)
    if (row === undefined) {
      throw new MemoryError('candidate_not_found', 'memory candidate does not exist', {
        candidateId,
      })
    }
    const candidate = this.#candidateView(row)
    if (candidate.status === 'confirmed' && candidate.factId !== undefined) {
      const fact = this.getFact(candidate.factId)
      if (fact !== undefined) return fact
    }
    if (candidate.status === 'rejected' || candidate.status === 'duplicate') {
      throw new MemoryError('invalid_request', `candidate is already ${candidate.status}`, {
        candidateId,
      })
    }
    if (candidate.status === 'conflict') {
      throw new MemoryError(
        'candidate_conflict',
        'conflicting candidate must be rejected or superseded, never silently confirmed',
        { candidateId, conflictFactId: candidate.conflictFactId ?? null },
      )
    }

    const confirmed = this.#confirmedIndex()
    const hash = hashContent(candidate.content)
    const duplicate = confirmed.byHash.get(hash)
    if (duplicate !== undefined) {
      this.#decideCandidate(candidateId, 'duplicate', duplicate.id, undefined, decidedBy)
      return duplicate
    }
    const conflict = confirmed.byConflictKey.get(candidate.conflictKey)
    if (conflict !== undefined && conflict.hash !== hash) {
      this.#decideCandidate(candidateId, 'conflict', conflict.fact.id, undefined, decidedBy)
      throw new MemoryError('candidate_conflict', 'candidate conflicts with a confirmed fact', {
        candidateId,
        conflictFactId: conflict.fact.id,
      })
    }

    const now = this.#at()
    const fact = memoryFactSchema.parse({
      id: newMemoryId(),
      scope: candidate.scope,
      ...(candidate.scopeId === undefined ? {} : { scopeId: candidate.scopeId }),
      kind: candidate.kind,
      content: redactSecrets(candidate.content).trim(),
      source: candidate.source,
      status: 'confirmed',
      createdAt: now,
      confirmedAt: now,
    })
    await this.#writeFact(fact)
    this.#decideCandidate(candidateId, 'confirmed', undefined, fact.id, decidedBy)
    await this.rebuildIndex()
    return fact
  }

  /** Reject a pending/conflicting candidate; never touches confirmed facts. */
  rejectCandidate(candidateId: string, decidedBy = 'user'): MemoryCandidateView {
    const row = this.#repo.get('get_candidate', candidateId)
    if (row === undefined) {
      throw new MemoryError('candidate_not_found', 'memory candidate does not exist', {
        candidateId,
      })
    }
    const candidate = this.#candidateView(row)
    if (candidate.status === 'confirmed') {
      throw new MemoryError('invalid_request', 'a confirmed candidate cannot be rejected', {
        candidateId,
      })
    }
    if (candidate.status !== 'rejected') {
      this.#decideCandidate(candidateId, 'rejected', candidate.conflictFactId, candidate.factId, decidedBy)
    }
    return this.#candidateView(this.#repo.get('get_candidate', candidateId) as Row)
  }

  /**
   * Revision-chain supersede (B4): the old fact stays readable as
   * `superseded`, the new fact points at it with `supersedesId`, and the index
   * is rebuilt. The old file is rewritten through the same publish protocol.
   */
  async supersedeFact(factId: string, input: SupersedeFactInput): Promise<SupersedeResult> {
    const previous = this.getFact(factId)
    if (previous === undefined) {
      throw new MemoryError('fact_not_found', 'memory fact does not exist', { factId })
    }
    if (previous.status !== 'confirmed') {
      throw new MemoryError('invalid_request', 'only a confirmed fact can be superseded', {
        factId,
        status: previous.status,
      })
    }
    const content = redactSecrets(input.content).trim()
    if (content.length === 0) {
      throw new MemoryError('invalid_request', 'superseding content must not be empty', { factId })
    }
    if (hashContent(content) === hashContent(previous.content)) {
      throw new MemoryError('invalid_request', 'superseding content is identical', { factId })
    }

    const now = this.#at()
    const next = memoryFactSchema.parse({
      id: newMemoryId(),
      scope: previous.scope,
      ...(previous.scopeId === undefined ? {} : { scopeId: previous.scopeId }),
      kind: previous.kind,
      content,
      source: { kind: 'manual', ref: `supersedes:${previous.id}` },
      status: 'confirmed',
      createdAt: now,
      confirmedAt: now,
      supersedesId: previous.id,
    })
    const superseded = memoryFactSchema.parse({ ...previous, status: 'superseded' })
    await this.#writeFact(next)
    await this.#writeFact(superseded)
    await this.rebuildIndex()
    this.store.withTx(() => {
      this.store.audit('control:memory', 'memory.fact.supersede', `memory:${previous.id}`, {
        nextId: next.id,
        scope: next.scope,
        scopeId: next.scopeId ?? null,
      })
    })
    return { previous: superseded, next }
  }

  // -------------------------------------------------------------------------
  // extraction + watermarks
  // -------------------------------------------------------------------------

  /**
   * Extract one archived conversation window. Watermark advances only after
   * every candidate/fact write succeeded; a thrown error leaves it untouched.
   */
  async extractFromArchive(input: ExtractFromArchiveInput): Promise<ExtractionReport> {
    const transcript = this.#transcript
    if (transcript === undefined) {
      throw new MemoryError(
        'transcript_unavailable',
        'memory extraction requires a transcript adapter',
      )
    }
    const conversation = conversationIdSchema.safeParse(input.conversationId)
    if (!conversation.success) {
      throw new MemoryError('invalid_request', 'conversationId is not a valid ConversationId')
    }
    const conversationId = conversation.data
    const overrides = extractionOverrides(input)
    if (
      (overrides.scope === 'scenario' ||
        overrides.scope === 'project' ||
        overrides.scope === 'agent') &&
      overrides.scopeId === undefined
    ) {
      throw new MemoryError('invalid_request', `scope "${overrides.scope}" requires scopeId`)
    }
    const watermark = this.#watermark(conversationId)
    const fromSeq = Math.max(
      input.fromSeq ?? 0,
      (watermark?.archivedEventSeq ?? -1) + 1,
    )

    const window = await transcript.readWindow({
      conversationId,
      fromSeq,
      ...(input.toSeq === undefined ? {} : { toSeq: input.toSeq }),
    })
    const boundary = window.archivedEventSeq
    if (boundary === undefined || boundary < 0) {
      return this.#emptyReport(conversationId, fromSeq, fromSeq - 1, 'not_archived')
    }
    if (watermark !== undefined && boundary < watermark.archivedEventSeq) {
      throw new MemoryError(
        'watermark_regression',
        'archived boundary moved backwards; extraction paused',
        {
          conversationId,
          watermarkSeq: watermark.archivedEventSeq,
          archivedEventSeq: boundary,
        },
      )
    }
    const toSeq = Math.min(input.toSeq ?? boundary, boundary)
    if (toSeq < fromSeq) {
      return this.#emptyReport(conversationId, fromSeq, toSeq, 'no_new_events')
    }

    const events = [...window.events]
      .filter((event) => event.seq >= fromSeq && event.seq <= toSeq)
      .sort((left, right) => left.seq - right.seq)
    if (events.length === 0) {
      throw new MemoryError('transcript_gap', 'archived window has no events', {
        conversationId,
        fromSeq,
        toSeq,
      })
    }
    for (let index = 0; index < events.length; index += 1) {
      const expected = fromSeq + index
      if (events[index]?.seq !== expected) {
        throw new MemoryError('transcript_gap', 'transcript events are not contiguous', {
          conversationId,
          expected,
          actual: events[index]?.seq ?? null,
        })
      }
    }

    const raw = extractRuleCandidates(events, conversationId, {
      ...overrides,
      ...(window.nativeSessionId === undefined
        ? {}
        : { nativeSessionId: window.nativeSessionId }),
    })
    const confirmed = this.#confirmedIndex()
    const factIds: string[] = []
    const candidateIds: string[] = []
    let autoConfirmed = 0
    let queued = 0
    let conflicts = 0
    let duplicates = 0

    for (const candidate of raw) {
      const hash = hashContent(candidate.content)
      const duplicate = confirmed.byHash.get(hash)
      if (duplicate !== undefined) {
        candidateIds.push(
          this.#insertCandidate(candidate, hash, 'duplicate', duplicate.id, undefined, conversationId, window.nativeSessionId),
        )
        duplicates += 1
        continue
      }
      const conflict = confirmed.byConflictKey.get(candidate.conflictKey)
      if (conflict !== undefined && conflict.hash !== hash) {
        candidateIds.push(
          this.#insertCandidate(candidate, hash, 'conflict', conflict.fact.id, undefined, conversationId, window.nativeSessionId),
        )
        conflicts += 1
        continue
      }

      if (candidate.kind === 'fact' && candidate.scope !== 'user') {
        const now = this.#at()
        const fact = memoryFactSchema.parse({
          id: newMemoryId(),
          scope: candidate.scope,
          ...(candidate.scopeId === undefined ? {} : { scopeId: candidate.scopeId }),
          kind: candidate.kind,
          content: candidate.content,
          source: candidate.source,
          status: 'confirmed',
          createdAt: now,
          confirmedAt: now,
        })
        await this.#writeFact(fact)
        candidateIds.push(
          this.#insertCandidate(candidate, hash, 'confirmed', undefined, fact.id, conversationId, window.nativeSessionId),
        )
        confirmed.byHash.set(hash, fact)
        confirmed.byConflictKey.set(candidate.conflictKey, { fact, hash })
        factIds.push(fact.id)
        autoConfirmed += 1
        continue
      }

      candidateIds.push(
        this.#insertCandidate(candidate, hash, 'pending', undefined, undefined, conversationId, window.nativeSessionId),
      )
      queued += 1
    }

    const contentHash = fileHash(events)
    const extractedAt = this.#at()
    this.store.withTx(() => {
      this.#repo.run(
        'upsert_watermark',
        conversationId,
        window.nativeSessionId ?? null,
        toSeq,
        contentHash,
        extractedAt,
      )
      this.store.audit('control:memory', 'memory.extract', `conversation:${conversationId}`, {
        fromSeq,
        toSeq,
        extracted: raw.length,
        autoConfirmed,
        queued,
        conflicts,
        duplicates,
        contentHash,
      })
    })

    return {
      conversationId,
      fromSeq,
      toSeq,
      extracted: raw.length,
      autoConfirmed,
      queued,
      conflicts,
      duplicates,
      factIds,
      candidateIds,
      watermarkAdvanced: true,
    }
  }

  listWatermarks(): MemoryWatermark[] {
    return this.#repo.all('list_watermarks').map((row) => this.#watermarkView(row))
  }

  /** Conversations whose archived prefix is ahead of their extraction watermark. */
  async findStaleConversations(): Promise<StaleConversation[]> {
    const transcript = this.#transcript
    if (transcript === undefined) {
      throw new MemoryError(
        'transcript_unavailable',
        'maintenance scan requires a transcript adapter',
      )
    }
    const archives = await transcript.listArchived()
    const stale: StaleConversation[] = []
    for (const entry of archives) {
      if (entry.archivedEventSeq === undefined || entry.archivedEventSeq < 0) continue
      const watermark = this.#watermark(conversationIdSchema.parse(entry.conversationId))
      const watermarkSeq = watermark?.archivedEventSeq ?? -1
      if (entry.archivedEventSeq <= watermarkSeq) continue
      stale.push({
        conversationId: entry.conversationId,
        ...(entry.nativeSessionId === undefined ? {} : { nativeSessionId: entry.nativeSessionId }),
        archivedEventSeq: entry.archivedEventSeq,
        watermarkSeq,
      })
    }
    return stale
  }

  /** Periodic backfill: extract every conversation lagging its archive. */
  async runMaintenance(): Promise<MaintenanceReport> {
    const stale = await this.findStaleConversations()
    const extracted: ExtractionReport[] = []
    const errors: Array<{ conversationId: string; message: string }> = []
    for (const item of stale) {
      try {
        extracted.push(await this.extractFromArchive({ conversationId: item.conversationId }))
      } catch (error) {
        errors.push({
          conversationId: item.conversationId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { scanned: stale.length, stale, extracted, errors }
  }

  // -------------------------------------------------------------------------
  // memory_maint flow wiring (P1 LLM extraction entry point)
  // -------------------------------------------------------------------------

  /**
   * Build the `kind=memory_maint` FlowDefinition payload. The M4 rule extractor
   * is the baseline; this definition is where LLM extraction plugs in (P1).
   */
  maintenanceDefinition(input: MaintenanceDefinitionInput): PublishFlowDefinitionInput {
    const agentDefId = agentIdSchema.parse(input.agentDefId)
    const deviceId = deviceIdSchema.parse(input.deviceId)
    const schedule = flowTriggerSchema.parse(input.schedule)
    return {
      name: input.name ?? 'Memory maintenance',
      kind: 'memory_maint',
      stepDefs: [
        {
          kind: 'llm_task',
          agentDefId,
          deviceId,
          runtime: 'dsh',
          prompt: { kind: 'literal', text: MEMORY_MAINTENANCE_PROMPT },
        },
      ],
      trigger: schedule,
    }
  }

  /** Publish the maintenance definition through the flow port. */
  publishMaintenance(input: MaintenanceDefinitionInput): FlowDefinitionDto {
    if (this.#flow === undefined) {
      throw new MemoryError('flow_unavailable', 'memory maintenance requires the flow service')
    }
    const definition = this.maintenanceDefinition(input)
    return this.#flow.publishDefinition(definition)
  }

  /**
   * Idempotent boot wiring: publish the maintenance definition once, keyed by
   * its name. Re-aligning a changed schedule is a P1 concern; M4 only ensures
   * the periodic backfill trigger exists.
   */
  ensureMaintenance(input: MaintenanceDefinitionInput): FlowDefinitionDto {
    if (this.#flow === undefined) {
      throw new MemoryError('flow_unavailable', 'memory maintenance requires the flow service')
    }
    const definition = this.maintenanceDefinition(input)
    const existing = this.#flow
      .listDefinitions()
      .find((item) => item.kind === 'memory_maint' && item.name === definition.name)
    return existing ?? this.#flow.publishDefinition(definition)
  }

  // -------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------

  #emptyReport(
    conversationId: string,
    fromSeq: number,
    toSeq: number,
    skipped: ExtractionReport['skipped'],
  ): ExtractionReport {
    return {
      conversationId,
      fromSeq,
      toSeq,
      extracted: 0,
      autoConfirmed: 0,
      queued: 0,
      conflicts: 0,
      duplicates: 0,
      factIds: [],
      candidateIds: [],
      watermarkAdvanced: false,
      skipped,
    }
  }

  /** Facts plus the conflict keys of their originating candidates. */
  #confirmedIndex(): ConfirmedFactIndex {
    const keyByFact = new Map<string, string>()
    for (const row of this.#repo.all('list_candidates')) {
      if (str(row, 'status') !== 'confirmed') continue
      const factId = nullableStr(row, 'fact_id')
      if (factId === undefined) continue
      keyByFact.set(factId, str(row, 'conflict_key'))
    }
    const byHash = new Map<string, MemoryFact>()
    const byConflictKey = new Map<string, { fact: MemoryFact; hash: string }>()
    for (const { fact } of scanFactFiles(this.store.home)) {
      if (fact.status !== 'confirmed') continue
      const hash = hashContent(fact.content)
      byHash.set(hash, fact)
      const key =
        keyByFact.get(fact.id) ??
        conflictKeyFor({
          scope: fact.scope,
          ...(fact.scopeId === undefined ? {} : { scopeId: fact.scopeId }),
          kind: fact.kind,
          content: fact.content,
        })
      byConflictKey.set(key, { fact, hash })
    }
    return { byHash, byConflictKey }
  }

  #insertCandidate(
    candidate: RawMemoryCandidate,
    contentHash: string,
    status: MemoryCandidateStatus,
    conflictFactId: string | undefined,
    factId: string | undefined,
    conversationId: string,
    nativeSessionId: string | undefined,
  ): string {
    if (!memoryScopeSchema.safeParse(candidate.scope).success) {
      throw new MemoryError('invalid_request', 'candidate has an invalid memory scope')
    }
    if (candidate.scopeId !== undefined && !memoryScopeIdSchema.safeParse(candidate.scopeId).success) {
      throw new MemoryError('invalid_request', 'candidate scopeId must be filesystem-safe')
    }
    if (candidate.content.length > 16 * 1024) {
      throw new MemoryError('invalid_request', 'candidate content exceeds 16KiB')
    }
    const id = `memcand_${globalThis.crypto.randomUUID().replaceAll('-', '')}`
    const now = this.#at()
    this.store.withTx(() => {
      this.#repo.run(
        'insert_candidate',
        id,
        conversationId,
        nativeSessionId ?? null,
        candidate.source.fromSeq ?? candidate.fromSeq,
        candidate.source.toSeq ?? candidate.toSeq,
        candidate.scope,
        candidate.scopeId ?? null,
        candidate.kind,
        candidate.content,
        contentHash,
        candidate.conflictKey,
        JSON.stringify(candidate.source),
        status,
        conflictFactId ?? null,
        factId ?? null,
        now,
        status === 'pending' || status === 'conflict' ? null : now,
        status === 'pending' || status === 'conflict' ? null : 'system',
      )
    })
    return id
  }

  #decideCandidate(
    candidateId: string,
    status: MemoryCandidateStatus,
    conflictFactId: string | undefined,
    factId: string | undefined,
    decidedBy: string,
  ): void {
    this.store.withTx(() => {
      const updated = this.#repo.run(
        'decide_candidate',
        status,
        conflictFactId ?? null,
        factId ?? null,
        this.#at(),
        decidedBy,
        candidateId,
      )
      if (Number(updated.changes) !== 1) {
        throw new MemoryError('invalid_request', 'candidate left the pending state', {
          candidateId,
        })
      }
      this.store.audit('control:memory', 'memory.candidate.decide', `memoryCandidate:${candidateId}`, {
        status,
        decidedBy,
        factId: factId ?? null,
        conflictFactId: conflictFactId ?? null,
      })
    })
  }

  async #writeFact(fact: MemoryFact): Promise<void> {
    const relPath = `${memoryScopePath(fact.scope, fact.scopeId)}/${fact.id}.json`
    await this.store.publishFile(relPath, (tmpPath) => {
      writeFileSync(tmpPath, `${JSON.stringify(fact, null, 2)}\n`)
    })
  }

  #watermark(conversationId: string): MemoryWatermark | undefined {
    const row = this.#repo.get('get_watermark', conversationId)
    return row === undefined ? undefined : this.#watermarkView(row)
  }

  #watermarkView(row: Row): MemoryWatermark {
    const nativeSessionId = nullableStr(row, 'native_session_id')
    const parsed = memoryWatermarkSchema.safeParse({
      conversationId: str(row, 'conversation_id'),
      ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
      archivedEventSeq: Number(row.archived_event_seq),
      contentHash: str(row, 'content_hash'),
      extractedAt: str(row, 'extracted_at'),
    })
    if (!parsed.success) {
      throw new MemoryError(
        'invalid_request',
        issueMessage('stored memory watermark is invalid', parsed.error.issues),
        { issues: parsed.error.issues },
      )
    }
    return parsed.data
  }

  #candidateView(row: Row): MemoryCandidateView {
    const nativeSessionId = nullableStr(row, 'native_session_id')
    const scopeId = nullableStr(row, 'scope_id')
    const fromSeq = nullableNum(row, 'from_seq')
    const toSeq = nullableNum(row, 'to_seq')
    const conflictFactId = nullableStr(row, 'conflict_fact_id')
    const factId = nullableStr(row, 'fact_id')
    const decidedAt = nullableStr(row, 'decided_at')
    const decidedBy = nullableStr(row, 'decided_by')
    const parsed = memoryCandidateSchema.safeParse({
      id: str(row, 'id'),
      conversationId: str(row, 'conversation_id'),
      ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
      ...(fromSeq === undefined ? {} : { fromSeq }),
      ...(toSeq === undefined ? {} : { toSeq }),
      scope: str(row, 'scope'),
      ...(scopeId === undefined ? {} : { scopeId }),
      kind: str(row, 'kind'),
      content: str(row, 'content'),
      contentHash: str(row, 'content_hash'),
      conflictKey: str(row, 'conflict_key'),
      source: parseJson(str(row, 'source_json'), 'candidate source'),
      status: str(row, 'status'),
      ...(conflictFactId === undefined ? {} : { conflictFactId }),
      ...(factId === undefined ? {} : { factId }),
      createdAt: str(row, 'created_at'),
      ...(decidedAt === undefined ? {} : { decidedAt }),
      ...(decidedBy === undefined ? {} : { decidedBy }),
    })
    if (!parsed.success) {
      throw new MemoryError(
        'invalid_request',
        issueMessage('stored memory candidate is invalid', parsed.error.issues),
        { issues: parsed.error.issues },
      )
    }
    return parsed.data
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }
}
