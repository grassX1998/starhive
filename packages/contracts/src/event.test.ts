import { describe, expect, it } from 'vitest'
import {
  eventBatchPayloadSchema,
  eventGapSchema,
  hasExplicitGaps,
  projectedEventSchema,
  reconcilePayloadSchema,
  reconcileRequestPayloadSchema,
  reconcileResponsePayloadSchema,
  streamCursorSchema,
  type ReconcileResponsePayload,
} from './event.js'

const occurredAt = '2026-10-29T00:00:00.000Z'

function makeEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    streamId: 'sess_native_1',
    epoch: 1,
    seq: 1,
    type: 'turn/start',
    occurredAt,
    data: {},
    ...overrides,
  }
}

function makeResponse(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    events: [makeEvent()],
    nextCursors: [{ streamId: 'sess_native_1', cursor: 'cursor:1' }],
    ...overrides,
  }
}

describe('projected events', () => {
  it('accepts a projected event', () => {
    expect(projectedEventSchema.safeParse(makeEvent()).success).toBe(true)
  })

  it('requires every projection field', () => {
    for (const field of ['streamId', 'epoch', 'seq', 'type', 'occurredAt', 'data']) {
      const event = makeEvent()
      delete event[field]
      expect(projectedEventSchema.safeParse(event).success).toBe(false)
    }
  })

  it('rejects unknown keys (strict)', () => {
    expect(projectedEventSchema.safeParse(makeEvent({ payload: {} })).success).toBe(false)
  })

  it('rejects empty stream/type and non-ISO occurredAt', () => {
    expect(projectedEventSchema.safeParse(makeEvent({ streamId: '' })).success).toBe(false)
    expect(projectedEventSchema.safeParse(makeEvent({ type: '' })).success).toBe(false)
    expect(projectedEventSchema.safeParse(makeEvent({ occurredAt: 'yesterday' })).success).toBe(false)
  })

  it('epoch and seq are non-negative integers', () => {
    for (const field of ['epoch', 'seq']) {
      expect(projectedEventSchema.safeParse(makeEvent({ [field]: -1 })).success).toBe(false)
      expect(projectedEventSchema.safeParse(makeEvent({ [field]: 1.5 })).success).toBe(false)
    }
  })
})

describe('event.batch payload', () => {
  it('accepts a batch with an opaque next cursor', () => {
    const payload = {
      events: [makeEvent(), makeEvent({ seq: 2, type: 'turn/end' })],
      nextCursor: 'opaque-cursor',
    }
    expect(eventBatchPayloadSchema.safeParse(payload).success).toBe(true)
  })

  it('accepts a final batch without a cursor', () => {
    expect(eventBatchPayloadSchema.safeParse({ events: [makeEvent()] }).success).toBe(true)
  })

  it('requires at least one event and a non-empty cursor when present', () => {
    expect(eventBatchPayloadSchema.safeParse({ events: [] }).success).toBe(false)
    expect(
      eventBatchPayloadSchema.safeParse({ events: [makeEvent()], nextCursor: '' }).success,
    ).toBe(false)
  })

  it('rejects unknown keys (strict)', () => {
    expect(
      eventBatchPayloadSchema.safeParse({ events: [makeEvent()], fromSeq: 1 }).success,
    ).toBe(false)
  })
})

describe('stream cursor', () => {
  it('is a non-empty opaque string', () => {
    expect(streamCursorSchema.safeParse('cursor').success).toBe(true)
    expect(streamCursorSchema.safeParse('').success).toBe(false)
    expect(streamCursorSchema.safeParse(7).success).toBe(false)
  })
})

