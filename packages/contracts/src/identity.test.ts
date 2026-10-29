import { describe, expect, it } from 'vitest'
import { newDeviceId, newAttemptId, newTaskId } from './ids.js'
import type { AttemptId, TaskId } from './ids.js'
import {
  asReplyToTaskId,
  correlationIdSchema,
  messageIdSchema,
  newCorrelationId,
  newMessageId,
  newRootInteractionId,
  replyToTaskIdSchema,
  requestKeySchema,
  rootInteractionIdSchema,
} from './identity.js'
import type { MessageId, ReplyToTaskId, RequestKey } from './identity.js'

const validRequestKey = {
  key: 'todo:todo_abc:dispatch:1',
  requestHash: 'a'.repeat(64),
  callerScope: 'web_user:u1',
}

describe('identifier hierarchy', () => {
  it('generates parseable opaque identifiers', () => {
    expect(messageIdSchema.safeParse(newMessageId()).success).toBe(true)
    expect(rootInteractionIdSchema.safeParse(newRootInteractionId()).success).toBe(true)
    expect(correlationIdSchema.safeParse(newCorrelationId()).success).toBe(true)
  })

  it('rejects empty opaque identifiers', () => {
    expect(messageIdSchema.safeParse('').success).toBe(false)
    expect(rootInteractionIdSchema.safeParse('').success).toBe(false)
    expect(correlationIdSchema.safeParse('').success).toBe(false)
  })

  it('replyToTaskId keeps the task prefix but is a distinct brand', () => {
    const taskId = newTaskId()
    const replyTo = asReplyToTaskId(taskId)
    expect(replyTo).toBe(taskId)
    expect(replyToTaskIdSchema.safeParse(taskId).success).toBe(true)
    expect(replyToTaskIdSchema.safeParse(newDeviceId()).success).toBe(false)
    expect(replyToTaskIdSchema.safeParse('tsk_').success).toBe(false)
  })

  it('keeps the five layers nominally separate at compile time', () => {
    const taskId = newTaskId()
    const messageId = newMessageId()

    // @ts-expect-error MessageId is not a TaskId.
    const messageAsTask: TaskId = messageId
    // @ts-expect-error a raw TaskId is not a ReplyToTaskId.
    const taskAsReply: ReplyToTaskId = taskId
    // @ts-expect-error AttemptId is not a TaskId.
    const attemptAsTask: TaskId = newAttemptId()
    // @ts-expect-error TaskId is not an AttemptId.
    const taskAsAttempt: AttemptId = taskId
    // @ts-expect-error a TaskId is not a RequestKey.
    const taskAsRequestKey: RequestKey = taskId

    // Keep the values observable for the runtime side of the test.
    expect([messageAsTask, taskAsReply, attemptAsTask, taskAsAttempt, taskAsRequestKey]).toBeDefined()
  })
})

describe('requestKey semantics', () => {
  it('accepts key + sha256 hash + callerScope', () => {
    expect(requestKeySchema.safeParse(validRequestKey).success).toBe(true)
  })

  it('requires all three semantic fields', () => {
    expect(requestKeySchema.safeParse({ key: 'k', requestHash: 'a'.repeat(64) }).success).toBe(false)
    expect(requestKeySchema.safeParse({ key: 'k', callerScope: 'web_user:u1' }).success).toBe(false)
    expect(requestKeySchema.safeParse({ requestHash: 'a'.repeat(64), callerScope: 'web_user:u1' }).success).toBe(false)
  })

  it('rejects unknown keys (strict)', () => {
    expect(
      requestKeySchema.safeParse({ ...validRequestKey, retry: true }).success,
    ).toBe(false)
  })

  it('requires a lowercase hex sha256 request hash', () => {
    expect(requestKeySchema.safeParse({ ...validRequestKey, requestHash: 'A'.repeat(64) }).success).toBe(false)
    expect(requestKeySchema.safeParse({ ...validRequestKey, requestHash: 'a'.repeat(63) }).success).toBe(false)
    expect(requestKeySchema.safeParse({ ...validRequestKey, requestHash: 'z'.repeat(64) }).success).toBe(false)
  })

  it('requires non-empty key and callerScope', () => {
    expect(requestKeySchema.safeParse({ ...validRequestKey, key: '' }).success).toBe(false)
    expect(requestKeySchema.safeParse({ ...validRequestKey, callerScope: '' }).success).toBe(false)
  })
})
