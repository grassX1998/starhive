import { describe, expect, it } from 'vitest'
import { newArtifactId, newDeviceId, newTaskId } from './ids.js'
import {
  RECEIPT_EVIDENCE_KINDS,
  RECEIPT_STOP_SOURCES,
  RESOLUTION_BY,
  canApplyReceipt,
  receiptEvidenceSchema,
  toTransitionEvidence,
  type ReceiptEvidence,
  type ReceiptEvidenceKind,
} from './receipt.js'
import {
  TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  legalTransitions,
} from './task.js'
import type { LegalTransition, TaskStatus, TerminalTaskStatus } from './task.js'

const started: ReceiptEvidence = { kind: 'started' }
const resultSucceeded: ReceiptEvidence = {
  kind: 'result',
  outcome: 'succeeded',
  artifacts: [newArtifactId()],
}
const resultFailed: ReceiptEvidence = { kind: 'result', outcome: 'failed', artifacts: [] }
const stopped: ReceiptEvidence = { kind: 'stop', source: 'llm_turn_aborted' }
const cancelBeforeExecution: ReceiptEvidence = { kind: 'cancel_before_execution' }
const uncertain: ReceiptEvidence = { kind: 'uncertainty' }
const resolvedFailed: ReceiptEvidence = {
  kind: 'resolution',
  to: 'failed',
  by: 'verification',
  rationale: 'verified from the native request log',
}

const samples: Record<ReceiptEvidenceKind, ReceiptEvidence> = {
  started,
  result: resultSucceeded,
  stop: stopped,
  cancel_before_execution: cancelBeforeExecution,
  uncertainty: uncertain,
  resolution: resolvedFailed,
}

const statusMatrix = TASK_STATUSES.flatMap((from) =>
  TASK_STATUSES.map((to) => [from, to] as const),
)

/** Every (from → to) edge this wire evidence can actually advance. */
function promotedEdges(evidence: ReceiptEvidence): string[] {
  return statusMatrix
    .filter(([from, to]) => canApplyReceipt(from, to, evidence))
    .map(([from, to]) => `${from}->${to}`)
}

/**
 * Hand-written expectation per evidence kind. This is intentionally independent
 * of `legalTransitions` so the two sources must agree.
 */
const expectedEdges: Record<ReceiptEvidenceKind, readonly string[]> = {
  started: ['queued->running'],
  result: ['running->succeeded'],
  stop: ['running->cancelled'],
  cancel_before_execution: ['queued->cancelled'],
  uncertainty: ['running->uncertain'],
  resolution: ['uncertain->failed'],
}

function wireEvidenceFor(row: LegalTransition): ReceiptEvidence {
  switch (row.evidence) {
    case 'receipt.started':
      return started
    case 'receipt.result':
      return { kind: 'result', outcome: row.to === 'failed' ? 'failed' : 'succeeded', artifacts: [] }
    case 'receipt.stop':
      return stopped
    case 'cancel.before_execution':
      return cancelBeforeExecution
    case 'uncertainty':
      return uncertain
    case 'resolution':
      return {
        kind: 'resolution',
        to: row.to as TerminalTaskStatus,
        by: 'human',
        rationale: 'reviewed by a human',
      }
  }
}

