/**
 * Stream projection payloads: `event.batch` and `sync.reconcile` (docs/21 §4.2).
 *
 * A stream is scoped to one native session (`streamId`), so cursors are opaque
 * per-stream values. Reconcile is a request/response pair over the same envelope
 * type: the request asks for missing ranges, the response returns projected
 * events plus the next cursor per stream. A response whose `gaps` is present
 * (always non-empty when present) means the source could not be re-read, and the
 * projection must mark the hole explicitly instead of silently splicing.
 *
 * @module @starhive/contracts/event
 */
import { z } from 'zod'

/**
 * Opaque, per-stream cursor. Deliberately branded so a cursor cannot be passed
 * where an event sequence number is expected; the internal encoding stays a
 * storage detail.
 */
export const streamCursorSchema = z.string().min(1).brand<'StreamCursor'>()
export type StreamCursor = z.infer<typeof streamCursorSchema>

/** One projected event, already rendered for consumers (no raw native frame). */
export const projectedEventSchema = z
  .object({
    /** One stream per native session (docs/21 §4.2). */
    streamId: z.string().min(1),
    /** Session generation; a reconnect/reset starts a new epoch. */
    epoch: z.number().int().nonnegative(),
    seq: z.number().int().nonnegative(),
    type: z.string().min(1),
    occurredAt: z.string().datetime(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict()
export type ProjectedEvent = z.infer<typeof projectedEventSchema>

/** `event.batch` payload: a page of projected events plus the next page cursor. */
export const eventBatchPayloadSchema = z
  .object({
    events: z.array(projectedEventSchema).min(1),
    nextCursor: streamCursorSchema.optional(),
  })
  .strict()
export type EventBatchPayload = z.infer<typeof eventBatchPayloadSchema>

/** Backward-compatible export name for the `event.batch` payload schema. */
export const eventsPayloadSchema = eventBatchPayloadSchema
/** Backward-compatible export name for the `event.batch` payload type. */
export type EventsPayload = EventBatchPayload

/** One stream to backfill from its last durable contiguous sequence. */
export const reconcileStreamRequestSchema = z
  .object({
    streamId: z.string().min(1),
    fromSeq: z.number().int().nonnegative(),
  })
  .strict()
export type ReconcileStreamRequest = z.infer<typeof reconcileStreamRequestSchema>

/** `sync.reconcile` request: ask the peer to re-read these ranges. */
export const reconcileRequestPayloadSchema = z
  .object({
    streams: z.array(reconcileStreamRequestSchema).min(1),
    maxEvents: z.number().int().positive(),
  })
  .strict()
export type ReconcileRequestPayload = z.infer<typeof reconcileRequestPayloadSchema>

/** Cursor to resume one stream from after this reconcile response. */
export const reconcileStreamCursorSchema = z
  .object({
    streamId: z.string().min(1),
    cursor: streamCursorSchema,
  })
  .strict()
export type ReconcileStreamCursor = z.infer<typeof reconcileStreamCursorSchema>

/**
 * Explicit hole in a stream. Present in a response only when the source could
 * not be re-read; `gaps: []` is normalized to "absent" instead.
 */
export const eventGapSchema = z
  .object({
    streamId: z.string().min(1),
    fromSeq: z.number().int().nonnegative(),
    toSeq: z.number().int().nonnegative(),
    reason: z.string().min(1).optional(),
  })
  .strict()
export type EventGap = z.infer<typeof eventGapSchema>

/** `sync.reconcile` response: backfilled events, cursors, and explicit gaps. */
export const reconcileResponsePayloadSchema = z
  .object({
    events: z.array(projectedEventSchema),
    nextCursors: z.array(reconcileStreamCursorSchema),
    gaps: z.array(eventGapSchema).min(1).optional(),
  })
  .strict()
export type ReconcileResponsePayload = z.infer<typeof reconcileResponsePayloadSchema>

/**
 * `sync.reconcile` payload. Request and response are distinguished structurally:
 * a request carries `streams`/`maxEvents`, a response carries
 * `events`/`nextCursors` (and optionally `gaps`).
 */
export const reconcilePayloadSchema = z.union([
  reconcileRequestPayloadSchema,
  reconcileResponsePayloadSchema,
])
export type ReconcilePayload = z.infer<typeof reconcilePayloadSchema>

/** True when a reconcile response must be rendered with an explicit gap marker. */
export function hasExplicitGaps(payload: ReconcileResponsePayload): boolean {
  return payload.gaps !== undefined && payload.gaps.length > 0
}
