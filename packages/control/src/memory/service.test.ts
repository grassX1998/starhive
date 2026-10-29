import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  conversationIdSchema,
  memoryFactSchema,
  type MemoryFact,
} from '@starhive/contracts'
import { rawRows, useTempStores } from '../core/store/test-helpers.js'
import { MemoryService } from './service.js'
import type {
  MemoryArchiveEntry,
  MemoryTranscriptEvent,
  MemoryTranscriptPort,
  MemoryTranscriptWindow,
} from './types.js'

const { tempHome, openStore } = useTempStores()
const NOW = Date.parse('2026-10-30T08:00:00.000Z')
const CONVERSATION = conversationIdSchema.parse('cnv_m4memory')

function event(seq: number, text: string): MemoryTranscriptEvent {
  return {
    seq,
    type: seq % 2 === 0 ? 'user/message' : 'assistant/message',
    time: NOW + seq,
    data: { content: [{ type: 'text', text }] },
  }
}

interface FakeArchive extends MemoryTranscriptPort {
  archivedEventSeq: number
  events: MemoryTranscriptEvent[]
  failNextRead: boolean
  readonly reads: Array<{ fromSeq: number; toSeq?: number }>
}

function fakeArchive(
  events: MemoryTranscriptEvent[],
  archivedEventSeq = events.length - 1,
): FakeArchive {
  const archive: FakeArchive = {
    archivedEventSeq,
    events,
    failNextRead: false,
    reads: [],
    listArchived(): readonly MemoryArchiveEntry[] {
      return [
        {
          conversationId: CONVERSATION,
          nativeSessionId: 'ses_m4',
          archivedEventSeq: archive.archivedEventSeq,
        },
      ]
    },
    readWindow({ fromSeq, toSeq }): MemoryTranscriptWindow {
      archive.reads.push({ fromSeq, ...(toSeq === undefined ? {} : { toSeq }) })
      if (archive.failNextRead) {
        archive.failNextRead = false
        throw new Error('simulated archive read failure')
      }
      const end = toSeq === undefined ? archive.archivedEventSeq : Math.min(toSeq, archive.archivedEventSeq)
      return {
        conversationId: CONVERSATION,
        nativeSessionId: 'ses_m4',
        archivedEventSeq: archive.archivedEventSeq,
        events: archive.events.filter((item) => item.seq >= fromSeq && item.seq <= end),
      }
    },
  }
  return archive
}

function makeService(archive: FakeArchive) {
  const home = tempHome()
  const store = openStore({ home })
  const service = new MemoryService({ store, transcript: archive, now: () => NOW })
  return { home, store, service }
}

describe('memory file authority + index rebuild', () => {
  it('writes one fact file through publishFile, reads it back and rebuilds MEMORY.md', async () => {
    const archive = fakeArchive([
      event(0, '[[memory:fact:project:prj_starhive#key=api-calendar]] API calendar swaps at 23:00 UTC+8.'),
    ])
    const { home, store, service } = makeService(archive)

    const report = await service.extractFromArchive({ conversationId: CONVERSATION })
    expect(report.autoConfirmed).toBe(1)
    expect(report.queued).toBe(0)
    expect(report.watermarkAdvanced).toBe(true)

    const facts = service.listFacts()
    expect(facts).toHaveLength(1)
    const fact = facts[0] as MemoryFact
    expect(memoryFactSchema.safeParse(fact).success).toBe(true)
    expect(fact.status).toBe('confirmed')
    expect(fact.scope).toBe('project')
    expect(fact.scopeId).toBe('prj_starhive')

    const relPath = `memory/project/prj_starhive/${fact.id}.json`
    expect(JSON.parse(readFileSync(path.join(home, relPath), 'utf8'))).toEqual(fact)
    // publishFile protocol registered the content hash.
    const registry = rawRows(store.dbPath, 'SELECT rel_path FROM file_registry WHERE rel_path = ?', relPath)
    expect(registry).toHaveLength(1)

    const entries = await service.rebuildIndex()
    expect(entries).toEqual([
      {
        path: 'memory/project/prj_starhive',
        oneLineSummary: `1 fact(s): ${fact.content}`,
        factIds: [fact.id],
      },
    ])
    const index = readFileSync(path.join(home, 'memory', 'MEMORY.md'), 'utf8')
    expect(index).toContain('# MEMORY')
    expect(index).toContain('memory/project/prj_starhive')
    expect(index).toContain(fact.id)
  })

  it('rebuilds the same index from files after the index is deleted', async () => {
    const archive = fakeArchive([
      event(0, '[[memory:fact:agent:agt_x#key=a]] agent fact A'),
      event(1, '[[memory:fact:agent:agt_x#key=b]] agent fact B'),
    ])
    const { home, service } = makeService(archive)
    await service.extractFromArchive({ conversationId: CONVERSATION })

    const first = await service.rebuildIndex()
    // Overwrite the projection with garbage; files are still authoritative.
    await service.store.publishFile('memory/MEMORY.md', (tmp) => {
      writeFileSync(tmp, 'garbage')
    })
    const second = await service.rebuildIndex()
    expect(readFileSync(path.join(home, 'memory', 'MEMORY.md'), 'utf8')).toContain(first[0]!.factIds[0])
    expect(second).toEqual(first)
  })
})

