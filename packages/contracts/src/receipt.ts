/**
 * `task.receipt` evidence (docs/21 §4.2, §4.3).
 *
 * The wire shape is deliberately richer than {@link TransitionEvidence}: node
 * reports *why* a stop happened and which artifacts a result produced, while the
 * state machine only needs the evidence class. {@link toTransitionEvidence} is
 * the single explicit bridge between the two; `receipt.test.ts` pins that bridge
 * against `legalTransitions` so the wire union and the transition table cannot
 * drift apart.
 *
 * @module @starhive/contracts/receipt
 */
import { z } from 'zod'
import { artifactIdSchema } from './ids.js'
import { TERMINAL_TASK_STATUSES, canTransition } from './task.js'
import type { TaskStatus, TransitionEvidence } from './task.js'

/** Evidence classes a receipt may carry, one per state-machine evidence kind. */
export const RECEIPT_EVIDENCE_KINDS = [
  'started',
  'result',
  'stop',
  'cancel_before_execution',
  'uncertainty',
  'resolution',
] as const
export type ReceiptEvidenceKind = (typeof RECEIPT_EVIDENCE_KINDS)[number]

/** Why a running execution stopped (docs/21 §4.3 stop evidence). */
export const RECEIPT_STOP_SOURCES = ['llm_turn_aborted', 'process_exit'] as const
export type ReceiptStopSource = (typeof RECEIPT_STOP_SOURCES)[number]

/** Who may resolve an `uncertain` Task; timeout inference is not allowed. */
export const RESOLUTION_BY = ['human', 'verification'] as const
export type ResolutionBy = (typeof RESOLUTION_BY)[number]

const startedEvidenceSchema = z
  .object({
    kind: z.literal('started'),
    /**
     * dsh mode: the native session created/resumed for this attempt. Optional
     * because command execution has no session and a failed session setup still
     * reports `started` before its failed result.
     */
    nativeSessionId: z.string().min(1).optional(),
  })
  .strict()

const resultEvidenceSchema = z
  .object({
    kind: z.literal('result'),
    /** llm: turn end; command: supervised exit code. */
    outcome: z.enum(['succeeded', 'failed']),
    artifacts: z.array(artifactIdSchema),
  })
  .strict()

const stopEvidenceSchema = z
  .object({
    kind: z.literal('stop'),
    source: z.enum(RECEIPT_STOP_SOURCES),
  })
  .strict()

const cancelBeforeExecutionEvidenceSchema = z
  .object({
    kind: z.literal('cancel_before_execution'),
  })
  .strict()

const uncertaintyEvidenceSchema = z
  .object({
    kind: z.literal('uncertainty'),
  })
  .strict()

const resolutionEvidenceSchema = z
  .object({
    kind: z.literal('resolution'),
    to: z.enum(TERMINAL_TASK_STATUSES),
    by: z.enum(RESOLUTION_BY),
    /** Human/verification rationale; recorded, never inferred from a timeout. */
    rationale: z.string().min(1),
  })
  .strict()

/**
 * Discriminated wire evidence. `kind` values are the receipt-side names; the
 * dotted/runtime names stay in `task.ts`.
 */
export const receiptEvidenceSchema = z.discriminatedUnion('kind', [
  startedEvidenceSchema,
  resultEvidenceSchema,
  stopEvidenceSchema,
  cancelBeforeExecutionEvidenceSchema,
  uncertaintyEvidenceSchema,
  resolutionEvidenceSchema,
])
export type ReceiptEvidence = z.infer<typeof receiptEvidenceSchema>

/** Map one wire evidence value onto the state machine's evidence vocabulary. */
export function toTransitionEvidence(evidence: ReceiptEvidence): TransitionEvidence {
  switch (evidence.kind) {
    case 'started':
      return { kind: 'receipt.started' }
    case 'result':
      return { kind: 'receipt.result', outcome: evidence.outcome }
    case 'stop':
      return { kind: 'receipt.stop' }
    case 'cancel_before_execution':
      return { kind: 'cancel.before_execution' }
    case 'uncertainty':
      return { kind: 'uncertainty' }
    case 'resolution':
      return { kind: 'resolution', to: evidence.to, by: evidence.by }
  }
}

/** Guard applying a wire receipt directly to the Task transition table. */
export function canApplyReceipt(
  from: TaskStatus,
  to: TaskStatus,
  evidence: ReceiptEvidence,
): boolean {
  return canTransition(from, to, toTransitionEvidence(evidence))
}
