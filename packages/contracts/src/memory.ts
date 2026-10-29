/**
 * Memory domain contracts (docs/21 §3, §4.6; docs/11 §4.14; docs/16 §1).
 *
 * Hard invariants carried by these schemas:
 * - Files are authoritative: one fact per file, the fact file content is
 *   exactly a `MemoryFact` JSON document;
 * - `MEMORY.md` is a rebuildable index (`MemoryIndexEntry` rows);
 * - extraction produces candidates first; only `confirmed` facts enter the
 *   index (P10, docs/16 §1.5);
 * - watermarks are `archivedEventSeq + content hash` and only advance after a
 *   successful extraction (docs/21 §4.6, docs/16 §1.8).
 *
 * @module @starhive/contracts/memory
 */
import { z } from 'zod'
import {
  artifactIdSchema,
  conversationIdSchema,
  memoryIdSchema,
} from './ids.js'

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

/** Five scopes (docs/16 §1.3). `shared` is the authorised cross-scope bucket. */
export const MEMORY_SCOPES = ['user', 'scenario', 'project', 'agent', 'shared'] as const
export type MemoryScope = (typeof MEMORY_SCOPES)[number]
export const memoryScopeSchema = z.enum(MEMORY_SCOPES)

/** Fact categories; `fact` is the only one that can auto-confirm (docs/16). */
export const MEMORY_KINDS = ['fact', 'preference', 'rule', 'behavior_constraint'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]
export const memoryKindSchema = z.enum(MEMORY_KINDS)

export const MEMORY_FACT_STATUSES = ['candidate', 'confirmed', 'superseded'] as const
export type MemoryFactStatus = (typeof MEMORY_FACT_STATUSES)[number]
export const memoryFactStatusSchema = z.enum(MEMORY_FACT_STATUSES)

export const MEMORY_CANDIDATE_STATUSES = [
  'pending',
  'confirmed',
  'rejected',
  'conflict',
  'duplicate',
] as const
export type MemoryCandidateStatus = (typeof MEMORY_CANDIDATE_STATUSES)[number]
export const memoryCandidateStatusSchema = z.enum(MEMORY_CANDIDATE_STATUSES)

/** `scopeId` becomes a directory component; keep it filesystem-safe. */
export const memoryScopeIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._-]+$/, 'scopeId must be filesystem-safe')

// ---------------------------------------------------------------------------
// Source references / facts
// ---------------------------------------------------------------------------

/**
 * Pointer to where a fact came from. Full content is never copied into the
 * fact: source refs are the traceability mechanism (docs/16 §1.4).
 */
export const memorySourceRefSchema = z
  .object({
    kind: z.enum(['conversation', 'artifact', 'manual']),
    conversationId: conversationIdSchema.optional(),
    nativeSessionId: z.string().min(1).optional(),
    /** Inclusive event range in the native session. */
    fromSeq: z.number().int().nonnegative().optional(),
    toSeq: z.number().int().nonnegative().optional(),
    artifactId: artifactIdSchema.optional(),
    /** Free-form locator for manual/agent-produced facts. */
    ref: z.string().min(1).max(2048).optional(),
  })
  .strict()
  .superRefine((source, ctx) => {
    if (source.kind === 'conversation' && source.conversationId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['conversationId'],
        message: 'conversation sources require conversationId',
      })
    }
    if (source.kind === 'artifact' && source.artifactId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['artifactId'],
        message: 'artifact sources require artifactId',
      })
    }
  })
export type MemorySourceRef = z.infer<typeof memorySourceRefSchema>

/**
 * One authoritative fact. The `mem_` fact file content is exactly this object.
 *
 * Scoped facts (`scenario`/`project`/`agent`) require `scopeId`; `user` and
 * `shared` must not carry one. `supersedesId` keeps the revision chain (B4)
 * without rewriting the old fact.
 */