describe('extraction redaction, dedupe and conflicts', () => {
  it('redacts credential-shaped content before hashing/storing', async () => {
    const archive = fakeArchive([
      event(0, '记忆：deploy key sk-livekey1234567890 must never be stored'),
    ])
    const { home, service } = makeService(archive)
    const report = await service.extractFromArchive({ conversationId: CONVERSATION })

    expect(report.queued).toBe(1) // user-scope fact needs confirmation
    const [candidate] = service.listCandidates({ status: 'pending' })
    expect(candidate?.content).toContain('[REDACTED]')
    expect(candidate?.content).not.toContain('sk-livekey1234567890')
    await service.rebuildIndex()
    const factFile = path.join(home, 'memory', 'MEMORY.md')
    expect(readFileSync(factFile, 'utf8')).not.toContain('sk-livekey1234567890')
  })

  it('dedupes by content hash against confirmed facts (duplicate candidate, no new fact)', async () => {
    const archive = fakeArchive([
      event(0, '[[memory:fact:project:prj_starhive]] stable project fact'),
    ])
    const { service } = makeService(archive)
    await service.extractFromArchive({ conversationId: CONVERSATION })
    expect(service.listFacts()).toHaveLength(1)

    archive.events.push(event(1, '[[memory:fact:project:prj_starhive]] stable project fact'))
    archive.archivedEventSeq = 1
    const second = await service.extractFromArchive({ conversationId: CONVERSATION })

    expect(second.autoConfirmed).toBe(0)
    expect(second.duplicates).toBe(1)
    expect(service.listFacts()).toHaveLength(1)
    expect(service.listCandidates({ status: 'duplicate' })).toHaveLength(1)
  })

  it('marks a same-key different-content candidate as conflict without overwriting the fact', async () => {
    const archive = fakeArchive([
      event(0, '[[memory:fact:project:prj_starhive#key=api-calendar]] API calendar swaps at 23:00.'),
    ])
    const { home, service } = makeService(archive)
    await service.extractFromArchive({ conversationId: CONVERSATION })
    const original = service.listFacts()[0] as MemoryFact
    const originalFile = readFileSync(
      path.join(home, 'memory', 'project', 'prj_starhive', `${original.id}.json`),
      'utf8',
    )

    archive.events.push(
      event(1, '[[memory:fact:project:prj_starhive#key=api-calendar]] API calendar swaps at 00:00.'),
    )
    archive.archivedEventSeq = 1
    const report = await service.extractFromArchive({ conversationId: CONVERSATION })

    expect(report.conflicts).toBe(1)
    expect(report.autoConfirmed).toBe(0)
    expect(service.listFacts()).toHaveLength(1)
    const conflict = service.listCandidates({ status: 'conflict' })[0]
    expect(conflict?.conflictFactId).toBe(original.id)
    expect(
      readFileSync(path.join(home, 'memory', 'project', 'prj_starhive', `${original.id}.json`), 'utf8'),
    ).toBe(originalFile)
    await expect(service.confirmCandidate(conflict!.id)).rejects.toMatchObject({
      code: 'candidate_conflict',
    })
  })

  it('supersedes a fact through the revision chain and rebuilds the index', async () => {
    const archive = fakeArchive([
      event(0, '[[memory:fact:project:prj_starhive#key=api-calendar]] old content'),
    ])
    const { service } = makeService(archive)
    await service.extractFromArchive({ conversationId: CONVERSATION })
    const old = service.listFacts()[0] as MemoryFact

    const { previous, next } = await service.supersedeFact(old.id, { content: 'new content' })
    expect(previous.status).toBe('superseded')
    expect(next.status).toBe('confirmed')
    expect(next.supersedesId).toBe(old.id)
    expect(service.getFact(old.id)?.status).toBe('superseded')
    const entries = await service.rebuildIndex()
    expect(entries[0]?.factIds).toEqual([next.id])
  })
})

