import { describe, expect, it } from 'vitest'
import {
  memoryCandidateSchema,
  memoryFactSchema,
  memoryIndexEntrySchema,
  memoryScopePath,
  memoryWatermarkSchema,
} from './memory.js'

const NOW = '2026-10-30T08:00:00.000Z'
const HASH = 'a'.repeat(64)

function fact(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mem_01J00000000000000000000000',
    scope: 'project',
    scopeId: 'prj_starhive',
    kind: 'fact',
    content: 'review outputs one Todo per target and window',
    source: { kind: 'conversation', conversationId: 'cnv_x', fromSeq: 1, toSeq: 5 },
    status: 'confirmed',
    createdAt: NOW,
    confirmedAt: NOW,
    ...overrides,
  }
}

describe('memoryFactSchema', () => {
  it('accepts a scoped confirmed fact', () => {
    const parsed = memoryFactSchema.parse(fact())
    expect(parsed.scope).toBe('project')
    expect(parsed.scopeId).toBe('prj_starhive')
  })

  it('accepts a user fact without scopeId and a candidate without confirmedAt', () => {
    expect(
      memoryFactSchema.safeParse(
        fact({
          scope: 'user',
          scopeId: undefined,
          status: 'candidate',
          confirmedAt: undefined,
        }),
      ).success,
    ).toBe(true)
  })

  it('rejects a scoped fact without scopeId', () => {
    const result = memoryFactSchema.safeParse(fact({ scopeId: undefined }))
    expect(result.success).toBe(false)
  })

  it('rejects a user fact that carries scopeId', () => {
    expect(
      memoryFactSchema.safeParse(fact({ scope: 'user', scopeId: 'prj_x' })).success,
    ).toBe(false)
  })

  it('requires confirmedAt for non-candidate rows', () => {
    expect(
      memoryFactSchema.safeParse(fact({ status: 'superseded', confirmedAt: undefined }))
        .success,
    ).toBe(false)
  })

  it('requires a conversation id for conversation sources', () => {
    expect(
      memoryFactSchema.safeParse(fact({ source: { kind: 'conversation' } })).success,
    ).toBe(false)
  })

  it('rejects unsafe scope ids', () => {
    expect(memoryFactSchema.safeParse(fact({ scopeId: '../escape' })).success).toBe(false)
  })
})

describe('memoryIndexEntrySchema', () => {
  it('accepts a rebuildable index row', () => {
    const entry = memoryIndexEntrySchema.parse({
      path: 'memory/project/prj_starhive',
      oneLineSummary: '1 fact(s): review dedupe',
      factIds: [fact().id],
    })
    expect(entry.factIds).toHaveLength(1)
  })

  it('rejects an empty path', () => {
    expect(
      memoryIndexEntrySchema.safeParse({
        path: '',
        oneLineSummary: 'x',
        factIds: [],
      }).success,
    ).toBe(false)
  })
})

describe('candidate and watermark DTOs', () => {
  it('accepts a pending candidate and rejects a missing scoped scopeId', () => {
    const candidate = {
      id: 'memcand_1',
      conversationId: 'cnv_x',
      fromSeq: 1,
      toSeq: 2,
      scope: 'project',
      scopeId: 'prj_starhive',
      kind: 'fact',
      content: 'a',
      contentHash: HASH,
      conflictKey: 'k',
      source: { kind: 'conversation', conversationId: 'cnv_x', fromSeq: 1, toSeq: 2 },
      status: 'pending',
      createdAt: NOW,
    }
    expect(memoryCandidateSchema.safeParse(candidate).success).toBe(true)
    expect(
      memoryCandidateSchema.safeParse({ ...candidate, scopeId: undefined }).success,
    ).toBe(false)
  })

  it('validates watermark hash and sequence', () => {
    expect(
      memoryWatermarkSchema.safeParse({
        conversationId: 'cnv_x',
        archivedEventSeq: 9,
        contentHash: HASH,
        extractedAt: NOW,
      }).success,
    ).toBe(true)
    expect(
      memoryWatermarkSchema.safeParse({
        conversationId: 'cnv_x',
        archivedEventSeq: -1,
        contentHash: HASH,
        extractedAt: NOW,
      }).success,
    ).toBe(false)
  })

  it('derives one scope directory per scope', () => {
    expect(memoryScopePath('user')).toBe('memory/user')
    expect(memoryScopePath('shared')).toBe('memory/shared')
    expect(memoryScopePath('scenario', 'scn_work')).toBe('memory/scenario/scn_work')
    expect(memoryScopePath('agent', 'agt_x')).toBe('memory/agent/agt_x')
  })
})