describe('receipt evidence schema', () => {
  it.each(RECEIPT_EVIDENCE_KINDS)('accepts a valid %s evidence', (kind) => {
    expect(receiptEvidenceSchema.safeParse(samples[kind]).success).toBe(true)
  })

  it('accepts a started receipt with an optional nativeSessionId', () => {
    expect(
      receiptEvidenceSchema.safeParse({ kind: 'started', nativeSessionId: 'ses_native_1' })
        .success,
    ).toBe(true)
    expect(
      receiptEvidenceSchema.safeParse({ kind: 'started', nativeSessionId: '' }).success,
    ).toBe(false)
    expect(
      receiptEvidenceSchema.safeParse({ kind: 'started', nativeSessionId: 7 }).success,
    ).toBe(false)
  })

  it('accepts both result outcomes and every stop source', () => {
    for (const outcome of ['succeeded', 'failed'] as const) {
      expect(
        receiptEvidenceSchema.safeParse({ kind: 'result', outcome, artifacts: [] }).success,
      ).toBe(true)
    }
    for (const source of RECEIPT_STOP_SOURCES) {
      expect(receiptEvidenceSchema.safeParse({ kind: 'stop', source }).success).toBe(true)
    }
  })

  it('accepts every resolution terminal/by combination', () => {
    for (const to of TERMINAL_TASK_STATUSES) {
      for (const by of RESOLUTION_BY) {
        expect(
          receiptEvidenceSchema.safeParse({ kind: 'resolution', to, by, rationale: 'checked' })
            .success,
        ).toBe(true)
      }
    }
  })

  it('rejects unknown evidence kinds', () => {
    expect(receiptEvidenceSchema.safeParse({ kind: 'succeeded' }).success).toBe(false)
    expect(receiptEvidenceSchema.safeParse({ kind: 'receipt.result' }).success).toBe(false)
    expect(receiptEvidenceSchema.safeParse({}).success).toBe(false)
  })

  it('rejects unknown keys on every variant (strict)', () => {
    const extras: Record<ReceiptEvidenceKind, Record<string, unknown>> = {
      started: { ...started, at: '2026-10-29T00:00:00.000Z' },
      result: { ...resultSucceeded, output: 'text' },
      stop: { ...stopped, exitCode: 1 },
      cancel_before_execution: { ...cancelBeforeExecution, reason: 'user' },
      uncertainty: { ...uncertain, cause: 'lease_lost' },
      resolution: { ...resolvedFailed, evidenceRefs: [] },
    }
    for (const kind of RECEIPT_EVIDENCE_KINDS) {
      expect(receiptEvidenceSchema.safeParse(extras[kind]).success).toBe(false)
    }
  })

  it('requires result outcome and artifact references', () => {
    expect(receiptEvidenceSchema.safeParse({ kind: 'result', artifacts: [] }).success).toBe(false)
    expect(
      receiptEvidenceSchema.safeParse({ kind: 'result', outcome: 'succeeded' }).success,
    ).toBe(false)
    expect(
      receiptEvidenceSchema.safeParse({
        kind: 'result',
        outcome: 'succeeded',
        artifacts: [newTaskId()],
      }).success,
    ).toBe(false)
  })

  it('rejects unknown stop sources', () => {
    expect(receiptEvidenceSchema.safeParse({ kind: 'stop', source: 'sigkill' }).success).toBe(false)
    expect(receiptEvidenceSchema.safeParse({ kind: 'stop' }).success).toBe(false)
  })

  it('resolution must target a terminal status, name a valid resolver and carry a rationale', () => {
    expect(
      receiptEvidenceSchema.safeParse({
        kind: 'resolution',
        to: 'running',
        by: 'human',
        rationale: 'checked',
      }).success,
    ).toBe(false)
    expect(
      receiptEvidenceSchema.safeParse({
        kind: 'resolution',
        to: 'failed',
        by: 'timeout',
        rationale: 'checked',
      }).success,
    ).toBe(false)
    expect(
      receiptEvidenceSchema.safeParse({ kind: 'resolution', to: 'failed', by: 'human' }).success,
    ).toBe(false)
    expect(
      receiptEvidenceSchema.safeParse({
        kind: 'resolution',
        to: 'failed',
        by: 'human',
        rationale: '',
      }).success,
    ).toBe(false)
  })

  it('rejects non-prefixed field values', () => {
    expect(
      receiptEvidenceSchema.safeParse({
        kind: 'result',
        outcome: 'succeeded',
        artifacts: [newDeviceId()],
      }).success,
    ).toBe(false)
  })
})

describe('receipt evidence ↔ transition table consistency', () => {
  it.each(RECEIPT_EVIDENCE_KINDS)(
    '%s promotes exactly the hand-written transition set',
    (kind) => {
      expect(promotedEdges(samples[kind])).toEqual([...expectedEdges[kind]])
    },
  )

  it('result outcome selects the matching running terminal', () => {
    expect(promotedEdges(resultSucceeded)).toEqual(['running->succeeded'])
    expect(promotedEdges(resultFailed)).toEqual(['running->failed'])
  })

  it('resolution reaches only the resolved terminal', () => {
    for (const to of TERMINAL_TASK_STATUSES) {
      const evidence: ReceiptEvidence = { kind: 'resolution', to, by: 'human', rationale: 'ok' }
      expect(promotedEdges(evidence)).toEqual([`uncertain->${to}`])
    }
  })

  it('every transition row is applied by its own wire evidence', () => {
    for (const row of legalTransitions) {
      expect(promotedEdges(wireEvidenceFor(row))).toContain(`${row.from}->${row.to}`)
    }
  })

  it('wire evidence kinds and transition evidence kinds are a bijection', () => {
    const transitionKinds = new Set(legalTransitions.map((row) => row.evidence))
    const mappedKinds = new Set(
      RECEIPT_EVIDENCE_KINDS.map((kind) => toTransitionEvidence(samples[kind]).kind),
    )
    expect([...mappedKinds].sort()).toEqual([...transitionKinds].sort())
  })

  it('maps every wire kind onto exactly one transition evidence kind', () => {
    const expectedMapping: Record<ReceiptEvidenceKind, string> = {
      started: 'receipt.started',
      result: 'receipt.result',
      stop: 'receipt.stop',
      cancel_before_execution: 'cancel.before_execution',
      uncertainty: 'uncertainty',
      resolution: 'resolution',
    }
    for (const kind of RECEIPT_EVIDENCE_KINDS) {
      expect(toTransitionEvidence(samples[kind]).kind).toBe(expectedMapping[kind])
    }
  })

  it('never promotes a transition from a terminal status', () => {
    for (const from of TERMINAL_TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        for (const kind of RECEIPT_EVIDENCE_KINDS) {
          expect(canApplyReceipt(from as TaskStatus, to, samples[kind])).toBe(false)
        }
      }
    }
  })
})