describe('candidate grading and confirmation queue', () => {
  it('auto-confirms project facts but queues user preferences and user facts', async () => {
    const archive = fakeArchive([
      event(0, '[[memory:fact:project:prj_starhive#key=a]] project fact'),
      event(1, '偏好：prefers terse replies'),
      event(2, '[[memory:fact:user]] user fact'),
    ])
    const { home, service } = makeService(archive)
    const report = await service.extractFromArchive({ conversationId: CONVERSATION })

    expect(report.autoConfirmed).toBe(1)
    expect(report.queued).toBe(2)
    expect(service.listFacts()).toHaveLength(1)
    const pending = service.listCandidates({ status: 'pending' })
    expect(pending).toHaveLength(2)
    expect(pending.map((item) => item.kind).sort()).toEqual(['fact', 'preference'])

    const confirmed = await service.confirmCandidate(pending[0]!.id)
    expect(confirmed.status).toBe('confirmed')
    expect(service.listFacts()).toHaveLength(2)
    const index = readFileSync(path.join(home, 'memory', 'MEMORY.md'), 'utf8')
    expect(index).toContain('memory/user')
    expect(
      service.listCandidates({ status: 'confirmed' }).some((item) => item.factId === confirmed.id),
    ).toBe(true)

    const rejected = service.rejectCandidate(pending[1]!.id)
    expect(rejected.status).toBe('rejected')
  })
})

describe('watermark discipline', () => {
  it('advances only after a successful extraction and re-scans a failed window', async () => {
    const archive = fakeArchive([
      event(0, '[[memory:fact:project:prj_starhive#key=a]] first fact'),
      event(1, '[[memory:fact:project:prj_starhive#key=b]] second fact'),
    ], 1)
    const { service } = makeService(archive)

    archive.failNextRead = true
    await expect(
      service.extractFromArchive({ conversationId: CONVERSATION }),
    ).rejects.toThrow('simulated archive read failure')
    expect(service.listWatermarks()).toHaveLength(0)
    expect(service.listFacts()).toHaveLength(0)

    const first = await service.extractFromArchive({ conversationId: CONVERSATION })
    expect(first.toSeq).toBe(1)
    expect(service.listWatermarks()[0]?.archivedEventSeq).toBe(1)

    archive.events.push(event(2, '[[memory:fact:project:prj_starhive#key=c]] third fact'))
    archive.events.push(event(3, '[[memory:fact:project:prj_starhive#key=d]] fourth fact'))
    archive.archivedEventSeq = 3

    archive.failNextRead = true
    await expect(
      service.extractFromArchive({ conversationId: CONVERSATION }),
    ).rejects.toThrow('simulated archive read failure')
    // Failed window did not move the watermark; seq 2..3 are re-scanned.
    expect(service.listWatermarks()[0]?.archivedEventSeq).toBe(1)

    const retried = await service.extractFromArchive({ conversationId: CONVERSATION })
    expect(retried.fromSeq).toBe(2)
    expect(retried.toSeq).toBe(3)
    expect(service.listWatermarks()[0]?.archivedEventSeq).toBe(3)
    expect(service.listFacts()).toHaveLength(4)
  })

  it('never moves a watermark backwards', async () => {
    const archive = fakeArchive([
      event(0, '[[memory:fact:project:prj_starhive#key=a]] fact'),
      event(1, '[[memory:fact:project:prj_starhive#key=b]] another fact'),
    ], 1)
    const { service } = makeService(archive)
    await service.extractFromArchive({ conversationId: CONVERSATION })
    expect(service.listWatermarks()[0]?.archivedEventSeq).toBe(1)

    archive.archivedEventSeq = 0
    await expect(
      service.extractFromArchive({ conversationId: CONVERSATION }),
    ).rejects.toMatchObject({ code: 'watermark_regression' })
    expect(service.listWatermarks()[0]?.archivedEventSeq).toBe(1)
  })
})

