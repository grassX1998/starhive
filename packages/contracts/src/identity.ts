/**
 * Identifier hierarchy (plan §5): five concepts that must never be conflated.
 *
 * - `RequestKey`      — acceptance idempotency (retries return the original Task).
 * - `TaskId`/`AttemptId` — execution and lease/fencing (both live in ids.ts).
 * - `MessageId`       — transport dedupe; the envelope field of the same name.
 * - `RootInteractionId` — cross-Task causal chain root.
 * - `ReplyToTaskId`   — reply relation; deliberately distinct from `TaskId`.
 *
 * The brands below are nominal: assigning a plain `TaskId` to a `ReplyToTaskId`
 * (or a `MessageId` to a `TaskId`) is a compile-time error.
 *
 * @module @starhive/contracts/identity
 */
import { z } from 'zod'
import { ID_PREFIXES } from './ids.js'
import type { TaskId } from './ids.js'

/** Transport-level idempotency key. Same value appears in `Envelope.messageId`. */
export const messageIdSchema = z.string().min(1).brand<'MessageId'>()
export type MessageId = z.infer<typeof messageIdSchema>

/** Root of a cross-Task causal chain (derived by control, never by a model). */
export const rootInteractionIdSchema = z.string().min(1).brand<'RootInteractionId'>()
export type RootInteractionId = z.infer<typeof rootInteractionIdSchema>

/** Logical lifecycle grouping for one Task's messages. */
export const correlationIdSchema = z.string().min(1).brand<'CorrelationId'>()
export type CorrelationId = z.infer<typeof correlationIdSchema>

/** A reply points at the Task it answers, but carries its own brand. */
export const replyToTaskIdSchema = z
  .string()
  .startsWith(ID_PREFIXES.task)
  .min(ID_PREFIXES.task.length + 1)
  .brand<'ReplyToTaskId'>()
export type ReplyToTaskId = z.infer<typeof replyToTaskIdSchema>

/**
 * Acceptance idempotency record.
 *
 * `key` is caller-supplied, `requestHash` pins the normalized request body so a
 * reused key with a different body can be rejected, and `callerScope` prevents
 * one principal from reusing another principal's key. Retrying the same tuple
 * returns the original Task; it must not create a second execution.
 */
export const requestKeySchema = z
  .object({
    key: z.string().min(1),
    requestHash: z.string().regex(/^[0-9a-f]{64}$/, 'expected lowercase SHA-256 hex'),
    callerScope: z.string().min(1),
  })
  .strict()
  .brand<'RequestKey'>()
export type RequestKey = z.infer<typeof requestKeySchema>

function randomOpaqueId(): string {
  return globalThis.crypto.randomUUID()
}

export function newMessageId(): MessageId {
  return messageIdSchema.parse(randomOpaqueId())
}
export function newRootInteractionId(): RootInteractionId {
  return rootInteractionIdSchema.parse(randomOpaqueId())
}
export function newCorrelationId(): CorrelationId {
  return correlationIdSchema.parse(randomOpaqueId())
}

/** Explicit, checked conversion from a Task identity to a reply relation. */
export function asReplyToTaskId(taskId: TaskId): ReplyToTaskId {
  return replyToTaskIdSchema.parse(taskId)
}