export const memoryFactSchema = z
  .object({
    id: memoryIdSchema,
    scope: memoryScopeSchema,
    scopeId: memoryScopeIdSchema.optional(),
    kind: memoryKindSchema,
    content: z.string().min(1).max(16 * 1024),
    source: memorySourceRefSchema,
    status: memoryFactStatusSchema,
    createdAt: z.string().datetime(),
    confirmedAt: z.string().datetime().optional(),
    /** New fact points at the fact it replaces (old row becomes `superseded`). */
    supersedesId: memoryIdSchema.optional(),
  })
  .strict()
  .superRefine((fact, ctx) => {
    const scoped =
      fact.scope === 'scenario' || fact.scope === 'project' || fact.scope === 'agent'
    if (scoped && fact.scopeId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scopeId'],
        message: `scope "${fact.scope}" requires scopeId`,
      })
    }
    if (!scoped && fact.scopeId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scopeId'],
        message: `scope "${fact.scope}" must not carry scopeId`,
      })
    }
    if (fact.status !== 'candidate' && fact.confirmedAt === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['confirmedAt'],
        message: 'confirmed/superseded facts require confirmedAt',
      })
    }
  })
export type MemoryFact = z.infer<typeof memoryFactSchema>

/** One rebuildable `MEMORY.md` row: a scope directory + its confirmed facts. */
export const memoryIndexEntrySchema = z
  .object({
    /** Path relative to STARHIVE_HOME, e.g. `memory/project/prj_x`. */
    path: z.string().min(1),
    oneLineSummary: z.string().min(1),
    factIds: z.array(memoryIdSchema),
  })
  .strict()
export type MemoryIndexEntry = z.infer<typeof memoryIndexEntrySchema>

// ---------------------------------------------------------------------------
// Candidate queue (dedicated queue, not Todo: avoids INV-2 semantic mixing)
// ---------------------------------------------------------------------------

/**
 * One extracted candidate. A candidate never enters the index and never
 * overwrites a confirmed fact; conflicts are recorded as data for a human.
 */
export const memoryCandidateSchema = z
  .object({
    id: z.string().min(1),
    conversationId: conversationIdSchema,
    nativeSessionId: z.string().min(1).optional(),
    fromSeq: z.number().int().nonnegative().optional(),
    toSeq: z.number().int().nonnegative().optional(),
    scope: memoryScopeSchema,
    scopeId: memoryScopeIdSchema.optional(),
    kind: memoryKindSchema,
    content: z.string().min(1).max(16 * 1024),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    conflictKey: z.string().min(1),
    source: memorySourceRefSchema,
    status: memoryCandidateStatusSchema,
    conflictFactId: memoryIdSchema.optional(),
    factId: memoryIdSchema.optional(),
    createdAt: z.string().datetime(),
    decidedAt: z.string().datetime().optional(),
    decidedBy: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((candidate, ctx) => {
    const scoped =
      candidate.scope === 'scenario' ||
      candidate.scope === 'project' ||
      candidate.scope === 'agent'
    if (scoped && candidate.scopeId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scopeId'],
        message: `scope "${candidate.scope}" requires scopeId`,
      })
    }
    if (!scoped && candidate.scopeId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scopeId'],
        message: `scope "${candidate.scope}" must not carry scopeId`,
      })
    }
  })
export type MemoryCandidate = z.infer<typeof memoryCandidateSchema>

// ---------------------------------------------------------------------------
// Watermarks
// ---------------------------------------------------------------------------

/**
 * Per-conversation extraction watermark. `archivedEventSeq` is the last
 * *successfully extracted* archived event; `contentHash` pins the exact prefix.
 * It is never derived from DSH's in-process `stat().revision` (docs/16 §1.8).
 */
export const memoryWatermarkSchema = z
  .object({
    conversationId: conversationIdSchema,
    nativeSessionId: z.string().min(1).optional(),
    archivedEventSeq: z.number().int().nonnegative(),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    extractedAt: z.string().datetime(),
  })
  .strict()
export type MemoryWatermark = z.infer<typeof memoryWatermarkSchema>

/** Directory (relative to STARHIVE_HOME) owning one fact scope. */
export function memoryScopePath(scope: MemoryScope, scopeId?: string): string {
  switch (scope) {
    case 'user':
      return 'memory/user'
    case 'shared':
      return 'memory/shared'
    case 'scenario':
      return `memory/scenario/${scopeId ?? '_unknown'}`
    case 'project':
      return `memory/project/${scopeId ?? '_unknown'}`
    case 'agent':
      return `memory/agent/${scopeId ?? '_unknown'}`
  }
}