describe('maintenance scan and memory_maint flow wiring', () => {
  it('finds conversations behind their archive and backfills them', async () => {
    const archive = fakeArchive([
      event(0, '[[memory:fact:project:prj_starhive#key=a]] fact A'),
      event(1, '[[memory:fact:project:prj_starhive#key=b]] fact B'),
    ], 1)
    const { service } = makeService(archive)

    const stale = await service.findStaleConversations()
    expect(stale).toEqual([
      {
        conversationId: CONVERSATION,
        nativeSessionId: 'ses_m4',
        archivedEventSeq: 1,
        watermarkSeq: -1,
      },
    ])
    const report = await service.runMaintenance()
    expect(report.extracted).toHaveLength(1)
    expect(report.errors).toEqual([])
    expect(await service.findStaleConversations()).toEqual([])
  })

  it('builds and publishes a kind=memory_maint LLM extraction definition', () => {
    const published: unknown[] = []
    const flow = {
      publishDefinition(input: unknown) {
        published.push(input)
        return { ...(input as object), id: 'flw_maint', version: 'v1', createdAt: '2026-10-30T08:00:00.000Z' }
      },
      listDefinitions() {
        return []
      },
    }
    const home = tempHome()
    const store = openStore({ home })
    const service = new MemoryService({ store, flow: flow as never, now: () => NOW })
    const schedule = { kind: 'interval' as const, intervalMs: 86_400_000, catchUp: 'skip' as const }
    const definition = service.publishMaintenance({
      agentDefId: 'agt_expert',
      deviceId: 'dev_control',
      schedule,
    })

    expect(definition.kind).toBe('memory_maint')
    expect(definition.trigger).toEqual(schedule)
    expect(definition.stepDefs[0]?.kind).toBe('llm_task')
    expect(published).toHaveLength(1)
  })

  it('reports transcript_unavailable without an adapter', async () => {
    const home = tempHome()
    const store = openStore({ home })
    const service = new MemoryService({ store, now: () => NOW })
    await expect(
      service.extractFromArchive({ conversationId: CONVERSATION }),
    ).rejects.toMatchObject({ code: 'transcript_unavailable' })
  })
})

describe('fact source pointers', () => {
  it('keeps the conversation event range on every extracted fact', async () => {
    const archive = fakeArchive([
      event(0, 'no marker here'),
      event(1, '[[memory:fact:project:prj_starhive#key=a]] pointer fact'),
    ])
    const { service } = makeService(archive)
    await service.extractFromArchive({ conversationId: CONVERSATION })
    const fact = service.listFacts()[0] as MemoryFact
    expect(fact.source).toMatchObject({
      kind: 'conversation',
      conversationId: CONVERSATION,
      fromSeq: 1,
      toSeq: 1,
    })
  })
})