describe('sync.reconcile request', () => {
  it('accepts per-stream fromSeq plus a positive maxEvents', () => {
    expect(
      reconcileRequestPayloadSchema.safeParse({
        streams: [
          { streamId: 'sess_a', fromSeq: 0 },
          { streamId: 'sess_b', fromSeq: 42 },
        ],
        maxEvents: 500,
      }).success,
    ).toBe(true)
  })

  it('requires at least one stream and a positive bounded maxEvents', () => {
    expect(
      reconcileRequestPayloadSchema.safeParse({ streams: [], maxEvents: 10 }).success,
    ).toBe(false)
    expect(
      reconcileRequestPayloadSchema.safeParse({
        streams: [{ streamId: 'sess_a', fromSeq: 0 }],
        maxEvents: 0,
      }).success,
    ).toBe(false)
    expect(
      reconcileRequestPayloadSchema.safeParse({
        streams: [{ streamId: 'sess_a', fromSeq: 0 }],
      }).success,
    ).toBe(false)
  })

  it('rejects negative sequences, empty stream ids, and unknown keys (strict)', () => {
    expect(
      reconcileRequestPayloadSchema.safeParse({
        streams: [{ streamId: 'sess_a', fromSeq: -1 }],
        maxEvents: 10,
      }).success,
    ).toBe(false)
    expect(
      reconcileRequestPayloadSchema.safeParse({
        streams: [{ streamId: '', fromSeq: 0 }],
        maxEvents: 10,
      }).success,
    ).toBe(false)
    expect(
      reconcileRequestPayloadSchema.safeParse({
        streams: [{ streamId: 'sess_a', fromSeq: 0, lastContiguousSeq: 0 }],
        maxEvents: 10,
      }).success,
    ).toBe(false)
  })
})

describe('sync.reconcile response and gaps', () => {
  it('accepts events plus next cursors', () => {
    expect(reconcileResponsePayloadSchema.safeParse(makeResponse()).success).toBe(true)
    expect(reconcilePayloadSchema.safeParse(makeResponse()).success).toBe(true)
  })

  it('accepts an explicit, non-empty gap list', () => {
    const response = makeResponse({
      gaps: [{ streamId: 'sess_native_1', fromSeq: 5, toSeq: 9, reason: 'source pruned' }],
    })
    const parsed = reconcileResponsePayloadSchema.safeParse(response)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(hasExplicitGaps(parsed.data as ReconcileResponsePayload)).toBe(true)
    }
  })

  it('normalizes an empty gap list to "no gaps" only when absent', () => {
    const parsed = reconcileResponsePayloadSchema.safeParse(makeResponse())
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(hasExplicitGaps(parsed.data)).toBe(false)
    expect(reconcileResponsePayloadSchema.safeParse(makeResponse({ gaps: [] })).success).toBe(false)
  })

  it('gap ranges carry stream, fromSeq, toSeq and an optional reason', () => {
    expect(
      eventGapSchema.safeParse({ streamId: 'sess_a', fromSeq: 1, toSeq: 2 }).success,
    ).toBe(true)
    expect(
      eventGapSchema.safeParse({ streamId: 'sess_a', fromSeq: 2, toSeq: 1 }).success,
    ).toBe(true)
    expect(
      eventGapSchema.safeParse({ streamId: 'sess_a', fromSeq: 1, toSeq: 2, reason: '' })
        .success,
    ).toBe(false)
    expect(
      eventGapSchema.safeParse({ streamId: 'sess_a', fromSeq: 1, toSeq: 2, extra: true })
        .success,
    ).toBe(false)
  })

  it('rejects unknown keys and malformed cursors (strict)', () => {
    expect(reconcileResponsePayloadSchema.safeParse(makeResponse({ fromSeq: 1 })).success).toBe(
      false,
    )
    expect(
      reconcileResponsePayloadSchema.safeParse(
        makeResponse({ nextCursors: [{ streamId: 'sess_a', cursor: '' }] }),
      ).success,
    ).toBe(false)
    expect(
      reconcileResponsePayloadSchema.safeParse(
        makeResponse({ nextCursors: [{ streamId: 'sess_a' }] }),
      ).success,
    ).toBe(false)
  })

  it('reconcilePayload accepts request and response without mixing them', () => {
    const request = {
      streams: [{ streamId: 'sess_a', fromSeq: 0 }],
      maxEvents: 10,
    }
    expect(reconcilePayloadSchema.safeParse(request).success).toBe(true)
    expect(
      reconcilePayloadSchema.safeParse({ ...request, ...makeResponse() }).success,
    ).toBe(false)
  })
})
